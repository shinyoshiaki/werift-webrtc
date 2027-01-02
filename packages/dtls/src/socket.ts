import { setImmediate, setTimeout } from "timers/promises";
import {
  classifyAlert,
  createAlertRecord,
  type DtlsAlert,
  DtlsAlertError,
} from "./alert";
import type { DtlsHandshakeCarrier } from "./carrier/types";
import {
  type CipherSuites,
  type Dtls13NamedGroups,
  NamedCurveAlgorithmList,
  type SignatureHash,
  signatures,
} from "./cipher/const";
import { assertDtls12CipherSuitesOption } from "./cipher/dtls12Suites";
import { exportKeyingMaterial } from "./cipher/prf";
import { HandshakeVerificationError } from "./cipher/signature12";
import { SessionType, type SessionTypes } from "./cipher/suites/abstract";
import {
  assertDtls13KeyShareGroups,
  assertDtls13NamedGroups,
  isHybridNamedGroup,
} from "./cipher/tls13/keyExchange";
import { isMlDsa44Supported } from "./cipher/tls13/mlDsa";
import { schemesForKey } from "./cipher/tls13/signature";
import { CipherContext, normalizePem } from "./context/cipher";
import { DtlsContext } from "./context/dtls";
import { SrtpContext } from "./context/srtp";
import { TransportContext } from "./context/transport";
import type { Dtls13Connection } from "./engine/v1_3/connection";
import type { EarlyDataBufferStats } from "./engine/v1_3/early-data-buffer";
import {
  type DtlsReadiness,
  EARLY_APP_DATA_RETENTION_MS,
  type ExternalPsk,
  resolveMaxEarlyAppDataBytes,
  resolveMaxEarlyAppDataRecords,
} from "./engine/v1_3/types";
import { HandshakeType } from "./handshake/const";
import { peerKeyFromAddr } from "./handshake/extensions/cookie";
import { EllipticCurves } from "./handshake/extensions/ellipticCurves";
import { ExtendedMasterSecret } from "./handshake/extensions/extendedMasterSecret";
import { RenegotiationIndication } from "./handshake/extensions/renegotiationIndication";
import { Signature } from "./handshake/extensions/signature";
import {
  DEFAULT_SIGNATURE_SCHEMES,
  SignatureScheme13,
} from "./handshake/extensions/signatureAlgorithms";
import { UseSRTP } from "./handshake/extensions/useSrtp";
import type { Alert } from "./handshake/message/alert";
import type { HandshakeValidation } from "./handshake/validation";
import type { Address, DatagramRxMeta, Transport } from "./imports/common";
import { binaryData, debug, Event, EventDisposer } from "./imports/common";
import type { SrtpProfile } from "./imports/rtp";
import {
  associationHasPeerAuth,
  normalizeLoopbackHost,
  normalizePeerTuple,
  type PeerIdentityMode,
  resolvePeerIdentityModeValues,
} from "./peer";
import { assertDtls12Mtu, createPlaintext } from "./record/builder";
import {
  AlertDesc,
  AlertLevel,
  alertDescName,
  ContentType,
} from "./record/const";
import type { FragmentedHandshake } from "./record/message/fragment";
import type { DtlsPlaintext } from "./record/message/plaintext";
import { HandshakeReassembler } from "./record/message/reassembler";
import { parsePacket, parsePlainTextRecord } from "./record/receive";
import type { Extension } from "./typings/domain";
import {
  DtlsVersion,
  DtlsVersionSelected,
  normalizeProtocolVersions,
  ProtocolVersionError,
} from "./version";

export type { PeerIdentityMode } from "./peer";

const { decode, types } = binaryData;

const DTLS_RECORD_HEADER_LENGTH = 13;

const log = debug("werift-dtls : packages/dtls/src/socket.ts : log");
const err = debug("werift-dtls : packages/dtls/src/socket.ts : err");
/** Debug output of `record/receive.ts`, which is Sans-I/O and takes it as a callback. */
const receiveLogs = {
  log: debug("werift-dtls : packages/dtls/record/receive.ts : log"),
  err: debug("werift-dtls : packages/dtls/record/receive.ts : err"),
};

export class DtlsSocket {
  /** Default upper bound (ms) for waiting until an alert has been sent. */
  static AlertSendTimeoutMs = 200;
  /** @internal Max `length` of a Finished held before its CCS. */
  static readonly MaxHeldFinishedLength = 64;
  /** @internal Max fragments of one Finished held before its CCS. */
  static readonly MaxHeldFinishedFragments = 16;

  public options: Options;
  public sessionType: SessionTypes;

  readonly onConnect = new Event();
  readonly onData = new Event<[Buffer]>();
  /**
   * Fires with a {@link DtlsAlertError} when the connection ends with a fatal
   * alert (received from the peer, or sent by this side when it rejected the
   * peer certificate), and with other errors raised by the handshake.
   */
  readonly onError = new Event<[Error]>();
  /** Fires once when the peer closed the connection with close_notify. */
  readonly onClose = new Event();
  /** Fires for every alert received from the peer (before onClose / onError). */
  readonly onAlert = new Event<[DtlsAlert]>();
  /**
   * DTLS 1.2 server only: the connected peer started a new association on the
   * same transport (an epoch-0 ClientHello after connect, RFC 6347 §4.2.8) and
   * its handshake completed — cookie exchange, the client Finished (and
   * CertificateVerify with `certificateRequest`) verified and
   * `verifyRemoteCertificate` passed. The keys, `remoteCertificate`,
   * `exportKeyingMaterial()` and the SRTP profile now belong to the new
   * association; derive keying material again. `onConnect` does not fire
   * again. See {@link Options.acceptPeerRestart}.
   * @see tests/e2e/self12_post_hs_epoch0_handshake.test.ts "a peer that restarts its DTLS 1.2 association with the same certificate is switched to the new keys"
   */
  readonly onPeerRestart = new Event<[]>();
  readonly transport: TransportContext;
  cipher: CipherContext;
  dtls: DtlsContext;
  srtp: SrtpContext = new SrtpContext();

  private _connected = false;
  /**
   * DTLS 1.2 readiness latch. 1.2 has no separate milestones, so the first
   * `connected` edge reaches all three at once; like the 1.3 engine latch it
   * never resets on close or renegotiation.
   */
  private legacyReadinessReached = false;
  /**
   * Milestones the selected DTLS 1.3 engine reached, kept per milestone when
   * that engine is retired (close / failure), so readiness and its waiters
   * keep reporting exactly what was reached.
   */
  private retiredEngine13Readiness?: DtlsReadiness;
  /** Key exchange group of the selected DTLS 1.3 engine after it retired. */
  private retiredEngine13NegotiatedGroup?: number;

  get connected(): boolean {
    return this._connected;
  }

  set connected(value: boolean) {
    this._connected = value;
    if (value) this.legacyReadinessReached = true;
  }

  extensions: Extension[] = [];
  /**
   * Assembled handshake handler. `peer` is the source of the datagram that
   * produced these messages (explicit UDP/inject addr) — async handlers must
   * reply to this address rather than reading mutable transport.rinfo.
   */
  onHandleHandshakes!: (
    assembled: FragmentedHandshake[],
    peer?: Address,
    meta?: DatagramRxMeta,
    /** Record sequence number of the record that completed `assembled`. */
    recordSequence?: number,
  ) => Promise<void>;

  /** Partially received handshake messages (RFC 6347 §4.2.3). */
  private readonly reassembler = new HandshakeReassembler({
    log: debug(
      "werift-dtls : packages/dtls/src/record/message/reassembler.ts : err",
    ),
  });
  /**
   * DTLS 1.2 application data received before the peer was authenticated.
   * Test: tests/e2e/self12_peer_auth_finished.test.ts "application data that overtakes the server Finished is delivered after onConnect"
   */
  private legacy12EarlyAppData: {
    data: Buffer;
    rxGeneration?: number;
    receivedAt: number;
  }[] = [];
  private legacy12EarlyAppDataBytes = 0;
  private readonly maxLegacy12EarlyRecords: number;
  private readonly maxLegacy12EarlyBytes: number;
  private legacy12EarlyFinishedTimer?: ReturnType<typeof globalThis.setTimeout>;
  private legacy12EarlyDroppedPackets = 0;
  private legacy12EarlyDroppedBytes = 0;
  /**
   * The peer's epoch-1 Finished that arrived before its ChangeCipherSpec.
   * Test: tests/e2e/self12_peer_auth_finished.test.ts "a Finished split into fragments that all overtake the CCS is reassembled after the CCS, without a retransmission"
   */
  private legacy12EarlyFinished?: {
    fragments: FragmentedHandshake[];
    heldAt: number;
    recordEpoch: number;
    peer?: Address;
    meta?: DatagramRxMeta;
    ownership: number;
    dtls: DtlsContext;
  };
  private legacy12EarlyAppDataTimer?: ReturnType<typeof globalThis.setTimeout>;
  /** close_notify or a fatal alert was sent: no record is sent any more. */
  private alertSent = false;
  /**
   * This side sent a fatal alert: a kept DTLS 1.3 engine reports nothing more.
   * Test: tests/alert.test.ts "close() after a local fatal alert"
   */
  private localFatalAlertSent = false;
  /** The alert that is being sent (shared with concurrent close calls). */
  private alertSending?: Promise<void>;
  /**
   * The connection ended (close_notify / fatal alert sent or received, or
   * close()): received records are no longer processed.
   */
  private ended = false;

  /** When set, DTLS 1.3 engine owns the transport and crypto state. */
  protected engine13?: Dtls13Connection;
  /**
   * Bridge subscriptions for the active / parked 1.3 candidate.
   * Disposed on hard close, version commit to 1.2, or re-bridge so dead
   * candidates cannot surface stale onConnect / onError / onClose.
   */
  private engine13Bridge = new EventDisposer();
  /** Opaque carrier generation provider for the DTLS 1.3 RX queue. */
  private rxGenerationProvider?: () => number | undefined;
  /** Ownership epoch for asynchronous DTLS 1.2 handshake handlers. */
  private legacy12HandshakeOwnership = 0;
  /** Wakes readiness waiters when a dual-stack association selects 1.3. */
  private readonly onEngine13Selected = new Event<[]>();
  /** Negotiated / configured protocol versions (priority order). */
  readonly protocolVersions: DtlsVersion[];

  constructor(options: Options, sessionType: SessionTypes) {
    this.options = options;
    this.sessionType = sessionType;
    this.protocolVersions = normalizeProtocolVersions(
      this.options.protocolVersions,
    );
    if (this.protocolVersions.includes(DtlsVersion.V1_2)) {
      assertDtls12Mtu(this.options.mtu);
    }
    assertNamedGroupsOption(
      this.options.namedGroups,
      this.protocolVersions,
      (this.options as DtlsInternalOptions).isX25519MLKEM768Supported,
    );
    assertKeyShareGroupsOption(
      this.options.keyShareGroups,
      this.options.namedGroups,
      this.protocolVersions,
      (this.options as DtlsInternalOptions).isX25519MLKEM768Supported,
    );
    assertDtls12CipherSuitesOption(this.options.cipherSuites);
    assertPeerAuthenticationOptions(this.options, this.protocolVersions);
    assertVerifyHelloVerifyCookieOption(
      this.options.verifyHelloVerifyCookie,
      this.protocolVersions,
    );
    // Test: tests/e2e/self12_peer_auth_boundaries.test.ts "DTLS 1.2 rejects an invalid %s (%s) in the constructor"
    this.maxLegacy12EarlyRecords = resolveMaxEarlyAppDataRecords(
      this.options.maxEarlyAppDataRecords,
    );
    this.maxLegacy12EarlyBytes = resolveMaxEarlyAppDataBytes(
      this.options.maxEarlyAppDataBytes,
    );
    this.dtls = new DtlsContext(this.options, this.sessionType);
    this.cipher = new CipherContext(
      this.sessionType,
      this.options.cert,
      this.options.key,
      this.options.signatureHash,
    );
    this.transport = new TransportContext(this.options.transport);
    this.setupExtensions();
    this.transport.socket.onData = this.udpOnMessage;
  }

  /** True when this socket is operating on the DTLS 1.3 engine. */
  get isDtls13(): boolean {
    return !!this.engine13;
  }

  /**
   * Named group of the key exchange, or undefined before it is fixed.
   * DTLS 1.3: the ServerHello key_share group (e.g. `HybridNamedGroup.X25519MLKEM768`
   * = 0x11ec, `NamedCurveAlgorithm.x25519_29` = 29), kept after close.
   * DTLS 1.2: the ECDHE curve of ServerKeyExchange.
   * @see tests/e2e/self13_hybrid.test.ts "both hybrid preferred: X25519MLKEM768 is negotiated and application data round-trips"
   */
  get negotiatedGroup(): number | undefined {
    if (this.engine13) return this.engine13.negotiatedGroup;
    if (this.retiredEngine13NegotiatedGroup !== undefined) {
      return this.retiredEngine13NegotiatedGroup;
    }
    return this.cipher.localKeyPair?.curve;
  }

  /**
   * @internal How the DTLS 1.3 peer was authenticated: its CertificateVerify
   * scheme, or the external PSK. Undefined before that, and on DTLS 1.2.
   */
  get peerAuthentication():
    | { type: "certificate"; signatureScheme: number }
    | { type: "external-psk" }
    | undefined {
    const engine = this.engine13;
    if (!engine?.readiness.peerHandshakeAuthenticated) return undefined;
    if (engine.pskSelected) return { type: "external-psk" };
    return engine.peerSignatureScheme === undefined
      ? undefined
      : { type: "certificate", signatureScheme: engine.peerSignatureScheme };
  }

  /**
   * @internal Cryptographic readiness; SDP authentication is deliberately absent.
   *
   * Lifecycle contract (DTLS 1.2 and 1.3 alike): each milestone latches to
   * true once for the association and never returns to false, including on
   * close, failure or renegotiation. Termination is reported through
   * onClose / onError, not by readiness going back to false.
   */
  get readiness(): DtlsReadiness {
    if (this.engine13) return { ...this.engine13.readiness };
    if (this.retiredEngine13Readiness) {
      return { ...this.retiredEngine13Readiness };
    }
    const reached = this.legacyReadinessReached;
    return {
      writeReady: reached,
      peerHandshakeAuthenticated: reached,
      handshakeComplete: reached,
    };
  }

  /** @internal Association-lifetime DTLS 1.3 retransmissions. */
  get totalRetransmitCount(): number {
    return this.engine13?.totalRetransmitCount ?? 0;
  }

