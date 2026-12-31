import { randomBytes } from "crypto";
import { DirectHandshakeCarrier } from "../../carrier/direct";
import type {
  DtlsHandshakeCarrier,
  DtlsHandshakeDatagram,
} from "../../carrier/types";
import type { Dtls13NamedGroups } from "../../cipher/const";
import { SessionType, type SessionTypes } from "../../cipher/suites/abstract";
import {
  type ClientKeyShare,
  DEFAULT_DTLS13_NAMED_GROUPS,
  initialKeyShareGroups,
} from "../../cipher/tls13/keyExchange";
import { defaultKeySchedule } from "../../cipher/tls13/keySchedule";
import { parseCertAndKey } from "../../cipher/tls13/signature";
import { peerKeyFromAddr } from "../../handshake/extensions/cookie";
import { DEFAULT_SIGNATURE_SCHEMES } from "../../handshake/extensions/signatureAlgorithms";
import type { AckRecordNumber } from "../../handshake/message/tls13/ack";
import { DtlsRandom } from "../../handshake/random";
import { debug, Event } from "../../imports/common";
import type { SrtpProfile } from "../../imports/rtp";
import type { FragmentedHandshake } from "../../record/message/fragment";
import { HandshakeReassembler } from "../../record/message/reassembler";
import {
  createEpochProtection,
  type EpochProtection,
} from "../../record/v1_3/record";
import {
  DtlsVersion,
  normalizeProtocolVersions,
  ProtocolVersionError,
  supportsVersion,
} from "../../version";
import {
  EarlyDataBuffer,
  type EarlyDataBufferStats,
} from "./early-data-buffer";
import { Epoch0RecordSequence } from "./epoch0-record-sequence";
import { log } from "./log";
import { HandshakeTranscript } from "./transcript";
import {
  type AddressValidationMode,
  associationHasPeerAuth,
  DTLS13_REASSEMBLER_OPTIONS,
  type Dtls13Options,
  type DtlsReadiness,
  EARLY_DATA_LIMITS,
  EPOCH_KEY_TTL_MS,
  EPOCH_PRUNE_INTERVAL_MS,
  type ExternalPsk,
  MAX_ACCEPTED_HS_RECORDS,
  MAX_PRE_COOKIE_ATTEMPTS,
  MAX_RETAINED_APP_EPOCHS,
  type PeerIdentityMode,
  PRE_COOKIE_ATTEMPT_TTL_MS,
  type ReceivedHandshake,
  type Role,
  resolveMaxEarlyAppDataBytes,
  resolveMaxEarlyAppDataRecords,
  resolvePeerIdentityMode,
} from "./types";

/**
 * Full-handshake message order (RFC 8446). Post-handshake KeyUpdate uses
 * `connected` phase. Unexpected types → unexpected_message.
 */
export type HsPhase =
  | "start"
  | "wait_server_hello" // client after CH
  | "wait_ee" // client after SH
  | "wait_cert_or_cr" // client after EE
  | "wait_cert" // client after CR
  | "wait_cv" // client after peer Certificate
  | "wait_finished" // client after CV (or server after client CV)
  | "wait_client_hello" // server start
  | "wait_client_cert" // server after own flight, mutual auth
  | "wait_client_cv"
  | "wait_client_finished"
  | "connected";

/**
 * Session state and lifecycle for the DTLS 1.3 endpoint.
 * Dtls13Connection extends this class once; flight/record logic is functions
 * with `this: Dtls13Host` (no further inheritance).
 */
export class Dtls13ConnectionBase {
  readonly onConnect = new Event();
  readonly onData = new Event<[Buffer]>();
  readonly onError = new Event<[Error]>();
  readonly onClose = new Event();
  /**
   * Fires once when graceful close begins (local close or peer close_notify),
   * *before* async close_notify / teardown. Association layer uses this to
   * disable Public API synchronously so send() cannot race the notify path.
   */
  readonly onClosing = new Event();
  readonly onWriteReady = new Event<[]>();
  readonly onPeerHandshakeAuthenticated = new Event<[]>();
  readonly onHandshakeComplete = new Event<[]>();
  readonly readiness: DtlsReadiness = {
    writeReady: false,
    peerHandshakeAuthenticated: false,
    handshakeComplete: false,
  };

  connected = false;
  /**
   * Graceful close in progress (close_notify may still be in flight).
   * Distinct from {@link closed} (full teardown finished).
   */
  closing = false;
  readonly role: Role;
  /** Handshake carrier (injectable; default DirectHandshakeCarrier). */
  readonly carrier: DtlsHandshakeCarrier;
  readonly keySchedule = defaultKeySchedule;
  readonly certDer: Buffer;
  readonly keyPem: string;
  readonly hasLocalIdentity: boolean;

  messageSeq = 0;
  /** @internal Epoch-0 record numbers; drawn through `nextEpoch0RecordSequence`. */
  readonly epoch0RecordSequence = new Epoch0RecordSequence();
  transcript = new HandshakeTranscript();
  cookie = Buffer.alloc(0);
  /**
   * Client: key_share entries of the ClientHello on the wire, with their
   * secrets (ECDHE private key, ML-KEM decapsulation key). Made when the
   * first ClientHello is built (not in the constructor, so a server or a
   * dual-resumed engine never generates an unused ML-KEM key pair), replaced
   * by a fresh share after HelloRetryRequest, dropped once the handshake
   * secret is derived.
   */
  clientKeyShares: ClientKeyShare[] = [];
  remoteKeyShare?: { group: number; keyExchange: Buffer };
  /**
   * Client: key_share group of the ClientHello that answered an HRR.
   * Server: group chosen for ServerHello key_share.
   */
  selectedGroup?: Dtls13NamedGroups;
  /**
   * Group of the completed key exchange (set when the handshake secret is
   * derived). `DtlsSocket.negotiatedGroup` reports it.
   */
  negotiatedGroup?: Dtls13NamedGroups;
  clientRandom = new DtlsRandom();
  serverRandom = new DtlsRandom();
  sessionId = Buffer.alloc(0);

  /** Epoch protections: 0 plaintext, 2 handshake, 3 app, 4+ KeyUpdate */
  epochs = new Map<number, EpochProtection>();
  /** When each epoch's keys were installed (for TTL prune). */
  epochInstalledAt = new Map<number, number>();
  readEpoch = 0;
  writeEpoch = 0;

  clientHsTraffic?: Buffer;
  serverHsTraffic?: Buffer;
  clientAppTraffic?: Buffer;
  serverAppTraffic?: Buffer;
  exporterMasterSecret?: Buffer;
  handshakeSecret?: Buffer;