  /**
   * @internal Pre-authentication application data held / dropped (DTLS 1.3 or 1.2).
   * @see tests/e2e/self12_peer_auth_boundaries.test.ts "earlyDataStats reports the records held and dropped before the server Finished"
   */
  get earlyDataStats(): EarlyDataBufferStats {
    return this.engine13?.earlyDataStats ?? this.legacy12EarlyDataStats();
  }

  /** @internal */
  protected legacy12EarlyDataStats(): EarlyDataBufferStats {
    return {
      bufferedPackets: this.legacy12EarlyAppData.length,
      bufferedBytes: this.legacy12EarlyAppDataBytes,
      droppedPackets: this.legacy12EarlyDroppedPackets,
      droppedBytes: this.legacy12EarlyDroppedBytes,
    };
  }

  private countLegacy12EarlyDrop(bytes: number) {
    this.legacy12EarlyDroppedPackets += 1;
    this.legacy12EarlyDroppedBytes += bytes;
  }

  /** @internal */
  async waitForWriteReady(): Promise<void> {
    await this.waitForSelectedReadiness("writeReady", (engine) =>
      engine.waitForWriteReady(),
    );
    if (!this.engine13) return;
    const profile = this.engine13.srtpProfile;
    if (profile !== undefined) this.srtp.srtpProfile = profile;
  }

  /** @internal */
  waitForPeerHandshakeAuthenticated(): Promise<void> {
    return this.waitForSelectedReadiness(
      "peerHandshakeAuthenticated",
      (engine) => engine.waitForPeerHandshakeAuthenticated(),
    );
  }

  /** @internal */
  waitForHandshakeComplete(): Promise<void> {
    return this.waitForSelectedReadiness("handshakeComplete", (engine) =>
      engine.waitForHandshakeComplete(),
    );
  }

  /**
   * @internal Drop held pre-authentication application data (a held DTLS 1.2
   * Finished is kept).
   * @see tests/e2e/self12_peer_auth_finished.test.ts "clearEarlyDataBuffer() drops held application data but keeps a Finished held until its CCS"
   * @see tests/e2e/self12_peer_auth_generation.test.ts "a Finished held before its ChangeCipherSpec in an old generation is not processed after a generation switch"
   */
  clearEarlyDataBuffer(): void {
    this.engine13?.clearEarlyAppData();
    this.dropLegacy12EarlyAppDataRecords();
  }

  /**
   * @internal Opaque carrier generation provider for the DTLS 1.3 RX queue
   * (e.g. ICE generation, owned by the WebRTC layer). Queued datagrams whose
   * accept-time `rxGeneration` differs at execution time are dropped, closing
   * the ICE-restart RX race. Unset = no check.
   */
  setExpectedRxGeneration(provider?: () => number | undefined): void {
    this.rxGenerationProvider = provider;
    if (this.engine13) this.engine13.expectedRxGeneration = provider;
  }

  /**
   * Check the carrier generation at every DTLS 1.2 receive boundary.
   *
   * DTLS 1.3 performs this check again when its record queue resumes.  The
   * legacy path has asynchronous Flight handlers instead, so the association
   * must reject an old datagram both before parsing and after each await.  An
   * unset provider means this socket is being used by the standalone UDP API,
   * where no carrier generation exists and the check is intentionally disabled.
   */
  protected isCurrentRxGeneration(rxGeneration?: number): boolean {
    const expected = this.rxGenerationProvider?.();
    if (expected === undefined) return true;
    return rxGeneration !== undefined && rxGeneration === expected;
  }

  private waitForLegacyReadiness(): Promise<void> {
    // Same as the 1.3 latch: a reached milestone stays reached.
    if (this.legacyReadinessReached) return Promise.resolve();
    if (this.associationTornDown) {
      return Promise.reject(
        new Error("DTLS association closed before readiness"),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const connected = this.onConnect.subscribe(() => {
        cleanup();
        resolve();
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
        connected.unSubscribe();
        failed.unSubscribe();
        closed.unSubscribe();
      };
      if (this.connected) {
        cleanup();
        resolve();
      }
    });
  }

  /**
   * Wait for the readiness milestone owned by the selected protocol engine.
   * A dual-stack server has no 1.3 engine until ClientHello is classified, so
   * choosing the legacy latch at call time would accidentally turn 0.5-RTT
   * readiness into a full-handshake wait.
   */
  private waitForSelectedReadiness(
    milestone: keyof DtlsReadiness,
    wait13: (engine: Dtls13Connection) => Promise<void>,
  ): Promise<void> {
    // Readiness is a latch (see `readiness`): a milestone already reached
    // stays reached after close, for dual-stack / 1.3 configs exactly as for
    // 1.2-only. Check it before the terminal state.
    if (this.readiness[milestone]) return Promise.resolve();
    if (!this.protocolVersions.includes(DtlsVersion.V1_3)) {
      return this.waitForLegacyReadiness();
    }
    if (this.associationTornDown) {
      return Promise.reject(
        new Error("DTLS association closed before readiness"),
      );
    }

    return new Promise<void>((resolve, reject) => {
      const disposer = new EventDisposer();
      let settled = false;
      let attachedEngine: Dtls13Connection | undefined;
      let waitGeneration = 0;

      const cleanup = () => {
        disposer.dispose();
        attachedEngine = undefined;
        waitGeneration++;
      };
      const resolveReady = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const rejectReady = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      };

      const attachCurrentEngine = () => {
        const engine = this.engine13;
        if (settled || !engine || attachedEngine === engine) return;
        attachedEngine = engine;
        const generation = ++waitGeneration;
        void wait13(engine).then(
          () => {
            // A candidate that was parked/released for DTLS 1.2 is not the
            // association's selected readiness source.  Wait for the legacy
            // onConnect edge instead of resolving from a stale candidate.
            if (
              settled ||
              generation !== waitGeneration ||
              this.engine13 !== engine
            ) {
              return;
            }
            resolveReady();
          },
          (error) => {
            if (settled || generation !== waitGeneration) return;
            attachedEngine = undefined;
            if (this.isSoftVersionSelectionError(error)) {
              // DtlsVersionSelected is an internal dual-stack transition, not
              // a readiness failure.  The association now owns the waiter and
              // will resolve it from the committed 1.2 onConnect (or attach a
              // newly selected 1.3 engine).
              return;
            }
            rejectReady(error);
          },
        );
      };
      const observeCurrentAssociation = () => {
        if (settled) return;
        if (this.engine13) {
          attachCurrentEngine();
        } else if (this.connected) {
          resolveReady();
        }
      };

      this.onEngine13Selected
        .subscribe(observeCurrentAssociation)
        .disposer(disposer);
      this.onConnect
        .subscribe(() => {
          // DTLS 1.3 onConnect is not handshakeComplete for the three
          // readiness milestones; the engine waiter remains authoritative.
          if (!this.engine13) resolveReady();
        })
        .disposer(disposer);
      this.onError
        .subscribe((error) => {
          // The dual client normally filters this transition before it reaches
          // the public socket event. Keep the association waiter tolerant if a
          // subclass exposes it during the handoff.
          if (this.isSoftVersionSelectionError(error)) {
            observeCurrentAssociation();
            return;
          }
          rejectReady(error);
        })
        .disposer(disposer);
      this.onClose
        .subscribe(() => {
          rejectReady(new Error("DTLS association closed before readiness"));
        })
        .disposer(disposer);

      // Close the subscribe-before-state-check race, including a 1.3 engine
      // constructed before this waiter was registered.
      observeCurrentAssociation();
    });
  }

  /** A dual 1.3 probe uses this rejection to transition to the 1.2 owner. */
  private isSoftVersionSelectionError(error: unknown): boolean {
    if (!this.protocolVersions.includes(DtlsVersion.V1_2)) return false;
    const candidate = error as {
      name?: unknown;
      code?: unknown;
      version?: unknown;
    };
    return (
      (error instanceof DtlsVersionSelected ||
        candidate.name === "DtlsVersionSelected" ||
        candidate.code === "version_selected") &&
      candidate.version === DtlsVersion.V1_2
    );
  }

  renegotiation() {
    // Terminal association must not re-init flight/cipher state (invariant:
    // reconnect / renegotiation on a closed association is prohibited).
    // Test: tests/alert.test.ts "renegotiation() after a local fatal alert is rejected instead of stalling (%s)"
    if (
      this.associationTornDown ||
      this.ended ||
      this.alertSent ||
      this.transport.closed
    ) {
      const error = new Error(
        "DTLS association is closed; cannot renegotiation",
      );
      this.notify(this.onError, error);
      return;
    }
    if (this.engine13) {
      // DTLS 1.3 renegotiation is not defined; reject.
      const error = new Error(
        "renegotiation is not supported after DTLS 1.3 handshake",
      );
      this.notify(this.onError, error);
      return;
    }
    log("renegotiation", this.sessionType);
    this.releaseLegacy12PeerRestart();
    this.invalidateLegacy12HandshakeOwnership();
    // Test: tests/e2e/self12_peer_auth_renegotiation.test.ts "%s resets first; the new handshake connects with fresh role state"
    this.resetLegacy12RoleHandshake();
    this.connected = false;
    // Cancel retransmit timers on the *old* context before abandoning it.
    // Otherwise Flight.transmit sleeps keep firing against a detached DtlsContext
    // and can still TX after renegotiation replaces cipher/dtls.
    this.abortLegacy12Flight();
    this.abortAssociationWaits();
    // Fresh AbortController for the new handshake waits (previous signal aborted).
    this.associationAbort = new AbortController();
    // Test: tests/e2e/self12_peer_auth_finished.test.ts "renegotiation() drops held application data and its retention timer within one RX generation"
    this.clearLegacy12EarlyAppData();
    this.cipher = new CipherContext(
      this.sessionType,
      this.options.cert,
      this.options.key,
      this.options.signatureHash,
    );
    this.dtls = new DtlsContext(this.options, this.sessionType);
    this.srtp = new SrtpContext();
    this.extensions = [];
    this.reassembler.clear();
    this.setupExtensions();
  }

  protected udpOnMessage = (
    data: Buffer,
    addr?: Address,
    meta?: DatagramRxMeta,
  ) => {
    this.handleUdpDatagram(data, addr, meta);
  };

  /** Normalize host so 0.0.0.0 / :: match loopback pin keys used by Flight. */
  private normalizePeerHost(host: string): string {
    return normalizeLoopbackHost(host);
  }

  /**
   * Resolve inbound peer for RX ownership: explicit UDP/inject addr first,
   * else last transport rinfo (may be spoofed — always gate with pin).
   */
  protected resolveInboundPeer(addr?: Address): Address | undefined {
    if (addr != null && addr[0] != null && addr[1] != null) {
      // A copy: the handshake keeps the peer past this call (async flights, a
      // held Finished), and the transport may reuse its tuple.
      // Test: tests/e2e/self12_inbound_peer_copy.test.ts "the handshake keeps the source address of each message although the transport reuses the address tuple"
      return [addr[0], addr[1]];
    }
    // Some Transport implementations expose Node's AddressInfo object instead
    // of the tuple shape; normalize it before cookie pinning and RX checks.
    const addressInfo = addr as unknown as
      | { address?: string; port?: number }
      | undefined;
    if (addressInfo?.address != null && addressInfo.port != null) {
      return [addressInfo.address, addressInfo.port];
    }
    const r = (
      this.options.transport as {
        rinfo?: { address?: string; port?: number };
      }
    ).rinfo;
    if (r?.address != null && r?.port != null) {
      return [r.address, r.port];
    }
    return undefined;
  }

  /**
   * True when inbound source matches association TX/RX pin, or no pin yet
   * (pre-cookie server / pre-connect). After pin, unknown or non-pin peer
   * must not drive handshake / app / alert lifecycle (RX ownership).
   *
   * Peer-authentication vs address pin are separate:
   * - UDP 5-tuple pin: require matching source address when present
   * - authenticated-single-peer transport (ICE / peerAuthenticated): the
   *   transport path is the identity; addressless RX is accepted even if a
   *   pin was set for TX convenience (WebRTC does not pass rinfo into DTLS)
   */
  protected matchesPinnedPeer(addr?: Address): boolean {
    // Transport identity is the peer: 5-tuple is not an auth boundary.
    // Accept addressless and alternate addresses (ICE may not expose stable rinfo).
    if (this.isAuthenticatedSinglePeerTransport()) return true;
    // No association pin: every source is processed.
    if (this.peerIdentityMode === "unpinned") return true;
    const pin = this.transport.pinnedPeer;
    if (!pin) return true;
    if (!addr) {
      // datagram-address after pin: addressless RX is a drop.
      return false;
    }
    const a: [string, number] = [this.normalizePeerHost(addr[0]), addr[1]];
    const p: [string, number] = [this.normalizePeerHost(pin[0]), pin[1]];
    return peerKeyFromAddr(a) === peerKeyFromAddr(p);
  }

  /**
   * Resolved peer-identity policy for this association.
   * Prefer explicit {@link Options.peerIdentityMode}; otherwise infer from
   * transport.peerAuthenticated / addressValidation for backward compatibility.
   */
  get peerIdentityMode(): PeerIdentityMode {
    return resolvePeerIdentityModeValues(
      this.options.peerIdentityMode,
      (this.options.transport as { peerAuthenticated?: boolean })
        .peerAuthenticated,
      this.options.addressValidation,
      this.protocolVersions.includes(DtlsVersion.V1_3),
    );
  }

  /**
   * Transport path already authenticates a single peer (ICE / equivalent).
   * Distinct from TransportContext.pinnedPeer (UDP return-routability).
   * Driven by {@link peerIdentityMode} (public Options) when set.
   */
  protected isAuthenticatedSinglePeerTransport(): boolean {
    return this.peerIdentityMode === "authenticated-single-peer";
  }

  /**
   * After keys exist (connected or write epoch advanced), only epoch>0 records
   * are cryptographically authenticated for lifecycle alerts. Epoch-0 fatal /
   * close_notify must not tear down a post-handshake association (unauth DoS).
   */
  protected isAuthenticatedLegacy12Record(
    epoch: number,
    contentType: "alert" | "handshake" | "applicationData",
  ): boolean {
    if (epoch > 0) return true;
    // Before keys exist every record is epoch 0.
    if (!this.connected && this.dtls.epoch === 0) return true;
    // The peer may still send a plaintext (epoch-0) alert after this side
    // advanced its write epoch, e.g. the server's bad_certificate answering
    // the client's Flight5 before its own ChangeCipherSpec. Only alerts are
    // accepted there, and only until the handshake completed.
    return contentType === "alert" && !this.connected;
  }