  firstClientHelloBody?: Buffer;
  awaitingHrr = false;
  /** Number of HelloRetryRequests processed (client) or sent (server). Max 1. */
  hrrCount = 0;
  /**
   * Cipher suite selected by HRR (client). Final ServerHello must match.
   * RFC 8446 §4.1.4.
   */
  hrrCipherSuite?: number;
  /**
   * Groups offered in the first ClientHello key_share (client).
   * HRR selected_group must not already appear here (RFC 8446 §4.1.4).
   */
  initialKeyShareGroups: number[] = [];
  /**
   * Versions listed in ClientHello supported_versions (preference order).
   * Dual-stack association may include V1_2 for true negotiation.
   */
  readonly offeredProtocolVersions: DtlsVersion[];
  /**
   * Peer signature_algorithms from ClientHello (server) or CertificateRequest
   * schemes we will use for client CertificateVerify selection.
   */
  peerSignatureSchemes: number[] = [...DEFAULT_SIGNATURE_SCHEMES];
  /** Schemes we advertised in CertificateRequest (server mutual auth). */
  certificateRequestSignatureSchemes: number[] = [...DEFAULT_SIGNATURE_SCHEMES];
  /** Schemes we advertise in ClientHello / accept for server CertificateVerify. */
  localOfferedSignatureSchemes: number[] = [...DEFAULT_SIGNATURE_SCHEMES];
  /** Scheme of the peer's verified CertificateVerify. */
  peerSignatureScheme?: number;
  /**
   * Private copy of `options.externalPsk`, erased once the handshake no longer
   * needs it or the connection ends. Decide by {@link requiresExternalPsk}, not
   * by this field, whether the connection authenticates with a PSK.
   */
  externalPsk?: ExternalPsk;
  /** The peer proved the external PSK's selection / binder; no certificates. */
  pskSelected = false;
  /** Server: index of {@link externalPsk} among the client's identities. */
  selectedPskIndex = 0;
  peerFinishedReceived = false;
  localFinishedSent = false;
  flightId = 0;
  pendingFlight: DtlsHandshakeDatagram[] = [];
  /** Record numbers of the current retransmittable flight (for ACK matching). */
  pendingFlightRecords: AckRecordNumber[] = [];
  /**
   * Per-datagram record map for selective retransmit after partial ACK.
   * Index aligns with pendingFlight.
   */
  pendingFlightRecordGroups: AckRecordNumber[][] = [];
  /**
   * Wire bytes for each pending handshake record (parallel to pendingFlightRecords).
   * Enables selective retransmit of only un-ACK'd records after partial ACK.
   */
  pendingFlightRecordBytes: Buffer[] = [];
  /**
   * Handshake bytes and every `epoch:seq` sent under, per pending record.
   * Test: tests/handshake/tls13/fragment_reassembly.test.ts "a retransmitted flight uses new record numbers, and an ACK of the earlier numbers still acknowledges it"
   */
  pendingFlightRecordContent: Buffer[] = [];
  pendingFlightRecordAliases: string[][] = [];
  /**
   * ServerHello (epoch 0) datagrams, retransmitted with the encrypted server
   * flight until the flight is fully ACK'd (SH loss otherwise leaves client
   * without keys). One datagram unless the ServerHello exceeds the MTU (e.g.
   * the 1120-byte X25519MLKEM768 key_share at a small MTU); never empty.
   */
  pendingServerHello?: DtlsHandshakeDatagram[];
  /**
   * Pre-chunk ServerHello handshake (epoch 0). SPED MTU shrink re-fragments
   * this independently of pendingFlightSource (epoch 2 encrypted flight).
   */
  pendingServerHelloSource?: FragmentedHandshake;
  /**
   * Last epoch-0 ServerHello datagrams built for an MTU shrink. Reused when
   * re-fragment is asked again at the same (or larger) MTU so L1 bytes stay
   * stable after the first shrink.
   */
  pendingServerHelloNotify?: { mtu: number; datagrams: Buffer[] };
  cancelRetransmit: (() => void) | undefined;
  cancelEpochPrune: (() => void) | undefined;
  retransmitCount = 0;
  /** Association-lifetime count; unlike retransmitCount this never resets. */
  totalRetransmitCount = 0;
  readonly maxRetransmit = 10;
  closed = false;
  /**
   * Dual-stack HVR probe: engine stays open with CH-A retransmit while the
   * association also runs the DTLS 1.2 cookie candidate. Not a hard fail.
   */
  dualProbeParked = false;
  remoteCert?: Buffer;
  serverFlightComplete = false;
  clientExpectsServerFlight = false;
  negotiatedSrtpProfile?: number;
  /**
   * Named Groups (RFC 8446 §4.2.7 Supported Groups; DTLS 1.3 inherits via RFC 9147).
   * Each value identifies a finite-field or elliptic-curve group used for (EC)DHE
   * key exchange. Preference order drives ClientHello key_share offers and the
   * server's HRR selected_group when the client's share is unacceptable.
   */
  readonly groups: Dtls13NamedGroups[];
  /**
   * Test: tests/handshake/tls13/fragment_reassembly.test.ts
   * Test: tests/e2e/self13_rx_generation.test.ts "e2e/self13 ICE restart（RX 世代の切り替え）は受信途中のハンドシェイク断片を保持し、残りの断片で完了する"
   */
  readonly reassembler = new HandshakeReassembler({
    ...DTLS13_REASSEMBLER_OPTIONS,
    log: debug(
      "werift-dtls : packages/dtls/src/record/message/reassembler.ts : err",
    ),
  });
  /** Out-of-order complete handshake messages (by message_seq), with record epoch. */
  handshakeInbox = new Map<number, ReceivedHandshake>();
  nextReceiveSeq = 0;
  /**
   * Handshake records of the *current remote inbound flight* awaiting ACK
   * (RFC 9147 §7: ACK lists only the current outstanding remote flight).
   */
  receivedRecordNumbers: { epoch: number; sequenceNumber: number }[] = [];
  /**
   * Accepted inbound handshake records not yet covered by an ACK that was
   * actually sent ("epoch:seq"). Unlike receivedRecordNumbers, an ACK whose
   * send is in flight or failed keeps its records here, so completion is
   * never inferred from an empty ACK queue alone.
   */
  unackedHandshakeRecords = new Set<string>();
  /**
   * After we send a local flight, the next successfully accepted peer handshake
   * record starts a new remote flight — clear the previous ACK list then.
   */
  clearRemoteAckOnNextInbound = false;
  /**
   * Set by handlers (e.g. onFinished / onKeyUpdate) so the RX layer sends ACK
   * only after the current record has been noted for ACK bookkeeping.
   */
  ackAfterCurrentRecord = false;
  /**
   * When peer KeyUpdate has request_update, send our KeyUpdate only after we
   * have ACKed theirs (response KeyUpdate is not an implicit ACK — RFC 9147 §8).
   */
  keyUpdateResponseAfterAck = false;
  /**
   * Peer requested update while our own KeyUpdate is still awaiting ACK.
   * Send response KeyUpdate only after applyPendingKeyUpdateWrite() (RFC 9147 §8:
   * no concurrent un-ACKed KeyUpdates; TLS 1.3 crossed update_requested case).
   */
  deferredKeyUpdateResponse = false;
  /**
   * Handshake records that were successfully accepted (processed or buffered).
   * Replay path re-ACKs only records present here — anti-replay alone does not
   * imply the peer may treat the record as acknowledged.
   */
  acceptedHandshakeRecords = new Set<string>();
  /**
   * After sending KeyUpdate, hold next write epoch until peer ACK (RFC 9147 §8).
   * Application data continues on the old writeEpoch until this is applied.
   */
  pendingKeyUpdateWrite?: {
    nextWriteEpoch: number;
    nextTrafficSecret: Buffer;
  };
  cookieSecret = randomBytes(16);
  tlsCookie = Buffer.alloc(0);
  addressValidated = false;
  bytesReceived = 0;
  bytesSent = 0;
  /**
   * Pre-cookie anti-amplification budget owner (peerKey).
   * Unassociated RX resets the global counters for *this* source only — TX
   * charged against that budget must target the same peer (never retransmit
   * A's HRR using B's inflated RX).
   */
  antiAmpBudgetPeerKey?: string;
  /** Current peer key (ip:port) for cookie binding / address validation. */
  peerKey = "unknown";
  /**
   * After address validation / connect, only this peer may deliver datagrams
   * and all TX is directed here (Epic 1: no CID migration).
   */
  pinnedPeerKey?: string;
  /**
   * First *associated* remote 5-tuple (pre-cookie provisional, or post-cookie pin).
   * Server with dtls-cookie: NOT set on the first cookie-less ClientHello —
   * only after cookie verification (return-routability). Until then HRR replies
   * use currentPeerAddr and an unauthenticated source cannot lock the association.
   * Client: set/pinned at connect() to the configured destination.
   */
  provisionalPeerKey?: string;
  /**
   * Source of the datagram currently being processed (temporary).
   * Used for cookie binding / reply TX before provisional promotion.
   */
  currentPeerKey?: string;
  currentPeerAddr?: [string, number];
  currentDatagramBytes = 0;
  currentDatagramCounted = false;
  /**
   * Bytes of the earlier fragments, from the current source, of the
   * handshake message the current datagram completed (0 when unfragmented).
   * Reset with the datagram.
   */
  currentMessagePriorRxBytes = 0;
  /**
   * Handshake-fragment bytes (record + handshake headers included) of the
   * datagram being processed; subtracted from the prior bytes of a message so
   * a fragment that arrives in the completing datagram is counted once.
   */
  currentDatagramFragmentRxBytes = 0;
  /** Test: tests/handshake/tls13/fragment_reassembly.test.ts "a fragment of an already processed message is not buffered and is re-ACKed once per datagram" */
  duplicateHandshakeReAckPending = false;
  /**
   * Where to retransmit the pending flight when peer is not yet pinned
   * (e.g. server HRR with cookie before address validation).
   */
  pendingFlightReplyTo?: [string, number];
  /** Explicit send address for transport.send (never rely on last rinfo). */
  peerAddr?: [string, number];
  /**
   * Handshake message-order state machine (RFC 8446 full handshake order).
   * Unexpected HandshakeType → unexpected_message.
   */
  hsPhase: HsPhase = "start";
  /** ClientHello-offered use_srtp MKI (for RFC 5764 response check). */
  clientOfferedSrtpMki = Buffer.alloc(0);
  /** Hash of first ClientHello used when minting the cookie. */
  cookieClientHelloHash?: Buffer;
  /**
   * Per-source pre-cookie HRR attempts (CH1 body for optional field checks).
   * Cookie itself is stateless (embeds CH1 message_hash); this map is an
   * optimization and must never be a single global slot shared by all peers.
   */
  preCookieAttempts = new Map<
    string,
    {
      ch1Body: Buffer;
      ch1MessageHash: Buffer;
      selectedGroup?: number;
      createdAt: number;
    }
  >();
  /**
   * HRR deltas that ClientHello2 may apply (RFC 8446 §4.1.4).
   * Set when processing / sending HelloRetryRequest.
   */
  hrrHadCookie = false;
  hrrSelectedGroup?: number;
  /** Extension types offered in the (last accepted) ClientHello — for EE allowlist. */
  clientOfferedExtensionTypes = new Set<number>();
  readonly addressValidation: AddressValidationMode;
  /**
   * Association peer-identity policy (datagram-address vs authenticated-single-peer).
   * Resolved once at construction from options / transport hints.
   */
  readonly peerIdentityMode: PeerIdentityMode;
  certificateRequestContext = Buffer.alloc(0);
  expectClientCertificate = false;
  clientCertificateReceived = false;
  clientCertificateVerified = false;
  peerRequestedClientCert = false;
  /**
   * After CertificateRequest: whether we will present a local certificate
   * (false → empty Certificate decline when schemes/key do not match).
   */
  presentClientCertificate = false;
  /**
   * Epoch-3 app data received before markConnected (UDP reorder window).
   * Bounded by {@link maxEarlyAppDataRecords} / {@link maxEarlyAppDataBytes}.
   */
  private readonly earlyAppDataBuffer: EarlyDataBuffer;
  get earlyAppData(): readonly Buffer[] {
    return this.earlyAppDataBuffer.packets;
  }
  get earlyAppDataBytes(): number {
    return this.earlyAppDataBuffer.bytes;
  }
  /** @internal Snapshot of the DTLS-owned pre-connect application queue. */
  get earlyDataStats(): EarlyDataBufferStats {
    return this.earlyAppDataBuffer.snapshot();
  }
  /** Resolved early-app-data record cap (Options or DataChannel default). */
  readonly maxEarlyAppDataRecords: number;
  /** Resolved early-app-data byte cap (Options or DataChannel default). */
  readonly maxEarlyAppDataBytes: number;
  /**
   * Peer close_notify boundary (RFC 9147: ignore app data with larger epoch/seq).
   * Not mere receive-order — UDP may reorder.
   */
  peerCloseBoundary?: { epoch: number; sequenceNumber: number };
  /** We have sent close_notify (or fatal alert) on the write path. */
  localCloseNotifySent = false;
  /**
   * Source fragments for pending retransmittable flight (pre-chunk) so
   * retransmit can re-fragment under a smaller MTU.
   */
  pendingFlightSource?: {
    fragments: FragmentedHandshake[];
    epoch: number;
  };
  /** Serialize datagram handling to avoid races on keys / message_seq inbox. */
  rxChain: Promise<void> = Promise.resolve();
  /**
   * Opaque carrier generation provider (e.g. ICE generation, set by the
   * WebRTC layer). When set, `handleDatagram` drops queued datagrams whose
   * accept-time `rxGeneration` no longer matches at queue-execution time,
   * closing the ICE-restart RX race. Unset = no check (generic engine use).
   */
  expectedRxGeneration?: () => number | undefined;

  readonly options: Dtls13Options;

  constructor(options: Dtls13Options, sessionType: SessionTypes) {
    this.options = options;
    this.role = sessionType === SessionType.CLIENT ? "client" : "server";
    if (options.signatureSchemes) {
      this.localOfferedSignatureSchemes = [...options.signatureSchemes];
    }
    if (options.externalPsk) {
      this.externalPsk = {
        identity: Buffer.from(options.externalPsk.identity),
        key: Buffer.from(options.externalPsk.key),
      };
    }
    if (this.role === "server" && !this.externalPsk) {
      if (!options.cert || !options.key) {
        throw new Error("DTLS 1.3 server requires cert and key options");
      }
      const parsed = parseCertAndKey(options.cert, options.key);
      this.certDer = parsed.certDer;
      this.keyPem = parsed.keyPem;
      this.hasLocalIdentity = true;
    } else if (options.cert && options.key && !this.externalPsk) {
      const parsed = parseCertAndKey(options.cert, options.key);
      this.certDer = parsed.certDer;
      this.keyPem = parsed.keyPem;
      this.hasLocalIdentity = true;
    } else {
      // Server-auth-only client: no local certificate until CertificateRequest
      this.certDer = Buffer.alloc(0);
      this.keyPem = "";
      this.hasLocalIdentity = false;
    }
    this.groups = options.groups?.length
      ? [...options.groups]
      : [...DEFAULT_DTLS13_NAMED_GROUPS];
    this.offeredProtocolVersions = normalizeProtocolVersions(
      options.offeredProtocolVersions ?? [DtlsVersion.V1_3],
    );
    this.initialKeyShareGroups = initialKeyShareGroups(
      this.groups,
      options.keyShareGroups,
    );
    this.addressValidation = options.addressValidation ?? "dtls-cookie";
    // ICE-authenticated / none: address already trusted for amplification purposes
    this.addressValidated =
      this.addressValidation === "none" ||
      this.addressValidation === "ice-authenticated";
    const peerIdentityMode = resolvePeerIdentityMode({
      peerIdentityMode: options.peerIdentityMode,
      addressValidation: this.addressValidation,
      transport: options.transport as { peerAuthenticated?: boolean },
    });
    // "unpinned" is DTLS 1.2 only: a DTLS 1.3 association always pins.
    this.peerIdentityMode =
      peerIdentityMode === "unpinned" ? "datagram-address" : peerIdentityMode;
    this.maxEarlyAppDataRecords = resolveMaxEarlyAppDataRecords(
      options.maxEarlyAppDataRecords,
    );
    this.maxEarlyAppDataBytes = resolveMaxEarlyAppDataBytes(
      options.maxEarlyAppDataBytes,
    );
    this.earlyAppDataBuffer = new EarlyDataBuffer(
      this.maxEarlyAppDataRecords,
      this.maxEarlyAppDataBytes,
      EARLY_DATA_LIMITS.retentionMs,
    );
    this.hsPhase =
      this.role === "client" ? "wait_server_hello" : "wait_client_hello";
    this.installEpoch(0, createEpochProtection(0));
    // Injectable carrier for SPED / tests; default wraps transport directly
    this.carrier =
      options.carrier ??
      new DirectHandshakeCarrier(options.transport, {
        mtu: options.mtu,
      });
    // Inject may carry peer from dual-engine reinject; fall back to transport.rinfo
    const self = this as this & {
      handleDatagram: (
        data: Buffer,
        addr?: any,
        rxGeneration?: number,
      ) => void | Promise<void>;
      scheduleRetransmit: () => void;
    };
    this.carrier.setInjectHandler((bytes, peer, opts) =>
      self.handleDatagram(bytes, peer, opts?.rxGeneration),
    );
    options.transport.onData = (data, addr, meta) =>
      self.handleDatagram(
        data,
        addr as [string, number] | undefined,
        meta?.rxGeneration,
      );
    // external → internal: resume retransmission timer for pending flight
    this.carrier.events.onRetransmissionModeChange = (mode) => {
      if (mode === "external") {
        this.cancelRetransmit?.();
        this.cancelRetransmit = undefined;
      } else if (
        mode === "internal" &&
        this.pendingFlight.length > 0 &&
        !this.closed
      ) {
        self.scheduleRetransmit();
      }
    };
    // Timer-driven epoch TTL prune so idle connections still drop old keys
    this.scheduleEpochPrune();
  }