  /**
   * Peer-auth boundary for DTLS 1.2 association lifecycle (alerts / HS errors).
   *
   * - UDP pin after cookie / connect (classic return-routability / datagram-address)
   * - authenticated-single-peer transport (ICE peerAuthenticated / ice-authenticated):
   *   AEAD-protected records must not be treated as "pre-auth" merely because
   *   the transport does not expose a 5-tuple (WebRTC IceTransport).
   *
   * These modes are not interchangeable for TX routing (pin still owns UDP TX),
   * but either is sufficient for association-lifecycle alert decisions.
   */
  protected hasAssociationPeerAuth(): boolean {
    // Without ICE identity or the unpinned mode, an association (client or
    // server) stays silent until its return-routability pin is established.
    return associationHasPeerAuth({
      hasPinnedPeer: !!this.transport.pinnedPeer,
      identityMode: this.peerIdentityMode,
    });
  }

  /**
   * Check ownership before an asynchronous legacy handshake rejection is
   * allowed to change association state.
   *
   * The receive path validates these conditions before starting the async
   * handler, but a later rejection resumes outside that synchronous boundary.
   * A DTLS 1.2 handler from an old ICE generation, a released dual candidate,
   * or a changed peer pin must be discarded instead of failing the current
   * association.
   */
  protected ownsLegacy12Handshake(
    ownership: number,
    rxGeneration: number | undefined,
    peer?: Address,
  ): boolean {
    return (
      ownership === this.legacy12HandshakeOwnership &&
      !this.associationTornDown &&
      !this.engine13 &&
      this.isCurrentRxGeneration(rxGeneration) &&
      this.matchesPinnedPeer(peer)
    );
  }

  /**
   * Invalidate legacy handshake callbacks that no longer own the association.
   * Used by dual-version selection and renegotiation before replacing the
   * lower-level state while keeping the public socket alive.
   */
  protected invalidateLegacy12HandshakeOwnership(): void {
    this.legacy12HandshakeOwnership++;
  }

  /**
   * @internal Predicate: false once the handshake an async handler started in
   * was replaced (renegotiation(), version commit).
   * @see tests/e2e/self12_peer_auth_renegotiation.test.ts "Finished waiting for a missing CertificateVerify (the client flight wait is aborted)"
   */
  protected captureLegacy12Handshake(): () => boolean {
    const ownership = this.legacy12HandshakeOwnership;
    const dtls = this.dtls;
    return () =>
      ownership === this.legacy12HandshakeOwnership && dtls === this.dtls;
  }

  /** @internal Drop role-specific DTLS 1.2 handshake state on {@link renegotiation}. */
  protected resetLegacy12RoleHandshake(): void {}

  /**
   * @internal Hand a received DTLS 1.2 record of a peer-restart handshake to
   * its successor; true = consumed (the connected association never sees it).
   * Only the server accepts a peer restart.
   */
  protected routeLegacy12PeerRestartRecord(
    _packet: DtlsPlaintext,
    _peer: Address | undefined,
    _meta: DatagramRxMeta | undefined,
  ): boolean {
    return false;
  }

  /**
   * @internal Whether {@link routeLegacy12PeerRestartRecord} can consume a
   * record; false lets the application-data fast path skip the packet object.
   */
  protected hasLegacy12PeerRestart(): boolean {
    return false;
  }

  /**
   * @internal Drop a pending peer-restart successor (the association ended or
   * was reset). Only the server has one.
   */
  protected releaseLegacy12PeerRestart(): void {}

  /** @internal Carrier generation provider, shared with a peer-restart successor. */
  protected get legacy12RxGenerationProvider():
    | (() => number | undefined)
    | undefined {
    return this.rxGenerationProvider;
  }