  /**
   * Periodic prune so idle connections expire old epoch keys without new traffic.
   * Uses a dedicated timer (not carrier.schedule) so handshake-complete
   * cancelAllTimers() does not stop TTL expiry after connect.
   */
  scheduleEpochPrune(): void {
    this.cancelEpochPrune?.();
    if (this.closed) return;
    const id = setInterval(() => {
      if (this.closed) {
        clearInterval(id);
        return;
      }
      this.pruneStaleEpochs();
    }, EPOCH_PRUNE_INTERVAL_MS);
    // Unref so tests / process exit are not blocked by the idle prune timer
    if (typeof (id as NodeJS.Timeout).unref === "function") {
      (id as NodeJS.Timeout).unref();
    }
    this.cancelEpochPrune = () => {
      clearInterval(id);
      this.cancelEpochPrune = undefined;
    };
  }

  installEpoch(epoch: number, ep: EpochProtection): void {
    this.epochs.set(epoch, ep);
    this.epochInstalledAt.set(epoch, Date.now());
    this.pruneStaleEpochs();
  }

  handshakeRecordKey(epoch: number, sequenceNumber: number): string {
    return `${epoch}:${sequenceNumber}`;
  }

  /** Remember a successfully accepted handshake record for future re-ACK on replay. */
  markHandshakeRecordAccepted(epoch: number, sequenceNumber: number): void {
    const key = this.handshakeRecordKey(epoch, sequenceNumber);
    this.acceptedHandshakeRecords.add(key);
    // Bound memory: drop oldest-ish by re-creating from recent received list
    if (this.acceptedHandshakeRecords.size > MAX_ACCEPTED_HS_RECORDS) {
      const keys = [...this.acceptedHandshakeRecords];
      this.acceptedHandshakeRecords = new Set(
        keys.slice(-MAX_ACCEPTED_HS_RECORDS),
      );
    }
  }

  wasHandshakeRecordAccepted(epoch: number, sequenceNumber: number): boolean {
    return this.acceptedHandshakeRecords.has(
      this.handshakeRecordKey(epoch, sequenceNumber),
    );
  }

  zeroizeTrafficKeys(keys?: { key: Buffer; iv: Buffer; snKey: Buffer }): void {
    if (!keys) return;
    keys.key.fill(0);
    keys.iv.fill(0);
    keys.snKey.fill(0);
  }

  /**
   * Drop expired / excess epochs. Active read/write are never dropped.
   * Handshake epochs 0/2 and initial app epoch 3 are retained until connected
   * (or still active); after that they follow TTL like KeyUpdate epochs.
   */
  pruneStaleEpochs(): void {
    const now = Date.now();
    const active = new Set([this.readEpoch, this.writeEpoch]);
    if (this.pendingKeyUpdateWrite) {
      active.add(this.pendingKeyUpdateWrite.nextWriteEpoch);
    }
    if (!this.connected) {
      active.add(0);
      active.add(2);
      active.add(3);
    }
    for (const [e, installedAt] of [...this.epochInstalledAt.entries()]) {
      if (active.has(e)) continue;
      if (now - installedAt <= EPOCH_KEY_TTL_MS) continue;
      this.dropEpoch(e);
    }
    // Cap retained non-active app/handshake epochs (includes stale epoch 3)
    const idle = [...this.epochs.keys()]
      .filter((e) => !active.has(e))
      .sort(
        (a, b) =>
          (this.epochInstalledAt.get(a) ?? 0) -
          (this.epochInstalledAt.get(b) ?? 0),
      );
    while (idle.length > MAX_RETAINED_APP_EPOCHS) {
      const e = idle.shift()!;
      this.dropEpoch(e);
    }
  }

  dropEpoch(e: number): void {
    const ep = this.epochs.get(e);
    if (ep) {
      this.zeroizeTrafficKeys(ep.readKeys);
      this.zeroizeTrafficKeys(ep.writeKeys);
      ep.readKeys = undefined;
      ep.writeKeys = undefined;
      // Key objects copy the key bytes; drop them with the zeroized keys.
      ep.readAead = undefined;
      ep.writeAead = undefined;
    }
    this.epochs.delete(e);
    this.epochInstalledAt.delete(e);
  }

  /**
   * Last UDP peer from transport (UdpTransport.rinfo), used when inject/onData
   * omits the address so cookie binding still sees a stable peerKey.
   */
  peerFromTransport():
    | [string, number]
    | { address?: string; port?: number }
    | undefined {
    const t = this.options.transport as {
      rinfo?: { address?: string; port?: number };
    };
    const r = t.rinfo;
    if (r?.address != null && r?.port != null) {
      return [r.address, r.port];
    }
    return r;
  }

  addrToTuple(
    addr?: [string, number] | { address?: string; port?: number } | string,
  ): [string, number] | undefined {
    if (!addr) return undefined;
    if (typeof addr === "string") {
      const i = addr.lastIndexOf(":");
      if (i <= 0) return undefined;
      const port = Number(addr.slice(i + 1));
      if (!Number.isFinite(port)) return undefined;
      return [addr.slice(0, i), port];
    }
    if (Array.isArray(addr)) return [addr[0], addr[1]];
    if (addr.address != null && addr.port != null) {
      return [addr.address, addr.port];
    }
    return undefined;
  }

  /**
   * Bind association to the first *accepted* remote 5-tuple (provisional until pin).
   * Subsequent different sources are dropped (Epic 1: no CID / migration).
   */
  lockProvisionalPeer(key: string, addr?: [string, number]): void {
    if (!key || key === "unknown") return;
    if (this.provisionalPeerKey || this.pinnedPeerKey) return;
    this.provisionalPeerKey = key;
    this.peerKey = key;
    if (addr) this.peerAddr = addr;
  }

  /**
   * Promote the temporary source of the current datagram to the association peer.
   * Server dtls-cookie: call only after cookie verification (or when address is
   * already trusted via ice/none) — never on the first cookie-less ClientHello.
   * Client: destination is pinned at connect(); this only accounts anti-amp RX.
   */
  acceptAssociationPeer(): void {
    const key =
      this.currentPeerKey && this.currentPeerKey !== "unknown"
        ? this.currentPeerKey
        : this.peerKey;
    const addr = this.currentPeerAddr ?? this.peerAddr;
    if (!key || key === "unknown") {
      this.accountCurrentDatagramForAntiAmp();
      return;
    }
    // Already pinned (e.g. client connect destination): do not rebind to a
    // different source — demux already drops non-expected peers.
    if (this.pinnedPeerKey && this.pinnedPeerKey !== key) {
      return;
    }
    this.lockProvisionalPeer(key, addr);
    // ICE / none: address already trusted — pin on first accepted association
    if (this.addressValidated && !this.pinnedPeerKey) {
      this.pinPeer(key, addr);
    }
    this.accountCurrentDatagramForAntiAmp();
  }

  /**
   * Count the current datagram toward the anti-amplification budget.
   * Unassociated (no provisional/pin): treat this datagram as a fresh
   * unauthenticated exchange — reset counters so attacker B cannot lock
   * budget, and each CH reply is budgeted only against that CH.
   * The budget owner peerKey is recorded so TX/retransmit cannot charge
   * another source's RX against a different destination.
   */
  accountCurrentDatagramForAntiAmp(): void {
    if (this.currentDatagramCounted) return;
    if (this.currentDatagramBytes <= 0) return;
    if (!this.provisionalPeerKey && !this.pinnedPeerKey) {
      // A fragmented ClientHello (e.g. the ~1.5 KB X25519MLKEM768 one) is
      // budgeted against every fragment this source sent for it, not only the
      // datagram that completed it (which may be a few bytes).
      // Test: tests/e2e/self13_hybrid.test.ts "dtls-cookie: a fragmented ClientHello whose last datagram is small still gets its HRR (mtu %i)"
      this.bytesReceived =
        this.currentDatagramBytes + this.currentMessagePriorRxBytes;
      this.bytesSent = 0;
      this.antiAmpBudgetPeerKey =
        this.currentPeerKey && this.currentPeerKey !== "unknown"
          ? this.currentPeerKey
          : undefined;
      this.currentDatagramCounted = true;
      return;
    }
    this.bytesReceived += this.currentDatagramBytes;
    this.currentDatagramCounted = true;
  }