  /**
   * @internal Whether `packet` (epoch > 0) authenticates under this socket's
   * current keys. Decryption has no side effect.
   */
  protected decryptsLegacy12Record(packet: DtlsPlaintext): boolean {
    try {
      this.cipher.decryptPacket(packet);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @internal Switch this connected DTLS 1.2 association to the one a
   * peer-restart successor completed (RFC 6347 §4.2.8: the old association is
   * discarded so overlapping epochs are not confused). The keys, record
   * numbering, SRTP profile and the peer certificate are the successor's; the
   * application data it held until its peer was authenticated moves here and
   * is delivered by {@link flushLegacy12EarlyAppData}.
   * @see tests/e2e/self12_post_hs_epoch0_handshake.test.ts "a peer that restarts its DTLS 1.2 association with the same certificate is switched to the new keys"
   */
  protected adoptLegacy12Association(successor: DtlsSocket): void {
    const held = successor.takeLegacy12EarlyAppData();
    successor.retireLegacy12Successor(true);
    // Handlers that started under the old keys stop (captureLegacy12Handshake).
    this.invalidateLegacy12HandshakeOwnership();
    this.cancelLegacy12FlightTimers();
    this.clearLegacy12EarlyAppData();
    this.reassembler.clear();
    this.cipher = successor.cipher;
    this.dtls = successor.dtls;
    this.srtp = successor.srtp;
    this.acceptedRemoteCertificate = successor.acceptedRemoteCertificate;
    this.legacy12EarlyAppData = held;
    this.legacy12EarlyAppDataBytes = held.reduce(
      (sum, { data }) => sum + data.length,
      0,
    );
  }

  /**
   * @internal End a peer-restart successor without any event, alert or
   * transport close (its transport is a view of the parent's). An adopted
   * successor keeps its DtlsContext / TransportContext running: the parent
   * owns them now (e.g. Flight6 is resent for a retransmitted Finished).
   */
  protected retireLegacy12Successor(adopted: boolean): void {
    this.invalidateLegacy12HandshakeOwnership();
    if (!adopted) {
      this.abortLegacy12Flight();
      this.transport.stopFlights();
    }
    this.clearLegacy12EarlyAppData();
    this.reassembler.clear();
    this.associationTornDown = true;
    this.ended = true;
    this.abortAssociationWaits();
  }

  /** Restore transport.rinfo to pin so spoof sources do not stick for later TX fallbacks. */
  protected restorePinnedRinfo(): void {
    const pin = this.transport.pinnedPeer;
    if (!pin) return;
    const t = this.options.transport as {
      rinfo?: { address?: string; port?: number };
    };
    t.rinfo = { address: pin[0], port: pin[1] };
  }

  /**
   * Process one UDP datagram on the DTLS 1.2 record path.
   * Subclasses (dual client) may intercept before calling this.
   *
   * RX ownership (when pin set): drop non-pin peers before parse/decrypt so
   * spoofed UDP / carrier inject cannot deliver app data or force terminal
   * via unauthenticated alerts.
   */
  protected handleUdpDatagram(
    data: Buffer,
    addr?: Address,
    meta?: DatagramRxMeta,
  ): void {
    // Terminal association: drop all RX (no onData / handshake resume after fatal).
    if (this.associationTornDown || this.ended) return;
    // ICE restart can occur after the datagram has been accepted by the
    // transport but before this handler starts.  Reject that stale generation
    // before parse/decrypt so it cannot advance a DTLS 1.2 association.
    if (!this.isCurrentRxGeneration(meta?.rxGeneration)) return;

    const peer = this.resolveInboundPeer(addr);
    // Association peer pin owns RX as well as TX once set (cookie / connect).
    if (!this.matchesPinnedPeer(peer)) {
      log(
        this.dtls.sessionId,
        "DTLS 1.2: drop RX from non-association peer",
        peerKeyFromAddr(
          peer
            ? ([this.normalizePeerHost(peer[0]), peer[1]] as [string, number])
            : undefined,
        ),
        peerKeyFromAddr(
          this.transport.pinnedPeer
            ? ([this.transport.pinnedPeer[0], this.transport.pinnedPeer[1]] as [
                string,
                number,
              ])
            : undefined,
        ),
      );
      this.restorePinnedRinfo();
      return;
    }

    if (data.length >= DTLS_RECORD_HEADER_LENGTH) {
      const contentType = data.readUInt8(0);
      const contentLen = data.readUInt16BE(11);
      if (
        contentType === ContentType.applicationData &&
        data.length === DTLS_RECORD_HEADER_LENGTH + contentLen &&
        !this.hasLegacy12PeerRestart()
      ) {
        // Steady state: a single application-data record in the datagram.
        // Decrypt and deliver without parsePacket's packets array,
        // DtlsPlaintext/header objects or message array.
        try {
          const recordEpoch = data.readUInt16BE(3);
          const sequenceNumber = data.readUIntBE(5, 6);
          const version = (data.readUInt8(1) << 8) | data.readUInt8(2);
          const decrypted = this.cipher.decryptRecord(
            contentType,
            version,
            recordEpoch,
            sequenceNumber,
            data.subarray(DTLS_RECORD_HEADER_LENGTH),
          );
          this.dtls.remoteEpoch = Math.max(this.dtls.remoteEpoch, recordEpoch);
          if (this.associationTornDown) return;
          if (this.ended || !this.isCurrentRxGeneration(meta?.rxGeneration)) {
            return;
          }
          if (
            !this.isAuthenticatedLegacy12Record(recordEpoch, "applicationData")
          ) {
            log(
              this.dtls.sessionId,
              "DTLS 1.2: drop unauthenticated application_data",
              recordEpoch,
            );
            return;
          }
          if (!this.connected) {
            this.holdLegacy12EarlyAppData(
              decrypted,
              recordEpoch,
              meta?.rxGeneration,
            );
            return;
          }
          this.onData.executeIsolated1(this.notifyListenerError, decrypted);
        } catch (error) {
          // An invalid record (e.g. failed to decrypt) is discarded.
          err(this.dtls.sessionId, "catch udpOnMessage error", error);
        }
        return;
      }
    }

    const packets = parsePacket(data);

    for (const packet of packets) {
      // An alert earlier in this datagram may have ended the connection.
      if (this.ended) return;
      try {
        // Re-check: async fatal during multi-record datagram must stop mid-loop.
        if (this.associationTornDown) return;
        // A synchronous callback for an earlier record may restart ICE.  The
        // remainder of this datagram belongs to the old generation too.
        if (!this.isCurrentRxGeneration(meta?.rxGeneration)) return;
        // A record of a peer-restart handshake goes to its successor, never to
        // the connected association (RFC 6347 §4.2.8).
        if (this.routeLegacy12PeerRestartRecord(packet, peer, meta)) continue;
        const recordEpoch = packet.recordLayerHeader.epoch;
        if (
          packet.recordLayerHeader.contentType === ContentType.applicationData
        ) {
          // Application data is the per-packet steady state: decrypt and
          // deliver without the intermediate message array / object that
          // parsePlainTextRecord builds for other record types.
          const data = this.cipher.decryptPacket(packet);
          this.dtls.remoteEpoch = Math.max(this.dtls.remoteEpoch, recordEpoch);
          if (this.associationTornDown) return;
          if (this.ended || !this.isCurrentRxGeneration(meta?.rxGeneration))
            return;
          if (
            !this.isAuthenticatedLegacy12Record(recordEpoch, "applicationData")
          ) {
            log(
              this.dtls.sessionId,
              "DTLS 1.2: drop unauthenticated application_data",
              recordEpoch,
            );
            continue;
          }
          if (!this.connected) {
            this.holdLegacy12EarlyAppData(
              data,
              recordEpoch,
              meta?.rxGeneration,
            );
            continue;
          }
          this.onData.executeIsolated1(this.notifyListenerError, data);
          if (!this.isCurrentRxGeneration(meta?.rxGeneration)) return;
          continue;
        }
        const messages = parsePlainTextRecord(
          this.dtls,
          this.cipher,
          packet,
          receiveLogs,
        );
        for (const message of messages) {
          if (this.associationTornDown) return;
          if (this.ended || !this.isCurrentRxGeneration(meta?.rxGeneration))
            return;
          switch (message.type) {
            case ContentType.handshake:
              {
                // Post-handshake epoch-0 HS is unauthenticated plaintext — same
                // invariant as DTLS 1.3 (drop without lifecycle change). Must not
                // call renegotiation() / reset cipher on garbage or spoofed CH.
                if (
                  !this.isAuthenticatedLegacy12Record(
                    recordEpoch,
                    "handshake",
                  ) ||
                  (this.connected && recordEpoch < this.dtls.remoteEpoch)
                ) {
                  log(
                    this.dtls.sessionId,
                    "DTLS 1.2: drop unauthenticated handshake record",
                    recordEpoch,
                    this.connected,
                  );
                  break;
                }
                const handshake = message.data as FragmentedHandshake;
                // RFC 6347 §4.2.1: no server state before a cookie-validated ClientHello.
                // Test: tests/e2e/self12_peer_auth_boundaries.test.ts "a Certificate injected before the cookie reaches neither the verifier nor the transcript"
                if (
                  this.sessionType === SessionType.SERVER &&
                  !this.dtls.clientHelloCommitted &&
                  handshake.msg_type !== HandshakeType.client_hello_1
                ) {
                  log(
                    this.dtls.sessionId,
                    "DTLS 1.2: drop handshake before the cookie-validated ClientHello",
                    handshake.msg_type,
                  );
                  break;
                }
                // Test: tests/e2e/self12_peer_auth_finished.test.ts "a plaintext (epoch 0) Finished injected before the real one does not block the handshake"
                if (
                  handshake.msg_type === HandshakeType.finished_20 &&
                  !this.isAcceptableLegacy12Finished(recordEpoch)
                ) {
                  // Test: tests/e2e/self12_peer_auth_finished.test.ts "a Finished that overtakes its ChangeCipherSpec is processed once the CCS arrives, without a retransmission"
                  if (
                    this.holdLegacy12EarlyFinished(
                      handshake,
                      recordEpoch,
                      peer,
                      meta,
                    )
                  ) {
                    break;
                  }
                  log(
                    this.dtls.sessionId,
                    "DTLS 1.2: drop Finished outside the peer's ChangeCipherSpec epoch",
                    recordEpoch,
                    this.dtls.remoteChangeCipherSpecEpoch,
                  );
                  break;
                }
                this.processLegacy12Handshake(
                  handshake,
                  recordEpoch,
                  peer,
                  meta,
                  packet.recordLayerHeader.sequenceNumber,
                );
              }
              break;
            case ContentType.applicationData:
              {
                // Never deliver app data after association terminal teardown.
                if (this.associationTornDown || this.ended) return;
                // App data is always epoch>0 AEAD; unauthenticated epoch-0 must not deliver.
                if (
                  !this.isAuthenticatedLegacy12Record(
                    recordEpoch,
                    "applicationData",
                  )
                ) {
                  log(
                    this.dtls.sessionId,
                    "DTLS 1.2: drop unauthenticated application_data",
                    recordEpoch,
                  );
                  break;
                }
                // AEAD alone does not authenticate the peer: hold until its Finished verified.
                // Test: tests/e2e/self12_peer_auth_finished.test.ts "application data that overtakes a wrong server Finished is never delivered"
                if (!this.connected) {
                  this.holdLegacy12EarlyAppData(
                    message.data as Buffer,
                    recordEpoch,
                    meta?.rxGeneration,
                  );
                  break;
                }
                this.onData.executeIsolated1(
                  this.notifyListenerError,
                  message.data as Buffer,
                );
                // onData is synchronous and may trigger ICE restart.  Do not
                // continue processing another record from the old datagram.
                if (!this.isCurrentRxGeneration(meta?.rxGeneration)) return;
              }
              break;
            case ContentType.changeCipherSpec:
              this.handleLegacy12ChangeCipherSpec(
                packet.fragment,
                recordEpoch,
                meta,
              );
              break;
            case ContentType.alert:
              {
                const alert = message.data as DtlsAlert | undefined;
                if (!alert) break;
                // Pre-cookie (no pin): any alert is unauthenticated — drop only.
                // In the external cookie mode in every peerIdentityMode: an
                // alert before the committed ClientHello belongs to no handshake.
                // Test: tests/e2e/self12_external_cookie_verifier.test.ts "before the commit $name is dropped and the genuine ClientHello commits ($mode)"
                if (
                  this.awaitsExternallyVerifiedClientHello() ||
                  (!this.hasAssociationPeerAuth() &&
                    !(this.connected && recordEpoch > 0))
                ) {
                  log(
                    this.dtls.sessionId,
                    "DTLS 1.2: ignore pre-auth alert (no association fatal)",
                    alertDescName(alert.description) ?? alert.description,
                  );
                  break;
                }
                // Unauthenticated (epoch-0 after keys) alerts must not change
                // association lifecycle — only AEAD-protected records may.
                if (!this.isAuthenticatedLegacy12Record(recordEpoch, "alert")) {
                  log(
                    this.dtls.sessionId,
                    "DTLS 1.2: ignore unauthenticated alert (no terminal)",
                    alertDescName(alert.description) ?? alert.description,
                    "epoch",
                    recordEpoch,
                  );
                  break;
                }
                // Alert records can contain multiple alerts; each remains in
                // the authenticated peer / epoch boundary above.
                this.handleAlert(alert);
              }
              break;
          }
        }
      } catch (error) {
        // An invalid record (e.g. failed to decrypt) is discarded
        // (RFC 6347 §4.1.2.1).
        err(this.dtls.sessionId, "catch udpOnMessage error", error);
      }
    }
  }

  /** A server with `verifyHelloVerifyCookie` that committed no ClientHello yet. */
  private awaitsExternallyVerifiedClientHello() {
    return (
      this.sessionType === SessionType.SERVER &&
      this.options.verifyHelloVerifyCookie !== undefined &&
      !this.dtls.clientHelloCommitted
    );
  }

  /** Resolves once an in-flight alert has been handed to the transport. */
  alertFlushed(): Promise<void> {
    return this.alertSending ?? Promise.resolve();
  }

  /**
   * A local close() ended the connection: received records are no longer
   * processed and no handshake flight is (re)sent.
   */
  protected markEndedByLocalClose() {
    this.ended = true;
    this.releaseLegacy12PeerRestart();
    this.transport.stopFlights();
  }

  /** Whether the connection ended (alert, or close()). */
  get terminated() {
    return this.ended;
  }

  /** Whether this handshake must stop after a terminal alert or close. */
  protected get handshakeStopped() {
    return this.ended || this.alertSent;
  }

  private readonly notifyListenerError = (error: unknown) =>
    err(this.dtls.sessionId, "event listener failed", error);

  /**
   * Run the listeners of an event this socket reports, each isolated
   * (`Event.executeIsolated`): a listener's exception is logged, so an
   * application listener can never interrupt the socket's own processing
   * (ending the connection, closing the transport, the receive loop) nor
   * skip a listener registered after it.
   */
  protected notify<T extends any[]>(event: Event<T>, ...args: T) {
    // Per listener: one that throws neither skips the later listeners (e.g.
    // werift's own, if the application subscribed first) nor this socket.
    event.executeIsolated(this.notifyListenerError, ...args);
  }

  /**
   * RFC 5246 §7.2: react to an alert received from the peer. The connection
   * is ended (flights stopped, close_notify answered or the transport
   * closed) before any listener runs, and each notification is isolated, so
   * a throwing listener does not leave the socket ended but unreported.
   */
  private handleAlert(alert: DtlsAlert) {
    if (this.ended || this.associationTornDown) return;
    if (alert.description === AlertDesc.ProtocolVersion) {
      // protocol_version at any level: the peer rejected the version, so the
      // association fails with ProtocolVersionError (not a silent timeout).
      err(this.dtls.sessionId, "received protocol_version alert", alert);
      this.alertSent = true;
      this.transport.stopFlights();
      this.failFromRemoteAlert(
        alert,
        new ProtocolVersionError(
          "peer rejected protocol version (alert protocol_version)",
        ),
      );
      return;
    }
    const action = classifyAlert(alert);
    if (action === "ignore") {
      log(this.dtls.sessionId, "ignore warning alert", alert);
      this.notify(this.onAlert, alert);
      return;
    }

    this.ended = true;
    this.releaseLegacy12PeerRestart();
    this.clearLegacy12EarlyAppData();
    // Spec: tests/server.test.ts › "frees partial handshake fragments when
    // the connection ends by receiving a fatal alert / close_notify"
    this.reassembler.clear();
    // Retransmitting a handshake flight makes no sense any more.
    this.transport.stopFlights();

    if (action === "close") {
      log(this.dtls.sessionId, "received close_notify");
      this.abortLegacy12Flight();
      this.connected = false;
      this.associationTornDown = true;
      this.abortAssociationWaits();
      this.notify(this.onAlert, alert);
      // RFC 5246 §7.2.1: respond with close_notify; nothing is sent after it.
      void this.sendAlert(AlertLevel.warning, AlertDesc.CloseNotify);
      // The connection is over: the socket closes its transport once the
      // reply has been sent or timed out, like after a fatal alert (the
      // application does not need to call close()).
      void this.alertFlushed().then(() => this.finishPeerCloseNotify());
    } else {
      err(this.dtls.sessionId, "received fatal alert", alert);
      // A fatal alert is not answered (RFC 5246 §7.2.2).
      this.alertSent = true;
      this.failFromRemoteAlert(alert, new DtlsAlertError(alert, "remote"));
    }
  }

  /**
   * Fatal teardown for a received alert: the association is torn down before
   * the listeners run, then onAlert and onError fire once each. A fatal alert
   * is not a close, so onClose does not fire.
   */
  private failFromRemoteAlert(alert: DtlsAlert, error: Error) {
    if (!this.failLegacy12Association(error)) return;
    this.notify(this.onAlert, alert);
    this.notify(this.onError, error);
  }

  /**
   * After the reply to the peer's close_notify was sent (or timed out):
   * fire onClose once and close the transport. The dual client overrides it
   * to also hard-close its 1.3 candidates and carrier.
   */
  protected finishPeerCloseNotify(): Promise<void> {
    this.clearSendPeerPin();
    this.notify(this.onClose);
    return this.closeTransport();
  }

  /**
   * Send an alert to the peer, protected with the current epoch (plaintext
   * before ChangeCipherSpec, encrypted after it).
   *
   * Resolves once the transport has sent the record, or after `timeoutMs`
   * (default {@link DtlsSocket.AlertSendTimeoutMs}). It never rejects: a
   * failed send is only logged. Nothing is sent once close_notify or a fatal
   * alert has been sent or the transport is closed. Sending close_notify or a
   * fatal alert also stops the handshake flights (no retransmission). The
   * record is handed to the transport synchronously, so closing the socket
   * right after calling this does not drop it.
   *
   * A fatal alert ends the connection like a fatal error this side detected
   * itself: `onError` fires synchronously with a local {@link DtlsAlertError},
   * and the transport is closed once the alert has been sent (the returned
   * promise resolves after that).
   */
  sendAlert(
    level: AlertLevel,
    description: AlertDesc,
    options: { timeoutMs?: number } = {},
  ): Promise<void> {
    if (level === AlertLevel.fatal) {
      return this.endWithFatalAlert(description, undefined, options);
    }
    return this.transmitAlert(level, description, options);
  }

  /** Encode, protect and send one alert record (see {@link sendAlert}). */
  private transmitAlert(
    level: AlertLevel,
    description: AlertDesc,
    options: { timeoutMs?: number },
  ): Promise<void> {
    if (this.alertSent || this.transport.closed) {
      // A concurrent caller waits for the alert that is still being sent.
      return this.alertSending ?? Promise.resolve();
    }
    if (level === AlertLevel.fatal || description === AlertDesc.CloseNotify) {
      this.alertSent = true;
      this.releaseLegacy12PeerRestart();
      // A terminating alert ends the handshake too: no handshake flight is
      // sent or retransmitted after it.
      this.transport.stopFlights();
    }
    if (level === AlertLevel.fatal) {
      this.ended = true;
    }

    let sending: Promise<void>;
    try {
      const record = createAlertRecord(this.dtls, this.cipher, {
        level,
        description,
      });
      log(this.dtls.sessionId, "send alert", {
        level,
        description,
        epoch: this.dtls.epoch,
        sequenceNumber: this.dtls.recordSequenceNumber,
      });
      sending = this.transport.send(record);
    } catch (error) {
      err(this.dtls.sessionId, "failed to send alert", error);
      return Promise.resolve();
    }

    const timeoutMs = options.timeoutMs ?? DtlsSocket.AlertSendTimeoutMs;
    const timer = new AbortController();
    const done = Promise.race([
      sending,
      setTimeout(timeoutMs, undefined, { signal: timer.signal }).then(() => {
        log(this.dtls.sessionId, "alert send timeout", timeoutMs);
      }),
    ])
      .catch((error) => {
        if (timer.signal.aborted) return;
        err(this.dtls.sessionId, "failed to send alert", error);
      })
      .finally(() => timer.abort("settled"))
      // A UDP transport hands the datagram to the socket on a later tick
      // (dgram resolves the address asynchronously): closing the socket
      // right after send() resolved would drop the alert.
      .then(() => setImmediate());
    this.alertSending = done;
    return done;
  }

  /**
   * Hand one received DTLS 1.2 handshake fragment to the reassembler and the flight handlers.
   * Test: tests/e2e/self12_peer_auth_generation.test.ts "a server Finished handler of an old generation that resumes after its wait does not verify, alert or connect"
   */
  private processLegacy12Handshake(
    handshake: FragmentedHandshake,
    recordEpoch: number,
    peer: Address | undefined,
    meta: DatagramRxMeta | undefined,
    recordSequence?: number,
  ) {
    const assembled = this.handleFragmentHandshake(
      [handshake],
      recordEpoch,
    ).sort((a, b) => a.msg_type - b.msg_type);

    // Pass the datagram source so async Flight2 / protocol alerts
    // do not depend on mutable UdpTransport.rinfo after await.
    const ownership = this.legacy12HandshakeOwnership;
    this.onHandleHandshakes(assembled, peer, meta, recordSequence).catch(
      (error) => {
        err(this.dtls.sessionId, "onHandleHandshakes error", error);
        const e = error instanceof Error ? error : new Error(String(error));
        // Reject resumes after the async handshake boundary.  The
        // datagram may belong to an old ICE generation or to a
        // released dual-stack candidate; neither may tear down a
        // current association.
        if (!this.ownsLegacy12Handshake(ownership, meta?.rxGeneration, peer)) {
          log(
            this.dtls.sessionId,
            "DTLS 1.2: drop stale async handshake error",
            e.message,
          );
          return;
        }
        // Pre-cookie / unpinned: drop per-source only — never tear down
        // the listening association (unauthenticated DoS).
        if (!this.hasAssociationPeerAuth()) {
          log(
            this.dtls.sessionId,
            "DTLS 1.2: drop pre-auth handshake error (no association fatal)",
            e.message,
          );
          return;
        }
        // Post-pin: handshake failure is association-fatal.
        // Test: tests/e2e/self12_peer_auth_signature.test.ts "a malformed handshake message fails with decode_error (both roles)"
        if (error instanceof HandshakeVerificationError) {
          this.failLegacy12HandshakeVerification(error);
          return;
        }
        this.reportLegacy12Fatal(e);
      },
    );
  }

  /**
   * Hold an epoch-1 Finished that overtook its ChangeCipherSpec; false = drop it.
   * @see tests/e2e/self12_peer_auth_boundaries.test.ts "every 1-byte fragment of the server Finished arrives twice before the CCS → connected on the first CCS"
   * @see tests/e2e/self12_peer_auth_boundaries.test.ts "a Finished held longer than 2 s before its CCS is dropped, and the handshake completes through retransmission"
   */
  private holdLegacy12EarlyFinished(
    handshake: FragmentedHandshake,
    recordEpoch: number,
    peer: Address | undefined,
    meta: DatagramRxMeta | undefined,
  ): boolean {
    if (this.connected || this.engine13) return false;
    if (recordEpoch !== 1 || this.dtls.remoteChangeCipherSpecEpoch !== 0) {
      return false;
    }
    const waitingFlight = this.sessionType === SessionType.SERVER ? 4 : 5;
    if (this.dtls.flight < waitingFlight) return false;
    if (
      handshake.length > DtlsSocket.MaxHeldFinishedLength ||
      handshake.fragment_offset + handshake.fragment_length > handshake.length
    ) {
      return false;
    }
    const now = Date.now();
    if (
      this.legacy12EarlyFinished &&
      now - this.legacy12EarlyFinished.heldAt >= EARLY_APP_DATA_RETENTION_MS
    ) {
      log(
        this.dtls.sessionId,
        "DTLS 1.2: drop held Finished after the retention",
      );
      this.legacy12EarlyFinished = undefined;
      this.clearLegacy12EarlyFinishedTimer();
    }
    const current = this.legacy12EarlyFinished;
    const sameMessage =
      current &&
      current.dtls === this.dtls &&
      current.recordEpoch === recordEpoch &&
      current.ownership === this.legacy12HandshakeOwnership &&
      current.meta?.rxGeneration === meta?.rxGeneration &&
      current.fragments[0].message_seq === handshake.message_seq &&
      current.fragments[0].length === handshake.length;
    if (current && sameMessage) {
      const duplicate = current.fragments.some(
        (f) =>
          f.fragment_offset === handshake.fragment_offset &&
          f.fragment_length === handshake.fragment_length &&
          f.fragment.equals(handshake.fragment),
      );
      if (duplicate) return true;
      if (current.fragments.length >= DtlsSocket.MaxHeldFinishedFragments) {
        return false;
      }
      current.fragments.push(handshake);
    } else {
      this.armLegacy12EarlyFinishedTimer();
      this.legacy12EarlyFinished = {
        fragments: [handshake],
        heldAt: now,
        recordEpoch,
        peer,
        meta,
        ownership: this.legacy12HandshakeOwnership,
        dtls: this.dtls,
      };
    }
    log(this.dtls.sessionId, "DTLS 1.2: hold Finished until its CCS");
    return true;
  }

  /**
   * Accept the peer's ChangeCipherSpec and release a Finished held before it.
   * @see tests/e2e/self12_socket_change_cipher_spec.test.ts "only a well-formed epoch-0 ChangeCipherSpec received after this side's flight starts the peer's epoch 1"
   * @see tests/e2e/self12_peer_auth_generation.test.ts "a Finished held before its ChangeCipherSpec in an old generation is not processed after a generation switch"
   */
  private handleLegacy12ChangeCipherSpec(
    fragment: Buffer,
    epoch: number,
    meta: DatagramRxMeta | undefined,
  ) {
    if (this.connected || this.engine13) return;
    if (fragment.length !== 1 || fragment[0] !== 1) {
      log(this.dtls.sessionId, "DTLS 1.2: drop malformed ChangeCipherSpec");
      return;
    }
    const waitingFlight = this.sessionType === SessionType.SERVER ? 4 : 5;
    if (this.dtls.flight < waitingFlight) {
      log(
        this.dtls.sessionId,
        "DTLS 1.2: drop ChangeCipherSpec before this side's flight",
        this.dtls.flight,
      );
      return;
    }
    // Test: tests/e2e/self12_peer_auth_boundaries.test.ts "records of an unsupported epoch (2) and a ChangeCipherSpec of epoch 1 are dropped without ending the connection"
    if (epoch !== 0) {
      log(
        this.dtls.sessionId,
        "DTLS 1.2: drop ChangeCipherSpec of unexpected epoch",
        epoch,
      );
      return;
    }
    this.dtls.remoteChangeCipherSpecEpoch = 1;

    const held = this.legacy12EarlyFinished;
    this.legacy12EarlyFinished = undefined;
    this.clearLegacy12EarlyFinishedTimer();
    if (!held) return;
    if (
      Date.now() - held.heldAt >= EARLY_APP_DATA_RETENTION_MS ||
      held.dtls !== this.dtls ||
      held.recordEpoch !== this.dtls.remoteChangeCipherSpecEpoch ||
      held.meta?.rxGeneration !== meta?.rxGeneration ||
      !this.ownsLegacy12Handshake(
        held.ownership,
        held.meta?.rxGeneration,
        held.peer,
      )
    ) {
      log(this.dtls.sessionId, "DTLS 1.2: drop stale held Finished");
      return;
    }
    log(this.dtls.sessionId, "DTLS 1.2: process held Finished after its CCS");
    // Test: tests/e2e/self12_peer_auth_finished.test.ts "a Finished split into fragments that all overtake the CCS is reassembled after the CCS, without a retransmission"
    for (const fragment of held.fragments) {
      if (this.associationTornDown || this.ended) return;
      this.processLegacy12Handshake(
        fragment,
        held.recordEpoch,
        held.peer,
        held.meta,
      );
    }
  }

  /**
   * @see tests/e2e/self12_peer_auth_finished.test.ts "a plaintext (epoch 0) Finished does not complete the server handshake"
   * @see tests/e2e/self12_peer_auth_finished.test.ts "stripping ChangeCipherSpec in both directions keeps both sides unconnected"
   */
  private isAcceptableLegacy12Finished(epoch: number) {
    return epoch > 0 && epoch === this.dtls.remoteChangeCipherSpecEpoch;
  }

  /** @see tests/e2e/self12_peer_auth_finished.test.ts "the hold before the server Finished is bounded by maxEarlyAppDataRecords / maxEarlyAppDataBytes" */
  private holdLegacy12EarlyAppData(
    data: Buffer,
    epoch: number,
    rxGeneration: number | undefined,
  ) {
    const now = Date.now();
    this.expireLegacy12EarlyAppData(now);
    const maxRecords = this.maxLegacy12EarlyRecords;
    const maxBytes = this.maxLegacy12EarlyBytes;
    if (
      epoch !== 1 ||
      this.legacy12EarlyAppData.length + 1 > maxRecords ||
      this.legacy12EarlyAppDataBytes + data.length > maxBytes
    ) {
      log(
        this.dtls.sessionId,
        "DTLS 1.2: drop application_data before the handshake completed",
        epoch,
      );
      this.countLegacy12EarlyDrop(data.length);
      return;
    }
    this.legacy12EarlyAppData.push({ data, rxGeneration, receivedAt: now });
    this.legacy12EarlyAppDataBytes += data.length;
    this.armLegacy12EarlyAppDataTimer(now);
  }

  /** @see tests/e2e/self12_peer_auth_finished.test.ts "data held longer than the 2 s retention is dropped, also with unlimited caps" */
  private expireLegacy12EarlyAppData(now: number) {
    while (
      this.legacy12EarlyAppData.length > 0 &&
      now - this.legacy12EarlyAppData[0].receivedAt >=
        EARLY_APP_DATA_RETENTION_MS
    ) {
      const expired = this.legacy12EarlyAppData.shift()!;
      this.legacy12EarlyAppDataBytes -= expired.data.length;
      this.countLegacy12EarlyDrop(expired.data.length);
      log(
        this.dtls.sessionId,
        "DTLS 1.2: drop held application_data after the retention",
      );
    }
  }

  private armLegacy12EarlyAppDataTimer(now: number) {
    if (this.legacy12EarlyAppDataTimer || !this.legacy12EarlyAppData.length) {
      return;
    }
    const delay = Math.max(
      0,
      this.legacy12EarlyAppData[0].receivedAt +
        EARLY_APP_DATA_RETENTION_MS -
        now,
    );
    const timer = globalThis.setTimeout(() => {
      this.legacy12EarlyAppDataTimer = undefined;
      const at = Date.now();
      this.expireLegacy12EarlyAppData(at);
      this.armLegacy12EarlyAppDataTimer(at);
    }, delay);
    timer.unref?.();
    this.legacy12EarlyAppDataTimer = timer;
  }

  /** @internal Drop held DTLS 1.2 application data and a held Finished. */
  protected clearLegacy12EarlyAppData() {
    for (const { data } of this.legacy12EarlyAppData) {
      this.countLegacy12EarlyDrop(data.length);
    }
    this.takeLegacy12EarlyAppData();
  }

  /** @see tests/e2e/self12_peer_auth_boundaries.test.ts "a Finished held before its CCS is released by its timer 2 s later without further input" */
  private armLegacy12EarlyFinishedTimer() {
    this.clearLegacy12EarlyFinishedTimer();
    const timer = globalThis.setTimeout(() => {
      this.legacy12EarlyFinishedTimer = undefined;
      if (this.legacy12EarlyFinished) {
        log(
          this.dtls.sessionId,
          "DTLS 1.2: drop held Finished after the retention",
        );
        this.legacy12EarlyFinished = undefined;
      }
    }, EARLY_APP_DATA_RETENTION_MS);
    timer.unref?.();
    this.legacy12EarlyFinishedTimer = timer;
  }

  private clearLegacy12EarlyFinishedTimer() {
    if (this.legacy12EarlyFinishedTimer) {
      globalThis.clearTimeout(this.legacy12EarlyFinishedTimer);
      this.legacy12EarlyFinishedTimer = undefined;
    }
  }

  private dropLegacy12EarlyAppDataRecords() {
    for (const { data } of this.legacy12EarlyAppData) {
      this.countLegacy12EarlyDrop(data.length);
    }
    this.legacy12EarlyAppData = [];
    this.legacy12EarlyAppDataBytes = 0;
    if (this.legacy12EarlyAppDataTimer) {
      globalThis.clearTimeout(this.legacy12EarlyAppDataTimer);
      this.legacy12EarlyAppDataTimer = undefined;
    }
  }

  private takeLegacy12EarlyAppData() {
    const held = this.legacy12EarlyAppData;
    this.legacy12EarlyFinished = undefined;
    this.clearLegacy12EarlyFinishedTimer();
    this.legacy12EarlyAppData = [];
    this.legacy12EarlyAppDataBytes = 0;
    if (this.legacy12EarlyAppDataTimer) {
      globalThis.clearTimeout(this.legacy12EarlyAppDataTimer);
      this.legacy12EarlyAppDataTimer = undefined;
    }
    return held;
  }

  /**
   * @internal Deliver the held DTLS 1.2 application data after onConnect.
   * @see tests/e2e/self12_peer_auth_generation.test.ts "a generation switch inside onData stops the delivery of the remaining held data"
   */
  protected flushLegacy12EarlyAppData() {
    this.expireLegacy12EarlyAppData(Date.now());
    const held = this.takeLegacy12EarlyAppData();
    for (const [index, { data, rxGeneration }] of held.entries()) {
      if (!this.connected || this.ended || this.associationTornDown) {
        for (const rest of held.slice(index)) {
          this.countLegacy12EarlyDrop(rest.data.length);
        }
        return;
      }
      if (!this.isCurrentRxGeneration(rxGeneration)) {
        log(
          this.dtls.sessionId,
          "DTLS 1.2: drop held application_data of a stale RX generation",
        );
        this.countLegacy12EarlyDrop(data.length);
        continue;
      }
      this.notify(this.onData, data);
    }
  }

  /**
   * @internal End the handshake with the fatal alert of a failed DTLS 1.2 peer check.
   * @see tests/e2e/self12_peer_auth_boundaries.test.ts "a ServerHello lost in every transmission → client handshake_failure alert, one local DtlsAlertError"
   */
  protected failLegacy12HandshakeVerification(error: unknown) {
    err(this.dtls.sessionId, "DTLS 1.2 peer authentication failed", error);
    const alert =
      error instanceof HandshakeVerificationError
        ? error.alert
        : AlertDesc.HandshakeFailure;
    this.clearLegacy12EarlyAppData();
    this.abortWithFatalAlert(alert, error);
    this.cancelLegacy12FlightTimers();
  }

  /**
   * @internal Called once, before onError, when this side sends a fatal alert;
   * must not close the transport (the alert is still being sent).
   * @see tests/e2e/self12_peer_auth_boundaries.test.ts "dual-stack client whose ServerHello never arrives: one local handshake_failure, candidates released, alert delivered"
   */
  protected endAssociationOnLocalFatalAlert(): void {
    this.abortAssociationWaits();
  }

  /**
   * Abort the handshake (or the connection) because this side detected a
   * fatal error: see {@link endWithFatalAlert}.
   */
  protected abortWithFatalAlert(description: AlertDesc, reason?: unknown) {
    void this.endWithFatalAlert(description, reason);
  }

  /**
   * The single ending path for a fatal alert sent by this side (the public
   * {@link sendAlert} and an internal abort): send the alert, stop the
   * flights, report a local {@link DtlsAlertError} on onError (once), and
   * close the transport once the alert has been sent or timed out. Does
   * nothing more once the connection already ended.
   */
  private endWithFatalAlert(
    description: AlertDesc,
    reason?: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<void> {
    if (this.ended || this.alertSent || this.transport.closed) {
      return this.alertSending ?? Promise.resolve();
    }
    const sending = this.transmitAlert(AlertLevel.fatal, description, options);
    this.ended = true;
    this.localFatalAlertSent = true;
    this.clearLegacy12EarlyAppData();
    this.endAssociationOnLocalFatalAlert();
    this.transport.stopFlights();
    // The transport closes once the alert was sent, whatever a listener does.
    const done = sending.then(() => this.closeTransport());
    this.alertSending = done;
    this.notify(
      this.onError,
      new DtlsAlertError(
        { level: AlertLevel.fatal, description },
        "local",
        reason,
      ),
    );
    return done;
  }

  private acceptedRemoteCertificate?: Buffer;

  /**
   * Call `options.verifyRemoteCertificate` with the received peer
   * certificate. When it returns false or throws, the handshake is aborted
   * with a fatal bad_certificate alert and false is returned.
   * @see tests/e2e/self12_peer_auth_compat.test.ts "each role asks its verifier once although every flight arrives twice"
   */
  protected verifyRemoteCertificate() {
    const verify = this.options.verifyRemoteCertificate;
    if (!verify) return true;
    const certificate = this.cipher.remoteCertificate;
    if (certificate && certificate === this.acceptedRemoteCertificate) {
      return true;
    }
    // Test: tests/e2e/self12_socket_verify_remote_certificate.test.ts "a server with a verifier but without certificateRequest fails with bad_certificate and a reason, without calling the verifier"
    let reason: unknown = certificate
      ? undefined
      : new Error(
          "verifyRemoteCertificate: no peer certificate was received (a server needs certificateRequest: true)",
        );
    try {
      if (certificate && verify(Buffer.from(certificate))) {
        this.acceptedRemoteCertificate = certificate;
        return true;
      }
    } catch (error) {
      reason = error;
    }
    err(this.dtls.sessionId, "remote certificate rejected", reason);
    this.abortWithFatalAlert(AlertDesc.BadCertificate, reason);
    return false;
  }

  /**
   * Close the transport (once; concurrent callers share the same close) and
   * resolve when it has closed. A failure (a rejection or a synchronous
   * throw of the transport's close()) is only logged: it never interrupts
   * the caller, e.g. the onError notification of a received fatal alert.
   */
  private closeTransport() {
    // Spec: tests/server.test.ts › "frees partial handshake fragments when
    // the connection ends by sending a fatal alert / close()"
    this.reassembler.clear();
    return this.transport.close().catch((error: unknown) => {
      err(this.dtls.sessionId, "failed to close transport", error);
    });
  }

  protected setupExtensions() {
    log(this.dtls.sessionId, "support srtpProfiles", this.options.srtpProfiles);
    if (this.options.srtpProfiles && this.options.srtpProfiles.length > 0) {
      // Empty MKI payload (length byte is written by UseSRTP.serialize).
      const useSrtp = UseSRTP.create(
        this.options.srtpProfiles,
        Buffer.alloc(0),
      );
      this.extensions.push(useSrtp.extension);
    }

    {
      const curve = EllipticCurves.createEmpty();
      curve.data = NamedCurveAlgorithmList;
      this.extensions.push(curve.extension);
    }

    {
      const signature = Signature.createEmpty();
      // libwebrtc/OpenSSL require 4=1 , 4=3 signatureHash
      signature.data = signatures;
      this.extensions.push(signature.extension);
    }
    if (this.options.extendedMasterSecret) {
      this.extensions.push({
        type: ExtendedMasterSecret.type,
        data: Buffer.alloc(0),
      });
    }

    {
      const renegotiationIndication = RenegotiationIndication.createEmpty();
      this.extensions.push(renegotiationIndication.extension);
    }
  }

  /**
   * Aborts association-owned async waits ({@link waitForReady} sleeps).
   * Invoked on every terminal transition so pending timers/promises cancel
   * immediately (not only "wake later and check torn-down").
   */
  protected abortAssociationWaits(): void {
    if (!this.associationAbort.signal.aborted) {
      this.associationAbort.abort("closed");
    }
  }

  protected waitForReady = (condition: () => boolean) =>
    new Promise<void>(async (r, f) => {
      for (let i = 0; i < 10; i++) {
        if (this.associationTornDown || this.associationAbort.signal.aborted) {
          f(new Error("association closed during waitForReady"));
          return;
        }
        if (condition()) {
          r();
          return;
        }
        try {
          // AbortSignal: close/fatal cancels this sleep immediately.
          await setTimeout(100 * i, undefined, {
            signal: this.associationAbort.signal,
          });
        } catch {
          f(new Error("association closed during waitForReady"));
          return;
        }
      }
      // The last sleep may have delivered the missing message.
      if (this.associationTornDown || this.associationAbort.signal.aborted) {
        f(new Error("association closed during waitForReady"));
        return;
      }
      if (condition()) {
        r();
        return;
      }
      f(new Error("waitForReady timeout"));
    });

  /**
   * Returns the handshake messages that `messages` (received in a record of
   * `epoch`) complete. Spec: `tests/server.test.ts` › "handleFragmentHandshake
   * returns a message only once every byte was received"
   */
  handleFragmentHandshake(messages: FragmentedHandshake[], epoch = 0) {
    const handshakes: FragmentedHandshake[] = [];
    for (const message of messages) {
      const handshake = this.reassembler.add(message, epoch);
      if (handshake) handshakes.push(handshake);
    }
    return handshakes;
  }

  /**
   * True after association hard/graceful/fatal teardown so Public APIs stay
   * disabled for pure 1.2, pure 1.3, and dual paths alike (even if transport
   * close is still racing or engine13 has already been cleared).
   * Dual client also flips dualPhase=closed; this flag is the base guard.
   */
  protected associationTornDown = false;

  /**
   * Cancels pending {@link waitForReady} association sleeps on terminal teardown.
   * Replaced only if a future multi-HS redesign needs a fresh controller mid-life.
   */
  protected associationAbort = new AbortController();

  /**
   * Guard for send / exporter / remoteCertificate.
   * Dual client overrides to reject `closed` and `probing` (no 1.2 fallthrough).
   */
  protected assertReadyForApplicationApi(op: string): void {
    if (this.associationTornDown) {
      throw new Error(`DTLS association is closed; cannot ${op}`);
    }
    // Engine may enter closing (onClosing) before associationTornDown if a
    // direct engine path races; still reject Public API.
    if (this.engine13?.isClosed()) {
      throw new Error(`DTLS association is closed; cannot ${op}`);
    }
  }

  /**
   * Normalize and store association TX peer pin on TransportContext.
   *
   * Why association-owned: UdpTransport.rinfo is overwritten by every inbound
   * datagram (including spoof). Flight retransmit and application send must not
   * follow last-rinfo alone (ticket peer-pinning / TX ownership).
   *
   * @param mode `set-if-empty` keeps the first authenticated pin (server Flight4 /
   *   connect). `replace` is for dual association re-pin / client connect.
   */
  protected pinSendPeer(
    addr?: Address,
    mode: "set-if-empty" | "replace" = "set-if-empty",
  ): void {
    if (!addr || addr[0] == null || addr[1] == null) return;
    // "unpinned": TX follows the transport's last remote address.
    if (this.peerIdentityMode === "unpinned") return;
    if (mode === "set-if-empty" && this.transport.pinnedPeer) return;
    this.transport.pinnedPeer = normalizePeerTuple([addr[0], addr[1]]);
  }

  /**
   * Pin from last transport rinfo when present.
   * Default mode is `set-if-empty` (keeps an existing authenticated pin).
   * Pass `replace` when the association deliberately re-pins (e.g. client connect).
   */
  protected pinSendPeerFromTransportRinfo(
    mode: "set-if-empty" | "replace" = "set-if-empty",
  ): void {
    const r = (
      this.options.transport as {
        rinfo?: { address?: string; port?: number };
      }
    ).rinfo;
    if (r?.address != null && r?.port != null) {
      this.pinSendPeer([r.address, r.port], mode);
    }
  }

  /** Clear TX pin on association terminal teardown. */
  protected clearSendPeerPin(): void {
    this.transport.pinnedPeer = undefined;
  }

  /**send application data */
  send = (buf: Buffer, addr?: Address): Promise<void> => {
    try {
      // Once the connection ended (an alert sent or received, close_notify,
      // close()), application data is dropped without rejecting.
      if (this.alertSent || this.ended || this.associationTornDown) {
        log(
          this.dtls.sessionId,
          "drop application data after the connection ended",
        );
        return Promise.resolve();
      }
      this.assertReadyForApplicationApi("send");
      if (this.engine13) {
        return this.engine13.send(buf);
      }
      // Pure 1.2 only after version commit / handshake; require pin so we never
      // fall back to spoofed last-rinfo when the caller omits addr.
      if (!addr && !this.transport.pinnedPeer) {
        this.pinSendPeerFromTransportRinfo("set-if-empty");
      }
      // Prefer explicit addr, else TransportContext.pinnedPeer (association pin).
      // Never rely solely on last UDP rinfo (spoof hijack).
      const record = this.cipher.encryptRecord(
        ContentType.applicationData,
        (this.dtls.version.major << 8) | this.dtls.version.minor,
        this.dtls.epoch,
        this.dtls.nextRecordSequenceNumber(),
        buf,
      );
      const sending = this.transport.sendApplication(record, addr);
      return sending ?? Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  };

  /**
   * Cancel pending DTLS 1.2 flight retransmit sleeps only (leave flight number).
   * Use on successful handshake complete so Flight4/Flight5 sleep does not
   * linger until the next RTO after onConnect.
   */
  protected cancelLegacy12FlightTimers(): void {
    this.dtls.cancelFlightTimers();
  }

  /**
   * Abort legacy DTLS 1.2 flight: optional fatalError, flight=99, cancel timers.
   * Use on close / fatal alert / version commit away from 1.2 — not on
   * successful handshake complete (that only needs cancelLegacy12FlightTimers).
   */
  protected abortLegacy12Flight(error?: Error): void {
    if (error) this.dtls.fatalError = error;
    this.dtls.flight = 99;
    this.dtls.cancelFlightTimers();
  }

  /**
   * Association-wide fatal teardown for DTLS 1.2 (TLS: immediate connection end).
   * Stops flight timers, clears connected, closes transport, disables Public API.
   * Dual client overrides to also set dualPhase=closed and close carrier/candidates.
   *
   * @returns true when the association was torn down now (false when it was
   *   already terminal), so the caller fires onError once.
   */
  protected failLegacy12Association(error: Error): boolean {
    if (this.associationTornDown) return false;
    this.releaseLegacy12PeerRestart();
    this.clearLegacy12EarlyAppData();
    this.abortLegacy12Flight(error);
    this.connected = false;
    this.associationTornDown = true;
    this.ended = true;
    this.abortAssociationWaits();
    this.clearSendPeerPin();
    void this.transport.close().catch(() => {});
    return true;
  }

  /**
   * Tear down the 1.2 association then fire onError once (no onClose: it is
   * reserved for close_notify and a local close()).
   * Used for fatal alerts, handshake failures, probing DOWNGRD / classify error,
   * and ProtocolVersionError paths. Idempotent: concurrent terminal paths must
   * not double-fire public events.
   */
  protected reportLegacy12Fatal(error: Error): void {
    // failLegacy12Association returns false when already terminal.
    if (!this.failLegacy12Association(error)) return;
    this.notify(this.onError, error);
  }

  /**
   * Local close for pure DTLS 1.2 (server and non-overridden paths).
   * Terminal transition + optional single public onClose (client dual uses
   * closeAssociationHard instead).
   */
  protected closeLegacy12Association(
    firePublicOnClose = true,
    closeTransport = true,
  ): void {
    if (this.associationTornDown) return;
    this.releaseLegacy12PeerRestart();
    this.abortLegacy12Flight();
    this.clearLegacy12EarlyAppData();
    this.connected = false;
    this.associationTornDown = true;
    this.ended = true;
    this.reassembler.clear();
    this.abortAssociationWaits();
    this.clearSendPeerPin();
    if (firePublicOnClose) {
      this.notify(this.onClose);
    }
    if (closeTransport) {
      void this.transport.close().catch(() => {});
    }
  }

  /**
   * Close this association. The Public API becomes terminal synchronously
   * (send() right after close() drops the data), before any await. DTLS 1.2
   * optionally sends close_notify first; an alert already handed to the
   * transport is flushed before the transport closes. A live DTLS 1.3 engine
   * sends its close_notify and closes the transport itself
   * (teardownAssociation), so it is not closed here.
   */
  async close(options: { notify?: boolean; timeoutMs?: number } = {}) {
    const sending =
      options.notify && !this.engine13
        ? this.sendAlert(AlertLevel.warning, AlertDesc.CloseNotify, {
            ...(options.timeoutMs !== undefined && {
              timeoutMs: options.timeoutMs,
            }),
          })
        : undefined;
    this.markEndedByLocalClose();
    if (this.engine13) {
      // onClosing from the engine is idempotent with prepareAssociationClosed.
      this.prepareAssociationClosedFromEngine();
      this.engine13.close();
      await this.alertFlushed();
      return;
    }
    // DTLS 1.2 server (and any non-overridden close): terminal + onClose once.
    this.closeLegacy12Association(true, false);
    await sending;
    // Closing the transport now would drop an alert handed to it but not
    // yet written (a UDP datagram goes out on a later tick).
    await this.alertFlushed();
    // Waits for a close already in progress (e.g. after a fatal alert).
    await this.closeTransport();
  }

  extractSessionKeys(keyLength: number, saltLength: number) {
    this.assertReadyForApplicationApi("extractSessionKeys");
    if (this.engine13) {
      return this.engine13.extractSessionKeys(keyLength, saltLength);
    }
    const keyingMaterial = this.exportKeyingMaterial(
      "EXTRACTOR-dtls_srtp",
      keyLength * 2 + saltLength * 2,
    );

    const { clientKey, serverKey, clientSalt, serverSalt } = decode(
      keyingMaterial,
      {
        clientKey: types.buffer(keyLength),
        serverKey: types.buffer(keyLength),
        clientSalt: types.buffer(saltLength),
        serverSalt: types.buffer(saltLength),
      },
    );

    if (this.sessionType === SessionType.CLIENT) {
      return {
        localKey: clientKey,
        localSalt: clientSalt,
        remoteKey: serverKey,
        remoteSalt: serverSalt,
      };
    } else {
      return {
        localKey: serverKey,
        localSalt: serverSalt,
        remoteKey: clientKey,
        remoteSalt: clientSalt,
      };
    }
  }

  exportKeyingMaterial(label: string, length: number) {
    this.assertReadyForApplicationApi("exportKeyingMaterial");
    if (this.engine13) {
      return this.engine13.exportKeyingMaterial(label, length);
    }
    return exportKeyingMaterial(
      label,
      length,
      this.cipher.masterSecret,
      this.cipher.localRandom.serialize(),
      this.cipher.remoteRandom.serialize(),
      this.sessionType === SessionType.CLIENT,
    );
  }

  get remoteCertificate() {
    this.assertReadyForApplicationApi("remoteCertificate");
    if (this.engine13) {
      return this.engine13.remoteCertificate;
    }
    return this.cipher.remoteCertificate;
  }

  /** Request KeyUpdate on DTLS 1.3 connections. */
  async keyUpdate(requestUpdate = false): Promise<void> {
    this.assertReadyForApplicationApi("keyUpdate");
    if (!this.engine13) {
      throw new Error("KeyUpdate is only available for DTLS 1.3");
    }
    await this.engine13.keyUpdate(requestUpdate);
  }

  /**
   * @internal Keep the selected DTLS 1.3 engine's milestones before dropping
   * it. The 1.2 latch must not stand in for them: it reaches all three at once.
   */
  protected retireSelectedEngine13(): void {
    const engine = this.engine13;
    if (!engine) return;
    const reached = engine.readiness;
    if (engine.negotiatedGroup !== undefined) {
      this.retiredEngine13NegotiatedGroup = engine.negotiatedGroup;
    }
    const previous = this.retiredEngine13Readiness;
    this.retiredEngine13Readiness = {
      writeReady: reached.writeReady || !!previous?.writeReady,
      peerHandshakeAuthenticated:
        reached.peerHandshakeAuthenticated ||
        !!previous?.peerHandshakeAuthenticated,
      handshakeComplete:
        reached.handshakeComplete || !!previous?.handshakeComplete,
    };
    this.engine13 = undefined;
  }

  /** Drop bridge subscriptions for a disposed or replaced 1.3 candidate. */
  protected unbridgeEngine13(): void {
    this.engine13Bridge.dispose();
  }

  /**
   * Association-level fatal teardown after a non-soft 1.3 engine error.
   * Clears public engine13 (isDtls13 → false), stops bridge callbacks, and
   * hard-disposes candidate resources. HVR dual soft transition must not call
   * this (filterError swallows DtlsVersionSelected before we reach here).
   *
   * Subclasses (dual client) override to also flip dualPhase → closed and
   * tear down parked candidates / 1.2 flight timers.
   *
   * @returns true when the association was torn down now (the caller fires
   *   onError afterwards, so handlers observe isDtls13 === false first).
   */
  protected failAssociationFromEngine13(_err: Error): boolean {
    // Terminal for pure 1.3 and dual-server 1.3: same Public-API disable as 1.2.
    // Without associationTornDown, send/exporter fall through to an empty 1.2
    // cipher path after engine13 is cleared (role/version asymmetry / P1).
    if (this.associationTornDown && !this.engine13) {
      return false;
    }
    this.connected = false;
    this.associationTornDown = true;
    this.ended = true;
    this.abortAssociationWaits();
    this.clearSendPeerPin();
    // Unbridge first so subsequent engine onClose/onError cannot re-enter or
    // double-fire public callbacks when fail() continues to onClose.
    this.unbridgeEngine13();
    const eng = this.engine13;
    this.retireSelectedEngine13();
    if (eng) {
      // Soft ProtocolVersionError leaves carrier open; hard fail may already
      // have closed it. Always force resource dispose without re-firing events.
      eng.hardDisposeResources();
    }
    // Always close transport (hardDispose does not). Double-close is fine.
    void this.transport.close().catch(() => {});
    // Engine hard-fail would have fired onClose after onError, but unbridge
    // removed that subscription — association owns the single public onClose.
    return true;
  }

  /**
   * Before public onClose for engine teardown: mark association closed so
   * re-entrant client.close() inside onClose handlers is idempotent and
   * Public APIs reject (send/exporter/cert) without 1.2 fallthrough.
   * Dual client also sets dualPhase → closed here.
   */
  protected prepareAssociationClosedFromEngine(): void {
    this.connected = false;
    this.associationTornDown = true;
    this.abortAssociationWaits();
    this.clearSendPeerPin();
  }

  /**
   * After engine onClose (peer close_notify or local engine close) has been
   * delivered publicly: drop the 1.3 handle. Dual client overrides to also
   * hard-close carrier / transport / candidates.
   */
  protected onEngine13PeerOrLocalClose(): void {
    // Idempotent terminal mark (prepareAssociationClosedFromEngine already ran).
    this.associationTornDown = true;
    this.connected = false;
    this.clearSendPeerPin();
    this.unbridgeEngine13();
    this.retireSelectedEngine13();
    void this.transport.close().catch(() => {});
  }

  /**
   * Wire DTLS 1.3 engine events onto this socket.
   * @param engine DTLS 1.3 connection to bridge.
   * @param options Optional bridge options. When `options.filterError` returns
   *   true, swallow the error (e.g. dual-stack version mismatch handled by
   *   transparent fallback without public onError).
   */
  protected bridgeEngine13(
    engine: Dtls13Connection,
    options?: { filterError?: (e: Error) => boolean },
  ) {
    // Replace any prior bridge so only the current candidate is public.
    this.unbridgeEngine13();
    this.engine13 = engine;
    if (this.rxGenerationProvider) {
      engine.expectedRxGeneration = this.rxGenerationProvider;
    }
    engine.onConnect
      .subscribe(() => {
        // Terminal mid-handshake: do not flip connected back to true / re-fire.
        if (this.associationTornDown || this.localFatalAlertSent) return;
        this.connected = true;
        // Bridge negotiated use_srtp into public DtlsSocket.srtp (DTLS 1.2 path parity)
        const profile = engine.srtpProfile;
        if (profile !== undefined) {
          this.srtp.srtpProfile = profile;
        }
        this.notify(this.onConnect);
      })
      .disposer(this.engine13Bridge);
    engine.onData
      .subscribe((data) => {
        if (this.localFatalAlertSent) return;
        this.notify(this.onData, data);
      })
      .disposer(this.engine13Bridge);
    // Graceful close start (local close / peer close_notify): Public API off
    // immediately — before async close_notify completes.
    engine.onClosing
      .subscribe(() => {
        this.prepareAssociationClosedFromEngine();
      })
      .disposer(this.engine13Bridge);
    engine.onError
      .subscribe((e) => {
        // HVR soft dual transition only: do not public-error or fatal-teardown.
        if (options?.filterError?.(e)) return;
        // Test: tests/alert.test.ts "close() after a local fatal alert"
        if (this.localFatalAlertSent) return;
        this.connected = false;
        // Tear down association before public onError so handlers observe
        // isDtls13 === false and dualPhase === closed (client override).
        // A fatal error ends the association with onError only: onClose is
        // reserved for close_notify and a local close() (as for DTLS 1.2).
        this.failAssociationFromEngine13(e);
        this.notify(this.onError, e);
      })
      .disposer(this.engine13Bridge);
    engine.onClose
      .subscribe(() => {
        // Mark closed before public onClose so handlers that call close()
        // re-entrantly do not double-fire onClose. (Often already set via onClosing.)
        this.prepareAssociationClosedFromEngine();
        // Fire public onClose while engine13 is still inspectable. Isolated:
        // a throwing listener must not skip the association close below.
        this.notify(this.onClose);
        // Then association-level close: carrier/transport/candidates.
        this.onEngine13PeerOrLocalClose();
      })
      .disposer(this.engine13Bridge);
    this.notifyEngine13Selected();
  }

  /**
   * Notify association-level readiness waiters that DTLS 1.3 is active.
   *
   * A dual-stack client can resume a parked candidate without rebuilding its
   * event bridge, so that path must share the same selection notification as a
   * freshly created engine.
   */
  protected notifyEngine13Selected(): void {
    this.onEngine13Selected.execute();
  }

  /**
   * Send a fatal DTLSPlaintext alert (used for protocol_version mismatch).
   * @param description Alert description code.
   * @param dest Explicit peer for this reply. Required pre-cookie so a concurrent
   *   spoof cannot redirect via mutable transport.rinfo; post-pin falls back to
   *   TransportContext.pinnedPeer when omitted.
   */
  protected async sendPlaintextAlert(
    description: number,
    dest?: Address,
    /**
     * Pre-cookie: the record number of the record answered, echoed.
     * @see tests/e2e/self12_hvr_rechallenge.test.ts "a pre-cookie protocol_version alert echoes the ClientHello record number and keeps the server's counter"
     */
    echoRecordSequence?: number,
  ): Promise<void> {
    const alert = Buffer.from([2, description]); // fatal
    const pkt = createPlaintext(this.dtls)(
      [{ type: ContentType.alert, fragment: alert }],
      echoRecordSequence ?? this.dtls.nextRecordSequenceNumber(),
    )[0];
    await this.transport.send(pkt.serialize(), dest);
  }
}

export interface Options {
  transport: Transport;
  srtpProfiles?: SrtpProfile[];
  cert?: string;
  key?: string;
  /**
   * Key type of {@link cert} / {@link key}: `{ hash: HashAlgorithm.sha256_4,
   * signature: SignatureAlgorithm.rsa_1 }` or `ecdsa_3`. The certificate is
   * loaded only when all three are set.
   */
  signatureHash?: SignatureHash;
  certificateRequest?: boolean;
  extendedMasterSecret?: boolean;
  /**
   * Protocol versions in **preference order** (first = highest priority).
   * Default: `[DtlsVersion.V1_2]` (backward compatible).
   * DTLS 1.3 requires explicit opt-in.
   *
   * Supported configurations:
   * - `[V1_2]` — DTLS 1.2 only (default)
   * - `[V1_3]` — DTLS 1.3 only
   * - `[V1_3, V1_2]` — prefer DTLS 1.3; fall back to 1.2-only peers
   *
   * `[V1_2, V1_3]` is normalized to `[V1_3, V1_2]`. A 1.2-first dual is not
   * viable under RFC 8446/9147 downgrade protection (DOWNGRD): dual×dual peers
   * cannot complete a deliberate 1.2 selection without aborting.
   *
   * Both roles use the same association version-selection semantics:
   * first local preference that appears in the peer's supported set.
   * ClientHello `supported_versions` is advertised in this order.
   */
  protocolVersions?: readonly DtlsVersion[];
  /**
   * Address validation policy for the server.
   * Default for generic DTLS: `"dtls-cookie"`.
   * WebRTC ICE-authenticated peers use `"ice-authenticated"` (Epic 2/3).
   */
  addressValidation?: "dtls-cookie" | "ice-authenticated" | "none";
  /**
   * Peer-identity policy for association TX/RX lifecycle.
   * Default (when omitted): inferred as `"authenticated-single-peer"` when
   * `transport.peerAuthenticated` or `addressValidation: "ice-authenticated"`;
   * otherwise `"datagram-address"` when `protocolVersions` offers DTLS 1.3,
   * and `"unpinned"` (no address pin, the DTLS 1.2 behavior before it) for a
   * DTLS 1.2-only association. Set `"datagram-address"` to opt a DTLS 1.2
   * association into the address pin.
   *
   * Prefer setting this explicitly for custom carriers / ICE so call sites do
   * not depend on inference.
   */
  peerIdentityMode?: PeerIdentityMode;
  /**
   * How strictly the DTLS 1.2 path validates handshake messages. Default
   * `"lenient"` (the behavior before the strict checks); `"standard"` is
   * RFC-strict. See {@link HandshakeValidation}. The DTLS 1.3 engine always
   * validates strictly.
   */
  handshakeValidation?: HandshakeValidation;
  /**
   * DTLS 1.3 named groups preference order (key_share). DTLS 1.2 ignores it.
   * Default: X25519 then P-256 (`[NamedCurveAlgorithm.x25519_29,
   * NamedCurveAlgorithm.secp256r1_23]`). Use `[NamedCurveAlgorithm.secp256r1_23]`
   * for P-256 only.
   *
   * Hybrid post-quantum key exchange (opt-in, DTLS 1.3 only):
   * - preferred: `[HybridNamedGroup.X25519MLKEM768, NamedCurveAlgorithm.x25519_29,
   *   NamedCurveAlgorithm.secp256r1_23]` — the client sends only an X25519
   *   share; a server that prefers the hybrid group asks for it with a
   *   HelloRetryRequest. `keyShareGroups` changes the shares sent.
   * - required: `[HybridNamedGroup.X25519MLKEM768]` — a peer without hybrid
   *   support fails with handshake_failure (never a silent ECDHE fallback).
   *
   * Only the key exchange is post-quantum; certificates, CertificateVerify and
   * fingerprints stay RSA / ECDSA. A ClientHello with the hybrid share
   * (~1.5 KB) and the hybrid ServerHello (~1.2 KB) span several datagrams.
   * X25519MLKEM768 needs ML-KEM-768 in `node:crypto` (Node.js 24.7+ with
   * OpenSSL 3.5+); on other runtimes, and without DTLS 1.3 in
   * `protocolVersions` (or with a hybrid-only list next to DTLS 1.2), the constructor throws. Check
   * `isX25519MLKEM768Supported()` to build the list. `negotiatedGroup` reports
   * the group in use.
   * @see tests/e2e/self13_hybrid.test.ts "client hybrid required × classic server fails with handshake_failure"
   * @see tests/e2e/self13_hybrid.test.ts "both hybrid preferred: X25519MLKEM768 is negotiated and application data round-trips"
   * @see tests/e2e/self13_hybrid.test.ts "client hybrid preferred × classic server: X25519 share from the first ClientHello, no HRR"
   */
  namedGroups?: readonly Dtls13NamedGroups[];
  /**
   * DTLS 1.3 client: the groups whose key shares the first ClientHello
   * carries, a subsequence of `namedGroups` in its order (RFC 8446 §4.2.8);
   * otherwise the constructor throws. Default: see `namedGroups`. A
   * `DtlsServer` only validates it.
   * @see tests/e2e/self13_hybrid.test.ts "keyShareGroups [X25519MLKEM768, X25519] sends both shares and needs no HelloRetryRequest"
   * @see tests/pbt/keyShareGroups/keyShareGroupsProperty.test.ts
   * @see tests/e2e/self13_hybrid.test.ts "keyShareGroups without DTLS 1.3 in protocolVersions throws in the constructor"
   */
  keyShareGroups?: readonly Dtls13NamedGroups[];
  /**
   * DTLS 1.2 cipher suites in preference order. Default `CipherSuiteList`:
   * AES-128-GCM, then ChaCha20-Poly1305
   * (`0xC02B`, `0xC02F`, `0xCCA9`, `0xCCA8`). Entries must be distinct
   * suites of that list, otherwise the constructor throws.
   *
   * - Client: the ClientHello offers these suites in this order (after
   *   `TLS_AES_128_GCM_SHA256` in a dual-version ClientHello), and a
   *   ServerHello selecting another suite fails with illegal_parameter.
   * - Server: picks the first of these that authenticates with its
   *   certificate's key type and that the client offers; the client's order
   *   is not consulted. No match fails the handshake.
   *
   * DTLS 1.3 ignores it (its only suite is `TLS_AES_128_GCM_SHA256`).
   * @see tests/e2e/self12_cipher_suites.test.ts "cipherSuites %s × %s negotiates %s"
   * @see tests/handshake/server_cipher_suite.test.ts "cipherSuites %j is rejected in the constructor"
   */
  cipherSuites?: readonly CipherSuites[];
  /**
   * Max UDP payload (bytes) of a handshake datagram (default 1200, capped to
   * 65507). DTLS 1.2: an integer of at least 60, else the constructor throws;
   * the ClientHello / HelloVerifyRequest are never fragmented, and only
   * handshake flights follow it (application data and alerts are one record
   * each).
   * @see tests/e2e/self12_peer_auth_boundaries.test.ts "mtu below the unfragmented HelloVerifyRequest (59) is rejected before sending"
   * @see tests/e2e/self12_peer_auth_matrix.test.ts "mtu=70000 is capped to the UDP maximum payload (65507) with a certificate over 16 KiB"
   * @see tests/pbt/recordPacking/recordPackingProperty.test.ts "DTLS 1.2 flight records packed into datagrams (property)"
   */
  mtu?: number;
  /**
   * Max epoch-3 application-data records buffered before `onConnect`
   * (UDP reorder / 0.5-RTT early server data).
   * Default 256 — sized for WebRTC DataChannel (64 KiB `maxMessageSize`
   * plus SCTP control and reorder burst).
   * Pass `EARLY_APP_DATA_UNLIMITED` (`Infinity`) for trusted P2P with no record /
   * byte cap (the 2 s retention still applies). Also caps DTLS 1.2 data held
   * until the peer's Finished verified.
   * @see tests/e2e/self12_peer_auth_finished.test.ts "the hold before the server Finished is bounded by maxEarlyAppDataRecords / maxEarlyAppDataBytes"
   */
  maxEarlyAppDataRecords?: number;
  /**
   * Max bytes of epoch-3 application data buffered before `onConnect`.
   * Default 256 KiB. Raise together with `maxEarlyAppDataRecords`, or pass
   * `EARLY_APP_DATA_UNLIMITED` (`Infinity`) for trusted P2P with no record /
   * byte cap (the 2 s retention still applies). Also caps the DTLS 1.2 hold.
   */
  maxEarlyAppDataBytes?: number;
  /**
   * Verify the peer certificate (DER) during the handshake. Returning false
   * or throwing aborts the handshake with a fatal bad_certificate alert, so
   * the peer learns the failure before it considers the connection
   * established: the client checks the server certificate before sending
   * flight 5, the server checks the client certificate before sending its
   * Finished. onError receives a {@link DtlsAlertError} with
   * `source: "local"`. Called once per handshake; not called for an empty
   * DTLS 1.2 peer Certificate.
   * @see tests/e2e/self12_peer_auth_compat.test.ts "each role asks its verifier once although every flight arrives twice"
   * @see tests/e2e/self12_peer_auth_signature.test.ts "an empty server Certificate fails with handshake_failure, with and without a verifier (verifier: %s)"
   */
  verifyRemoteCertificate?: (certificate: Buffer) => boolean;
  /**
   * DTLS 1.2 server only (a `DtlsClient` only validates it): an external
   * listener answers ClientHellos with its own HelloVerifyRequest (RFC 6347
   * §4.2.1) and hands only the cookie-bearing ClientHello to this server,
   * which asks this function whether to accept the cookie. Setting it selects
   * that mode: the server never sends a HelloVerifyRequest and neither mints
   * nor verifies a cookie of its own. It is address validation only;
   * certificates and fingerprints are verified as without it.
   *
   * - Called synchronously for every ClientHello with a non-empty cookie,
   *   until one it accepted is committed. Only `true` accepts; `false`, a
   *   throw, a Promise (an `async` function; its rejection is caught) or
   *   another truthy value rejects. `cookie` and `context.clientHello` are
   *   copies. A ClientHello handed to this server from inside the function is
   *   dropped.
   * - `true` alone does not commit: an accepted ClientHello that shares no
   *   cipher suite, curve, signature algorithm or SRTP profile with this
   *   server (or a server without a loaded certificate, see
   *   {@link signatureHash}) fails the negotiation. With the
   *   `"datagram-address"` {@link peerIdentityMode} the server then sends
   *   nothing, reports no error and keeps waiting, so a retransmission of
   *   that ClientHello calls this function again (relevant for one that
   *   counts or consumes cookies). With `"unpinned"` and
   *   `"authenticated-single-peer"` the server ends with a
   *   `handshake_failure` alert and `onError`.
   * - Bind the cookie to `context.peerKey` (or `context.remoteAddress`): reject
   *   a cookie the listener issued to another source.
   * - Bind it to the ClientHello parameters: the cookie-bearing ClientHello
   *   repeats the first one except the cookie and possibly `random`, so mint
   *   and verify over the same normalization, e.g.
   *   `normalizeDtls12ClientHelloForCookie`.
   * - Expiry and key rotation are the verifier's: check an issue time it put
   *   in the cookie (allowing for the delay until the listener hands the
   *   ClientHello over), and accept the previous key for a while after a
   *   rotation.
   * - A retransmission of the committed ClientHello (same `peerKey`, cookie and
   *   bytes) is answered with the cached server flight without calling it
   *   again, so a single-use or short-lived cookie does not stop it. Any other
   *   ClientHello after that is dropped without calling it or answering it,
   *   whatever version it offers and also when it does not parse, and one that
   *   differs only in the cookie: the handshake hash covers the cookie, so
   *   the committed handshake fails with a client that moved on to another
   *   one. Answer a repeated first ClientHello with the same cookie where
   *   possible (e.g. a coarse issue time).
   * - Until one is committed, a ClientHello without a cookie, with a rejected
   *   cookie, without a common protocol version or that does not parse is
   *   dropped in every {@link peerIdentityMode}, and so is a plaintext alert:
   *   no HelloVerifyRequest, no alert, no association state, no address pin,
   *   no server flight, and the server is not closed (a forged ClientHello
   *   cannot end the association waiting for the genuine one). Dropping a
   *   server that never connects (a timeout) is up to the application.
   * - Hand the cookie-bearing ClientHello datagram to the server's transport
   *   as `transport.onData(data, [address, port])`. Its record number is
   *   kept: the server's epoch-0 records continue after it.
   * - A peer restart ({@link acceptPeerRestart}) is handled the same way: a
   *   ClientHello without a cookie after connect is dropped (the listener
   *   answers it), one with a cookie is passed to this function. Copies of
   *   an accepted one are not while its restart handshake is pending; after
   *   that handshake failed or timed out they are again.
   *
   * With `protocolVersions: [V1_3]` the constructor throws. A dual-stack
   * server (`[V1_3, V1_2]`) applies it only to a ClientHello that selects
   * DTLS 1.2; one that selects DTLS 1.3 is validated by
   * {@link addressValidation}. The listener must therefore answer only a
   * DTLS 1.2 ClientHello (no DTLS 1.3 in `supported_versions`) with a
   * HelloVerifyRequest, and pass a DTLS 1.3 one to the server as it is. Until
   * a ClientHello was committed, one that selects DTLS 1.3 moves the server to
   * DTLS 1.3 for good, so give it only datagrams of one source.
   * @see tests/e2e/self12_external_cookie_verifier.test.ts "a DtlsClient connects through an external HelloVerifyRequest listener and exchanges application data"
   * @see tests/e2e/self12_external_cookie_verifier.test.ts "a ClientHello the verifier does not accept with true changes nothing (%s)"
   * @see tests/e2e/self12_external_cookie_verifier.test.ts "a CH2 retransmission resends the cached Flight4 without calling a single-use verifier again"
   * @see tests/e2e/self12_external_cookie_verifier.test.ts "an accepted ClientHello whose negotiation fails is not committed ($mode)"
   * @see tests/e2e/readme_examples.test.ts "the external HelloVerifyRequest listener example of the README connects a DtlsClient"
   */
  verifyHelloVerifyCookie?: (
    cookie: Buffer,
    context: Dtls12HelloVerifyCookieContext,
  ) => boolean;
  /**
   * DTLS 1.2 server only: accept a connected peer that starts a new
   * association on the same transport with an epoch-0 ClientHello (a peer
   * restart, RFC 6347 §4.2.8). Default `true`.
   *
   * The ClientHello is answered with a stateless HelloVerifyRequest; only a
   * ClientHello with a valid cookie starts a successor handshake, kept apart
   * from the connected association, which goes on sending and receiving
   * until the successor completed with every check of a first handshake
   * (Finished, CertificateVerify, {@link verifyRemoteCertificate}). Then the
   * association switches to the new keys and {@link DtlsSocket.onPeerRestart}
   * fires. A successor that fails or times out
   * ({@link peerRestartTimeoutMs}) is dropped without touching the connected
   * association (no onError / onClose). `false` ignores such a ClientHello
   * (the behavior of v0.28.0 – v0.29.4). DTLS 1.3 and the client role never
   * accept a peer restart.
   * @see tests/e2e/self12_post_hs_epoch0_handshake.test.ts "acceptPeerRestart: false ignores a peer restart"
   */
  acceptPeerRestart?: boolean;
  /**
   * DTLS 1.2 server only: how long (ms) a peer-restart successor handshake may
   * take before it is dropped (default 30000). See {@link acceptPeerRestart}.
   */
  peerRestartTimeoutMs?: number;
}

/**
 * What {@link Options.verifyHelloVerifyCookie} gets with a cookie.
 */
export interface Dtls12HelloVerifyCookieContext {
  /**
   * Peer the cookie must be bound to: `"ip:port"` of the ClientHello source,
   * or `"authenticated-single-peer"` with that
   * {@link Options.peerIdentityMode} (WebRTC over ICE, where the address
   * may change between the two ClientHellos).
   */
  peerKey: string;
  /**
   * The ClientHello body as received (handshake header excluded, reassembled
   * when fragmented), a copy.
   */
  clientHello: Buffer;
  /** Source of the ClientHello, when the transport reported one. */
  remoteAddress?: readonly [string, number];
}

/**
 * @internal
 * Internal options for unit tests and Epic 2 SPED carrier injection.
 * **Not part of the stable Public API** — never pass to the public constructors.
 * Use {@link createDtlsClientInternal} / {@link createDtlsServerInternal} instead.
 * `handshakeCarrier` is intentionally excluded from {@link Options}.
 */
export type DtlsInternalOptions = Options & {
  handshakeCarrier?: DtlsHandshakeCarrier;
  /** HelloVerifyRequest cookie secret a peer-restart successor shares with its parent server. */
  legacy12CookieSecret?: Buffer;
  /**
   * Test seam: runtime check for X25519MLKEM768 used by the constructor's
   * `namedGroups` validation (default `isX25519MLKEM768Supported`).
   */
  isX25519MLKEM768Supported?: () => boolean;
  /**
   * Experimental: the CertificateVerify schemes offered and accepted
   * (`SignatureScheme13`), DTLS 1.3 only. With `[mldsa44]` an ECDSA / RSA
   * certificate fails the handshake. A server authenticates its client only
   * with `certificateRequest`, as with every certificate.
   * @see tests/pbt/peerAuthHandshake/peerAuthHandshakeProperty.test.ts "connects with the expected authentication, or never with another PSK"
   */
  signatureSchemes?: readonly number[];
  /**
   * Experimental: DTLS 1.3 external PSK (RFC 8446 §4.2.11) instead of
   * certificates. The peer must use the same PSK, or the handshake fails.
   * @see tests/pbt/peerAuthHandshake/peerAuthHandshakeProperty.test.ts "connects with the expected authentication, or never with another PSK"
   */
  externalPsk?: ExternalPsk;
};

/**
 * Constructor check of the experimental peer authentication options. They
 * replace the DTLS 1.3 authentication, so DTLS 1.2 (which ignores them and
 * would authenticate with ECDSA / RSA) must not be selectable.
 * @see tests/pbt/peerAuthOptions/peerAuthOptionsProperty.test.ts "the constructors throw exactly for options with a defect"
 */
function assertPeerAuthenticationOptions(
  options: DtlsInternalOptions,
  protocolVersions: readonly DtlsVersion[],
): void {
  const { signatureSchemes, externalPsk } = options;
  if (!signatureSchemes && !externalPsk) return;
  if (protocolVersions.some((version) => version !== DtlsVersion.V1_3)) {
    throw new Error(
      "signatureSchemes / externalPsk need protocolVersions [DtlsVersion.V1_3]: a DTLS 1.2 peer would authenticate with ECDSA / RSA",
    );
  }
  if (externalPsk) {
    if (signatureSchemes || options.certificateRequest) {
      throw new Error(
        "externalPsk cannot be combined with signatureSchemes / certificateRequest: a PSK handshake has no certificates",
      );
    }
    if (externalPsk.key.length < 32) {
      throw new Error("externalPsk: the key must be at least 32 bytes");
    }
    if (externalPsk.identity.length < 1 || externalPsk.identity.length > 256) {
      throw new Error("externalPsk: the identity must be 1-256 bytes");
    }
    return;
  }
  const supported: readonly number[] = [
    ...DEFAULT_SIGNATURE_SCHEMES,
    SignatureScheme13.mldsa44,
  ];
  if (
    !signatureSchemes!.length ||
    signatureSchemes!.some((scheme) => !supported.includes(scheme))
  ) {
    throw new Error("signatureSchemes: empty or unsupported scheme");
  }
  if (
    signatureSchemes!.includes(SignatureScheme13.mldsa44) &&
    !isMlDsa44Supported()
  ) {
    throw new Error(
      "signatureSchemes: mldsa44 needs ML-DSA in node:crypto (Node.js 24.7+ with OpenSSL 3.5+)",
    );
  }
  if (
    options.key &&
    !schemesForKey(normalizePem(options.key)).some((scheme) =>
      signatureSchemes!.includes(scheme),
    )
  ) {
    throw new Error(
      "signatureSchemes: the local certificate key cannot sign with any of them",
    );
  }
}

/**
 * Constructor check of `Options.namedGroups`: a hybrid group needs DTLS 1.3
 * in `protocolVersions` and ML-KEM in the runtime; with DTLS 1.3 offered every
 * entry must be a DTLS 1.3 group; a hybrid-only list cannot be combined with
 * DTLS 1.2 (no silent ECDHE downgrade). Throws rather than dropping a group.
 * @see tests/e2e/self13_hybrid.test.ts "X25519MLKEM768 on a runtime without ML-KEM throws in the DtlsClient / DtlsServer constructor (%s)"
 */
function assertNamedGroupsOption(
  namedGroups: readonly number[] | undefined,
  protocolVersions: readonly DtlsVersion[],
  hybridSupported?: () => boolean,
): void {
  if (!namedGroups) return;
  if (!protocolVersions.includes(DtlsVersion.V1_3)) {
    if (namedGroups.some(isHybridNamedGroup)) {
      throw new Error(
        "namedGroups: X25519MLKEM768 is DTLS 1.3 only; add DtlsVersion.V1_3 to protocolVersions",
      );
    }
    return;
  }
  // A hybrid-only list is "required": the DTLS 1.2 path (dual-stack server or a
  // client that falls back) negotiates ECDHE and ignores namedGroups, so the
  // required guarantee would depend on the DTLS role. Reject it up front.
  if (
    protocolVersions.includes(DtlsVersion.V1_2) &&
    namedGroups.length > 0 &&
    namedGroups.every(isHybridNamedGroup)
  ) {
    throw new Error(
      "namedGroups: a hybrid-only list (X25519MLKEM768 required) cannot be combined with DtlsVersion.V1_2 in protocolVersions, because a DTLS 1.2 peer would connect with ECDHE; add X25519 / P-256 after the hybrid group for a preference, or use protocolVersions [DtlsVersion.V1_3]",
    );
  }
  assertDtls13NamedGroups(namedGroups, hybridSupported);
}

/** @see tests/e2e/self13_hybrid.test.ts "keyShareGroups without DTLS 1.3 in protocolVersions throws in the constructor" */
function assertKeyShareGroupsOption(
  keyShareGroups: readonly number[] | undefined,
  namedGroups: readonly number[] | undefined,
  protocolVersions: readonly DtlsVersion[],
  hybridSupported?: () => boolean,
): void {
  if (keyShareGroups === undefined) return;
  if (!protocolVersions.includes(DtlsVersion.V1_3)) {
    throw new Error(
      "keyShareGroups: key shares are DTLS 1.3 only; add DtlsVersion.V1_3 to protocolVersions",
    );
  }
  assertDtls13KeyShareGroups(
    keyShareGroups,
    namedGroups?.length ? namedGroups : undefined,
    hybridSupported,
  );
}

/** @see tests/e2e/self12_external_cookie_verifier.test.ts "verifyHelloVerifyCookie is rejected in the constructor when it cannot apply (%s)" */
function assertVerifyHelloVerifyCookieOption(
  verify: unknown,
  protocolVersions: readonly DtlsVersion[],
): void {
  if (verify === undefined) return;
  if (typeof verify !== "function") {
    throw new TypeError("verifyHelloVerifyCookie: must be a function");
  }
  if (!protocolVersions.includes(DtlsVersion.V1_2)) {
    throw new Error(
      "verifyHelloVerifyCookie: HelloVerifyRequest cookies are DTLS 1.2 only; add DtlsVersion.V1_2 to protocolVersions",
    );
  }
}

export { DtlsVersion };