  /**
   * Server with dtls-cookie before address validation: unauthenticated epoch-0
   * semantic errors must not fail()/close the whole association (spoofed-source
   * DoS). ICE/none keep prompt failure.
   */
  isPreCookieUnvalidatedServer(): boolean {
    return (
      this.role === "server" &&
      this.addressValidation === "dtls-cookie" &&
      !this.addressValidated
    );
  }

  /**
   * Pre-cookie: outbound bytes may only use budget owned by the destination.
   * Prevents "TX to A, budget from B" after a second source overwrites counters.
   */
  antiAmpAllowsSendTo(dest?: [string, number] | undefined): boolean {
    if (
      this.role !== "server" ||
      this.addressValidated ||
      this.addressValidation !== "dtls-cookie"
    ) {
      return true;
    }
    if (!this.antiAmpBudgetPeerKey) {
      // No owner yet (or unknown source) — deny amplification-sensitive TX
      return false;
    }
    const destKey = peerKeyFromAddr(dest);
    if (!destKey || destKey === "unknown") return false;
    return destKey === this.antiAmpBudgetPeerKey;
  }

  prunePreCookieAttempts(now = Date.now()): void {
    for (const [k, v] of this.preCookieAttempts) {
      if (now - v.createdAt > PRE_COOKIE_ATTEMPT_TTL_MS) {
        this.preCookieAttempts.delete(k);
      }
    }
    while (this.preCookieAttempts.size > MAX_PRE_COOKIE_ATTEMPTS) {
      // Drop oldest
      let oldestKey: string | undefined;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [k, v] of this.preCookieAttempts) {
        if (v.createdAt < oldestAt) {
          oldestAt = v.createdAt;
          oldestKey = k;
        }
      }
      if (oldestKey) this.preCookieAttempts.delete(oldestKey);
      else break;
    }
  }

  storePreCookieAttempt(
    peerKey: string,
    attempt: {
      ch1Body: Buffer;
      ch1MessageHash: Buffer;
      selectedGroup?: number;
    },
  ): void {
    if (!peerKey || peerKey === "unknown") return;
    this.prunePreCookieAttempts();
    this.preCookieAttempts.set(peerKey, {
      ch1Body: Buffer.from(attempt.ch1Body),
      ch1MessageHash: Buffer.from(attempt.ch1MessageHash),
      selectedGroup: attempt.selectedGroup,
      createdAt: Date.now(),
    });
    this.prunePreCookieAttempts();
  }

  getPreCookieAttempt(peerKey: string):
    | {
        ch1Body: Buffer;
        ch1MessageHash: Buffer;
        selectedGroup?: number;
        createdAt: number;
      }
    | undefined {
    this.prunePreCookieAttempts();
    return this.preCookieAttempts.get(peerKey);
  }

  clearPreCookieAttempts(): void {
    this.preCookieAttempts.clear();
  }

  /** Pin association to a single remote 5-tuple (no migration in Epic 1). */
  /**
   * Whether inbound source may deliver for this association.
   *
   * - No expected peer yet: allow (pre-pin / listening)
   * - authenticated-single-peer: always allow (transport is identity; 5-tuple
   *   is not an auth boundary — addressless and wrong-addr spoof of the
   *   transport path still share the single authenticated peer)
   * - datagram-address: require matching peer key; addressless after pin drops
   */
  allowsAssociationPeer(peerKey?: string): boolean {
    const expected = this.expectedPeerKey();
    if (!expected) return true;
    if (this.peerIdentityMode === "authenticated-single-peer") return true;
    if (!peerKey || peerKey === "unknown") return false;
    return peerKey === expected;
  }

  /**
   * Lifecycle peer-auth (epoch-0 alerts / version errors), distinct from
   * 5-tuple TX pin. ICE / authenticated-single-peer is associated even when
   * the transport never exposes an address (WebRTC IceTransport).
   */
  hasAssociationPeerAuth(): boolean {
    return associationHasPeerAuth({
      hasPinnedPeer: !!this.expectedPeerKey(),
      identityMode: this.peerIdentityMode,
    });
  }

  pinPeer(key: string, addr?: [string, number]): void {
    if (!key || key === "unknown") return;
    this.pinnedPeerKey = key;
    this.provisionalPeerKey = key;
    this.peerKey = key;
    if (addr) this.peerAddr = addr;
    this.pendingFlightReplyTo = undefined;
  }

  /** Expected peer key for inbound demux (pinned preferred, else provisional). */
  expectedPeerKey(): string | undefined {
    return this.pinnedPeerKey ?? this.provisionalPeerKey;
  }

  /**
   * Peer key for cookie binding during the current datagram (before or after promote).
   */
  associationPeerKey(): string {
    return (
      this.pinnedPeerKey ??
      this.provisionalPeerKey ??
      (this.currentPeerKey && this.currentPeerKey !== "unknown"
        ? this.currentPeerKey
        : this.peerKey)
    );
  }

  /**
   * Peer binding of the HelloRetryRequest cookie.
   * Test: tests/handshake/tls13/pre_cookie_and_validation.test.ts "authenticated-single-peer: the cookie verifies when the second ClientHello arrives from another address"
   * Test: tests/handshake/tls13/pre_cookie_and_validation.test.ts "datagram-address: a cookie minted for another address is refused"
   */
  cookiePeerKey(): string {
    if (this.peerIdentityMode === "authenticated-single-peer") {
      return "authenticated-single-peer";
    }
    return this.currentPeerKey && this.currentPeerKey !== "unknown"
      ? this.currentPeerKey
      : this.associationPeerKey();
  }

  /** Address for all outbound datagrams — never depend on last UDP rinfo alone. */
  getSendAddr(): [string, number] | undefined {
    // Prefer pinned/provisional peerAddr; pending HRR reply-to; current source
    return this.peerAddr ?? this.pendingFlightReplyTo ?? this.currentPeerAddr;
  }

  /** The PSK is this connection's only authentication, also once it is erased. */
  get requiresExternalPsk(): boolean {
    return this.options.externalPsk !== undefined;
  }

  /**
   * The PSK while a handshake may use it. Throws once it is erased, so a late
   * hello can never continue with an empty PSK, which any peer knows.
   * @see tests/e2e/self13_psk.test.ts "after a failed ServerHello send, a client without the PSK is still rejected"
   */
  usableExternalPsk(): ExternalPsk {
    if (!this.externalPsk) throw new Error("external PSK already erased");
    return this.externalPsk;
  }

  /** Erase the external PSK; {@link pskSelected} keeps the outcome. */
  dropExternalPsk(): void {
    this.externalPsk?.key.fill(0);
    this.externalPsk = undefined;
  }

  clearPendingFlight() {
    this.cancelRetransmit?.();
    this.cancelRetransmit = undefined;
    this.pendingFlight = [];
    this.pendingFlightRecords = [];
    this.pendingFlightRecordGroups = [];
    this.pendingFlightRecordBytes = [];
    this.pendingFlightRecordContent = [];
    this.pendingFlightRecordAliases = [];
    this.pendingFlightSource = undefined;
    this.pendingServerHello = undefined;
    this.pendingServerHelloSource = undefined;
    this.pendingServerHelloNotify = undefined;
    this.pendingFlightReplyTo = undefined;
    this.retransmitCount = 0;
  }

  /**
   * Tear down the association: pending flights, timers, carrier, optional UDP.
   * Used by local close() and peer close_notify so public lifecycle stays consistent
   * (connected=false, onClose fires).
   */
  /**
   * Enter graceful-close terminal for Public API: connected=false, closing=true,
   * onClosing once. Immediately cancels retransmission / epoch prune / carrier
   * timers so a stalled close_notify send cannot hold association resources.
   * Does not fire onClose or close the carrier (that is teardownAssociation).
   */
  beginGracefulClose(): void {
    if (this.closed || this.closing) {
      this.connected = false;
      // Idempotent: still ensure work is stopped if re-entered mid-teardown.
      this.clearPendingFlight();
      this.cancelEpochPrune?.();
      this.cancelEpochPrune = undefined;
      this.carrier.cancelAllTimers();
      return;
    }
    this.closing = true;
    this.connected = false;
    // Stop HS/KeyUpdate RTO and TTL prune before any async close_notify.
    this.clearPendingFlight();
    this.cancelEpochPrune?.();
    this.cancelEpochPrune = undefined;
    this.carrier.cancelAllTimers();
    this.onClosing.execute();
  }

  /** True after full teardown, or while close_notify/teardown is in flight. */
  isClosed(): boolean {
    return this.closed || this.closing;
  }

  teardownAssociation(opts?: { closeTransport?: boolean }): void {
    if (this.closed) return;
    this.reassembler.clear();
    // Ensure onClosing ran even if teardown is called without beginGracefulClose.
    this.beginGracefulClose();
    this.closed = true;
    this.connected = false;
    // Drop ECDHE / ML-KEM private keys of an unfinished key exchange
    this.clientKeyShares = [];
    this.dropExternalPsk();
    this.clearPendingFlight();
    this.clearEarlyAppData();
    this.cancelEpochPrune?.();
    this.cancelEpochPrune = undefined;
    this.carrier.cancelAllTimers();
    this.carrier.close();
    if (opts?.closeTransport !== false) {
      void this.options.transport.close().catch(() => {});
    }
    this.onClose.execute();
  }

  /**
   * Peer close_notify half-close entry (overridden in Dtls13Connection to reply
   * with close_notify before teardown).
   */
  onPeerCloseNotify(epoch: number, sequenceNumber: number): void {
    this.peerCloseBoundary = { epoch, sequenceNumber };
    this.clearPendingFlight();
    if (this.closed) return;
    // Sync terminal (onClosing) before any further work.
    this.beginGracefulClose();
    if (!this.closed) {
      this.teardownAssociation();
    }
  }

  /** Drop pending remote-flight ACK record numbers. */
  clearAckAccumulator() {
    this.receivedRecordNumbers = [];
    this.unackedHandshakeRecords.clear();
  }

  applyPendingKeyUpdateWrite() {
    if (!this.pendingKeyUpdateWrite) return;
    const { nextWriteEpoch, nextTrafficSecret } = this.pendingKeyUpdateWrite;
    if (this.role === "client") {
      this.clientAppTraffic = nextTrafficSecret;
    } else {
      this.serverAppTraffic = nextTrafficSecret;
    }
    this.writeEpoch = nextWriteEpoch;
    this.pendingKeyUpdateWrite = undefined;
    this.pruneStaleEpochs();
    log("KeyUpdate write epoch advanced after ACK", nextWriteEpoch);
  }

  markConnected(opts?: { keepPendingFlight?: boolean }) {
    // close/fatal mid-Finished must not resurrect connected after terminal.
    if (this.closed || this.closing) {
      log("skip markConnected: association already closing/closed");
      return;
    }
    this.connected = true;
    this.hsPhase = "connected";
    // Pin peer at handshake complete if not already (ICE/none or dual reinject)
    if (this.peerKey !== "unknown") {
      this.pinPeer(this.peerKey, this.peerAddr);
    }
    if (!opts?.keepPendingFlight) {
      this.clearPendingFlight();
      this.carrier.cancelAllTimers();
    }
    this.carrier.events.onHandshakeComplete?.();
    const drainGeneration = this.expectedRxGeneration?.();
    const drainIsCurrent = () =>
      drainGeneration === undefined ||
      this.expectedRxGeneration?.() === drainGeneration;
    this.onConnect.execute();
    // Flush app data that arrived early due to reorder.  Take one record at a
    // time so an ICE restart from one callback prevents the remainder of the
    // old-generation queue from reaching the application.
    while (drainIsCurrent()) {
      const buf = this.earlyAppDataBuffer.takeOne();
      if (!buf) break;
      this.onData.execute(buf);
    }
    if (!drainIsCurrent()) this.clearEarlyAppData();
  }

  clearEarlyAppData() {
    this.earlyAppDataBuffer.clear(true);
  }

  bufferEarlyAppData(data: Buffer): boolean {
    return this.earlyAppDataBuffer.push(data);
  }

  markWriteReady(): void {
    if (this.readiness.writeReady || this.closed || this.closing) return;
    this.readiness.writeReady = true;
    this.onWriteReady.execute();
  }

  markPeerHandshakeAuthenticated(): void {
    if (
      this.readiness.peerHandshakeAuthenticated ||
      this.closed ||
      this.closing
    )
      return;
    this.readiness.peerHandshakeAuthenticated = true;
    this.onPeerHandshakeAuthenticated.execute();
  }

  markHandshakeComplete(): void {
    if (this.readiness.handshakeComplete || this.closed || this.closing) return;
    this.readiness.handshakeComplete = true;
    this.onHandshakeComplete.execute();
  }

  waitForWriteReady(): Promise<void> {
    return this.waitForMilestone("writeReady", this.onWriteReady);
  }

  waitForPeerHandshakeAuthenticated(): Promise<void> {
    return this.waitForMilestone(
      "peerHandshakeAuthenticated",
      this.onPeerHandshakeAuthenticated,
    );
  }

  waitForHandshakeComplete(): Promise<void> {
    return this.waitForMilestone("handshakeComplete", this.onHandshakeComplete);
  }

  private waitForMilestone(
    milestone: keyof DtlsReadiness,
    event: Event<[]>,
  ): Promise<void> {
    if (this.readiness[milestone]) return Promise.resolve();
    if (this.closed || this.closing) {
      return Promise.reject(
        new Error("DTLS association closed before readiness"),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const ready = event.subscribe(() => {
        cleanup();
        resolve();
      });
      const closing = this.onClosing.subscribe(() => {
        cleanup();
        reject(new Error("DTLS association closed before readiness"));
      });
      const failed = this.onError.subscribe((error) => {
        cleanup();
        reject(error);
      });
      const closed = this.onClose.subscribe(() => {
        cleanup();
        reject(new Error("DTLS association closed before readiness"));
      });
      const cleanup = () => {
        ready.unSubscribe();
        closing.unSubscribe();
        failed.unSubscribe();
        closed.unSubscribe();
      };
      if (this.readiness[milestone]) {
        cleanup();
        resolve();
      }
    });
  }

  /**
   * Dual HVR: park for parallel 1.2 cookie probe without killing CH-A retransmit.
   * Returns true when the error was handled as a soft dual probe (not a hard fail).
   */
  tryParkDualProbe(err: Error): boolean {
    if (this.role !== "client" || this.closed || this.dualProbeParked) {
      return false;
    }
    const isDualHvr =
      err.name === "DtlsVersionSelected" ||
      (err as { code?: string }).code === "version_selected";
    if (!isDualHvr) return false;
    if (!supportsVersion(this.offeredProtocolVersions, DtlsVersion.V1_2)) {
      return false;
    }
    // Keep pendingFlight + retransmit timers so original CH-A is still RTO'd
    // (RFC 9147: lost HRR/SH is recovered by ClientHello retransmit): an
    // off-path HelloVerifyRequest must not stop a DTLS 1.3 server's answer.
    this.dualProbeParked = true;
    this.connected = false;
    if (this.peerIdentityMode === "authenticated-single-peer") {
      // The transport path is the peer (WebRTC over ICE), so the HVR came
      // from the peer itself and the 1.2 cookie path retransmits its own
      // ClientHello. A retransmitted CH-A would make a DTLS 1.2 server
      // challenge again with a new cookie in the middle of the handshake; a
      // server that keeps its first transcript (werift before DTLS 1.3)
      // then derives other keys and the handshake never completes.
      this.cancelRetransmit?.();
      this.cancelRetransmit = undefined;
    }
    log(
      "dual probe park: keep CH-A retransmit, signal association",
      err.message,
    );
    this.onError.execute(err);
    return true;
  }

  /**
   * Force-stop timers / carrier after a soft engine fail (e.g. ProtocolVersionError
   * that left the carrier open for legacy dual rebind). Association-level fatal
   * teardown calls this so inject/RTO cannot continue after public onError.
   * Does not fire onError/onClose (association owns public lifecycle).
   */
  hardDisposeResources(): void {
    this.dropExternalPsk();
    this.reassembler.clear();
    this.clearPendingFlight();
    this.clearEarlyAppData();
    this.cancelEpochPrune?.();
    this.cancelEpochPrune = undefined;
    this.carrier.cancelAllTimers();
    this.dualProbeParked = false;
    this.closing = true;
    this.closed = true;
    this.connected = false;
    if (!this.carrier.isClosed()) {
      this.carrier.close();
    }
  }

  fail(err: Error) {
    if (this.closed) return;
    // Dual HVR with 1.2 fallback offered: park rather than tear down CH-A.
    // Association must NOT treat this as fatal (filterError + dual probing).
    if (this.tryParkDualProbe(err)) return;

    log("fail", err.message);
    // Always stop timers / pending retransmits and refuse further 1.3 RX
    this.clientKeyShares = [];
    this.dropExternalPsk();
    this.clearPendingFlight();
    this.clearEarlyAppData();
    this.cancelEpochPrune?.();
    this.cancelEpochPrune = undefined;
    this.carrier.cancelAllTimers();
    this.closed = true;
    this.connected = false;
    this.dualProbeParked = false;
    this.onError.execute(err);

    // Protocol-version engine soft fail: keep UDP socket open only long enough
    // for association to rebind (legacy dual). Association fatal teardown will
    // hardDisposeResources + close transport when the error is public.
    // DtlsVersionSelected soft park is handled above via tryParkDualProbe.
    const softVersion =
      err instanceof ProtocolVersionError ||
      err.name === "ProtocolVersionError" ||
      (err as { code?: string }).code === "version_selected";
    if (softVersion) {
      return;
    }

    // Hard fail: tear down carrier + transport
    this.carrier.close();
    void this.options.transport.close().catch(() => {});
    this.onClose.execute();
  }
  get negotiatedVersion(): DtlsVersion {
    return DtlsVersion.V1_3;
  }

  get remoteCertificate(): Buffer | undefined {
    return this.remoteCert;
  }

  /** Negotiated SRTP profile from use_srtp (EncryptedExtensions / ClientHello). */
  get srtpProfile(): SrtpProfile | undefined {
    return this.negotiatedSrtpProfile as SrtpProfile | undefined;
  }

  /**
   * Package-internal: reinject a datagram (dual-engine association).
   * Not a stable Public API — Epic 2 may re-export a carrier interface.
   *
   * Calls engine RX directly (not carrier.inject) so association-owned inject
   * handlers cannot re-enter demux when dual commit reinjects SH/HRR.
   */
  injectDatagram(
    bytes: Buffer,
    peer?: [string, number] | { address?: string; port?: number } | string,
    rxGeneration?: number,
  ): Promise<void> | void {
    const self = this as this & {
      handleDatagram: (
        data: Buffer,
        addr?: any,
        rxGeneration?: number,
      ) => void | Promise<void>;
    };
    return self.handleDatagram(Buffer.from(bytes), peer, rxGeneration);
  }
}
