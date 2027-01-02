import {
  CLIENT_SENT_NO_CERTIFICATE,
  HandshakeVerificationError,
} from "./cipher/signature12";
import { SessionType } from "./cipher/suites/abstract";
import { DTLS12_MAX_RECORD_SEQUENCE, DtlsContext } from "./context/dtls";
import { Dtls13Connection } from "./engine/v1_3/connection";
import { commitClientHelloToAssociation } from "./flight/server/commitClientHello";
import { flight2 } from "./flight/server/flight2";
import { Flight4 } from "./flight/server/flight4";
import { Flight6 } from "./flight/server/flight6";
import { HandshakeType } from "./handshake/const";
import {
  peerKeyFromAddr,
  verifyDtls12HelloVerifyCookie,
} from "./handshake/extensions/cookie";
import { SupportedVersions } from "./handshake/extensions/supportedVersions";
import { ClientHello } from "./handshake/message/client/hello";
import { isStandardHandshakeValidation } from "./handshake/validation";
import type { Address, DatagramRxMeta, Transport } from "./imports/common";
import { debug, EventDisposer } from "./imports/common";
import { AlertDesc, ContentType } from "./record/const";
import { FragmentedHandshake } from "./record/message/fragment";
import type { DtlsPlaintext } from "./record/message/plaintext";
import { serializePlaintextRecord } from "./record/v1_3/record";
import type {
  Dtls12HelloVerifyCookieContext,
  DtlsInternalOptions,
} from "./socket";
import { DtlsSocket, type Options } from "./socket";
import {
  DtlsVersion,
  ProtocolVersionError,
  peerVersionsFromSupportedVersionsWire,
  selectVersion,
  supportsVersion,
} from "./version";

const log = debug("werift-dtls : packages/dtls/src/server.ts : log");
const err = debug("werift-dtls : packages/dtls/src/server.ts : err");

/** Largest peer-restart ClientHello (handshake body) that is reassembled. */
const PEER_RESTART_CLIENT_HELLO_MAX_LENGTH = 8192;
/** How long the fragments of one peer-restart ClientHello may take. */
const PEER_RESTART_REASSEMBLY_TTL_MS = 10_000;
/** How many replaced associations' ClientHello.random a server remembers. */
const RETIRED_CLIENT_RANDOMS_MAX = 4;
/** Default {@link Options.peerRestartTimeoutMs}. */
const DEFAULT_PEER_RESTART_TIMEOUT_MS = 30_000;

/**
 * A DTLS 1.2 handshake the connected peer started on the same transport
 * (RFC 6347 §4.2.8), run by a separate server until it completed.
 */
type PeerRestart = {
  socket: DtlsServer;
  /** ClientHello.random of the handshake: a copy is a retransmission. */
  clientRandom: Buffer;
  /** Carrier generation it started in; another generation drops it. */
  rxGeneration?: number;
  timer: ReturnType<typeof globalThis.setTimeout>;
  subscriptions: EventDisposer;
};

const clientRandomOf = (clientHello: ClientHello) => {
  const random = Buffer.alloc(4 + clientHello.random.random_bytes.length);
  random.writeUInt32BE(clientHello.random.gmt_unix_time >>> 0, 0);
  clientHello.random.random_bytes.copy(random, 4);
  return random;
};

/**
 * Capture ClientHello source from UdpTransport.rinfo (set on last datagram)
 * so dual-engine reinject preserves peer for cookie address validation.
 */
function peerAddrFromTransport(transport: {
  rinfo?: { address?: string; port?: number };
}): [string, number] | { address?: string; port?: number } | undefined {
  const r = transport.rinfo;
  if (r?.address != null && r?.port != null) {
    return [r.address, r.port];
  }
  return r;
}

export class DtlsServer extends DtlsSocket {
  /** Public constructor — accepts stable {@link Options} only. */
  constructor(options: Options) {
    super(options, SessionType.SERVER);
    this.onHandleHandshakes = this.handleHandshakes;

    const versions = this.protocolVersions;
    const only13 = versions.length === 1 && versions[0] === DtlsVersion.V1_3;
    const dual =
      supportsVersion(versions, DtlsVersion.V1_3) &&
      supportsVersion(versions, DtlsVersion.V1_2);
    // Pure DTLS 1.3 server: engine owns the transport from the start.
    // Dual [1.3,1.2] (only dual order after normalize) starts on 1.2 association path and
    // dispatches to 1.3 only after selectVersion chooses V1_3.
    if (only13) {
      this.startEngine13();
    } else if (dual) {
      // Before version selection there is no 1.3 engine to own carrier.inject.
      // Route the embedded ClientHello through the association dispatcher;
      // selecting 1.3 will create the engine and rebind this same carrier.
      const carrier = (this.options as DtlsInternalOptions).handshakeCarrier;
      carrier?.setInjectHandler((bytes, peer, opts) =>
        this.serverAssociationInject(bytes, peer, opts),
      );
    }

    log(this.dtls.sessionId, "start server", {
      versions,
      only13,
      dual,
      prefer13: versions[0] === DtlsVersion.V1_3,
    });
  }

  private startEngine13() {
    if (
      (!this.options.cert || !this.options.key) &&
      !(this.options as DtlsInternalOptions).externalPsk
    ) {
      throw new Error("DTLS 1.3 requires cert and key options");
    }
    this.invalidateLegacy12HandshakeOwnership();
    const engine = new Dtls13Connection(
      {
        transport: this.options.transport,
        cert: this.options.cert,
        key: this.options.key,
        srtpProfiles: this.options.srtpProfiles,
        signatureSchemes: (this.options as DtlsInternalOptions)
          .signatureSchemes,
        externalPsk: (this.options as DtlsInternalOptions).externalPsk,
        certificateRequest: this.options.certificateRequest,
        addressValidation: this.options.addressValidation,
        peerIdentityMode: this.peerIdentityMode,
        groups: this.options.namedGroups
          ? [...this.options.namedGroups]
          : undefined,
        mtu: this.options.mtu,
        maxEarlyAppDataRecords: this.options.maxEarlyAppDataRecords,
        maxEarlyAppDataBytes: this.options.maxEarlyAppDataBytes,
        // handshakeCarrier is DtlsInternalOptions only (not stable Public API)
        carrier: (this.options as DtlsInternalOptions).handshakeCarrier,
        // Engine only speaks 1.3 once selected; preference used at association
        offeredProtocolVersions: [DtlsVersion.V1_3],
      },
      SessionType.SERVER,
    );
    this.bridgeEngine13(engine);
    // Association owns UDP + carrier.inject for pure/dual 1.3 server so
    // engine constructor cannot keep exclusive RX (phase/peer gate parity
    // with dual client association dispatcher).
    this.bindServerEngine13Inbound(engine);
  }

  /**
   * Point transport.onData and carrier.inject at the association dispatcher.
   * Engine still processes 1.3 records via injectDatagram; association drops
   * RX when torn down and never lets engine steal ownership after commit.
   */
  private bindServerEngine13Inbound(engine: Dtls13Connection): void {
    this.transport.socket.onData = this.udpOnMessage;
    const carrier = engine.getHandshakeCarrier();
    if (carrier && !carrier.isClosed()) {
      carrier.setInjectHandler((bytes, peer, opts) =>
        this.serverAssociationInject(bytes, peer, opts),
      );
    }
  }

  /**
   * carrier.inject entry for server 1.3: same terminal/peer path as UDP.
   * Does not mutate transport.rinfo before engine peer gate.
   */
  private serverAssociationInject(
    bytes: Buffer,
    peer?: [string, number] | { address?: string; port?: number } | string,
    opts?: { rxGeneration?: number },
  ): void | Promise<void> {
    if (this.associationTornDown) return;
    if (this.engine13?.getHandshakeCarrier()?.isStaleInboundInject?.()) {
      return;
    }
    let addr: Address | undefined;
    if (peer != null) {
      if (Array.isArray(peer)) {
        addr = [peer[0], peer[1]];
      } else if (typeof peer === "string") {
        const i = peer.lastIndexOf(":");
        if (i > 0) {
          addr = [peer.slice(0, i), Number(peer.slice(i + 1))];
        }
      } else if (peer.address != null && peer.port != null) {
        addr = [peer.address, peer.port];
      }
    }
    return this.udpOnMessage(Buffer.from(bytes), addr, opts);
  }

  /**
   * Association RX: 1.3 engine when active, else DTLS 1.2 record path.
   * Terminal association drops all inbound (UDP and inject).
   */
  protected udpOnMessage = (
    data: Buffer,
    addr?: Address,
    meta?: DatagramRxMeta,
  ) => {
    if (this.associationTornDown) return;
    const eng = this.engine13;
    if (eng && !eng.isClosed()) {
      const peer = addr ? ([addr[0], addr[1]] as [string, number]) : undefined;
      return eng.injectDatagram(data, peer, meta?.rxGeneration);
    }
    this.handleUdpDatagram(data, addr, meta);
  };

  /**
   * Association-layer version selection from ClientHello supported_versions
   * and local protocolVersions preference order.
   */
  private selectVersionFromClientHello(
    clientHello: ClientHello,
  ): DtlsVersion | undefined {
    const ext = clientHello.extensions.find(
      (e) => e.type === SupportedVersions.type,
    );
    let peerSupported: DtlsVersion[];
    if (!ext) {
      // Extension absent only → legacy DTLS 1.2
      peerSupported = peerVersionsFromSupportedVersionsWire(undefined);
    } else {
      try {
        const sv = SupportedVersions.fromData(ext.data, false);
        // Empty / unknown-only → [] → no overlap (protocol_version), not 1.2
        peerSupported = peerVersionsFromSupportedVersionsWire(sv.versions);
      } catch {
        // Malformed supported_versions (odd length, trailing bytes, empty list)
        return this.lenientDtls12Fallback();
      }
    }
    try {
      // A well-formed list without an overlap always fails: the peer cannot
      // negotiate a version it did not list (RFC 8446 §4.2.1).
      return selectVersion(this.protocolVersions, peerSupported);
    } catch {
      return undefined;
    }
  }

  /**
   * `handshakeValidation: "lenient"`: a malformed supported_versions is
   * ignored, as before the strict checks, so DTLS 1.2 is negotiated when this
   * side offers it. `"standard"` answers it with a protocol_version alert.
   */
  private lenientDtls12Fallback(): DtlsVersion | undefined {
    if (isStandardHandshakeValidation(this.options.handshakeValidation)) {
      return undefined;
    }
    return this.protocolVersions.includes(DtlsVersion.V1_2)
      ? DtlsVersion.V1_2
      : undefined;
  }

  private flight6?: Flight6;

  /** @internal */
  protected resetLegacy12RoleHandshake(): void {
    this.flight6 = undefined;
  }

  /**
   * Peer binding of a DTLS 1.2 HelloVerifyRequest cookie. With an
   * authenticated single-peer transport (WebRTC over ICE) the transport path
   * is the peer and its reported address can change between the two
   * ClientHellos (the nominated pair moves), so the cookie is not bound to
   * an address there; otherwise it is bound to the ClientHello source.
   */
  private cookiePeerKey(addr?: Address) {
    return this.peerIdentityMode === "authenticated-single-peer"
      ? "authenticated-single-peer"
      : peerKeyFromAddr(addr);
  }

  /** Cookie peer key of the ClientHello that started the current association. */
  private associationPeerKey?: string;
  /** The pending peer-restart successor handshake (at most one). */
  private peerRestart?: PeerRestart;
  /**
   * `Options.verifyHelloVerifyCookie` is running: a ClientHello it hands to
   * this server synchronously is dropped.
   * Test: tests/e2e/self12_external_cookie_verifier.test.ts "a ClientHello handed over from inside the verifier is dropped and the outer one commits"
   */
  private verifyingExternalCookie = false;
  /**
   * Epoch-0 context for the stateless HelloVerifyRequest answering a peer
   * restart: the connected association's DtlsContext (epoch 1, counters)
   * stays untouched. Its cookie secret is shared with the successor.
   */
  private peerRestartHello?: DtlsContext;
  /**
   * ClientHello.random of the associations a peer restart replaced (newest
   * last, at most {@link RETIRED_CLIENT_RANDOMS_MAX}): a delayed copy of
   * their ClientHello is not a new handshake either.
   */
  private retiredClientRandoms: Buffer[] = [];
  /** The fragmented peer-restart ClientHello being collected (at most one). */
  private peerRestartReassembly?: {
    messageSeq: number;
    data: Buffer;
    received: Buffer;
    expiresAt: number;
  };

  private acceptsPeerRestart(): boolean {
    return (
      this.options.acceptPeerRestart !== false &&
      this.connected &&
      !this.associationTornDown &&
      !this.terminated &&
      !this.isDtls13
    );
  }

  /**
   * @internal Route the records of a connected peer's new handshake (RFC 6347 §4.2.8):
   * an epoch-0 ClientHello is answered with a HelloVerifyRequest or, with a
   * valid cookie, starts / feeds the successor; other epoch-0 records and the
   * records that authenticate under the successor's keys go to the successor.
   * Everything else stays with the connected association.
   * @see tests/e2e/self12_post_hs_epoch0_handshake.test.ts "a ClientHello without a cookie after connect is answered with a HelloVerifyRequest only"
   */
  protected routeLegacy12PeerRestartRecord(
    packet: DtlsPlaintext,
    peer: Address | undefined,
    meta: DatagramRxMeta | undefined,
  ): boolean {
    if (!this.acceptsPeerRestart()) return false;
    const restart = this.currentPeerRestart();
    const { epoch, contentType } = packet.recordLayerHeader;
    if (epoch === 0) {
      if (contentType === ContentType.handshake) {
        const clientHello = this.findClientHello(packet);
        if (clientHello) {
          this.handlePeerRestartClientHello(clientHello, packet, peer, meta);
          return true;
        }
      } else if (
        contentType !== ContentType.changeCipherSpec &&
        contentType !== ContentType.alert
      ) {
        return false;
      }
      if (!restart) return false;
      this.forwardToPeerRestart(restart, packet, peer, meta);
      return true;
    }
    if (!restart || !restart.socket.decryptsLegacy12Record(packet)) {
      return false;
    }
    this.forwardToPeerRestart(restart, packet, peer, meta);
    return true;
  }

  /** @internal Whether a peer-restart successor can consume a record. */
  protected hasLegacy12PeerRestart(): boolean {
    return this.acceptsPeerRestart() && this.currentPeerRestart() !== undefined;
  }

  /** The epoch-0 ClientHello of `packet`, `null` when it has none. */
  private findClientHello(packet: DtlsPlaintext): FragmentedHandshake | null {
    try {
      for (let start = 0; start < packet.fragment.length; ) {
        const handshake = FragmentedHandshake.deSerialize(
          packet.fragment.subarray(start),
        );
        start += 12 + handshake.fragment_length;
        if (handshake.msg_type === HandshakeType.client_hello_1) {
          return handshake;
        }
      }
    } catch {
      // A malformed record is dropped by the connected association.
    }
    return null;
  }

  private handlePeerRestartClientHello(
    handshake: FragmentedHandshake,
    packet: DtlsPlaintext,
    peer: Address | undefined,
    meta: DatagramRxMeta | undefined,
  ) {
    // The restart comes from the association's peer (a pinned address is
    // already enforced before parsing; this also covers "unpinned"). Checked
    // before anything is buffered, so only the peer can occupy the reassembly.
    const peerKey = this.cookiePeerKey(peer);
    if (
      this.associationPeerKey !== undefined &&
      peerKey !== this.associationPeerKey
    ) {
      log(
        this.dtls.sessionId,
        "peer restart: ignore a ClientHello from another peer",
        peerKey,
      );
      return;
    }
    // A peer may fragment its ClientHello (RFC 6347 §4.2.3); reassemble it
    // within a small, expiring bound before the cookie is looked at.
    const whole = this.reassemblePeerRestartClientHello(handshake, packet);
    if (!whole) return;
    handshake = whole.handshake;
    packet = whole.packet;
    let clientHello: ClientHello;
    try {
      clientHello = ClientHello.deSerialize(handshake.fragment);
    } catch (error) {
      log(this.dtls.sessionId, "peer restart: drop a malformed ClientHello");
      return;
    }
    // Only a DTLS 1.2 association restarts (DTLS 1.3 is out of scope).
    if (this.selectVersionFromClientHello(clientHello) !== DtlsVersion.V1_2) {
      log(
        this.dtls.sessionId,
        "peer restart: ignore a non-DTLS 1.2 ClientHello",
      );
      return;
    }
    // A delayed copy of the ClientHello that started the connected
    // association or one it replaced (the first handshake or an adopted
    // restart) is not a new handshake: its cookie may still verify, but it
    // must not start a successor that sends a flight to the peer for nothing.
    const clientRandom = clientRandomOf(clientHello);
    if (
      this.cipher.remoteRandom?.serialize().equals(clientRandom) ||
      this.retiredClientRandoms.some((random) => random.equals(clientRandom))
    ) {
      log(
        this.dtls.sessionId,
        "peer restart: ignore a copy of the connected association's ClientHello",
      );
      return;
    }
    const verifyCookie = this.options.verifyHelloVerifyCookie;
    if (verifyCookie) {
      this.handleExternallyVerifiedPeerRestart(
        verifyCookie,
        handshake,
        clientHello,
        clientRandom,
        peerKey,
        packet,
        peer,
        meta,
      );
      return;
    }
    const recordSequence = packet.recordLayerHeader.sequenceNumber;
    const hello = (this.peerRestartHello ??= new DtlsContext(
      this.options,
      this.sessionType,
    ));
    const chBody = clientHello.serialize();
    if (
      clientHello.cookie.length === 0 ||
      !verifyDtls12HelloVerifyCookie(
        hello.cookieSecret,
        clientHello.cookie,
        peerKey,
        chBody,
      )
    ) {
      // Stateless: nothing of the connected association changes (no record
      // number is used either, the ClientHello's is echoed).
      log(this.dtls.sessionId, "peer restart: send HelloVerifyRequest");
      const shape = ClientHello.deSerialize(chBody);
      shape.cookie = Buffer.alloc(0);
      flight2(this.transport, hello)(
        shape,
        peer,
        handshake.message_seq,
        peerKey,
        recordSequence,
      );
      return;
    }
    let restart = this.currentPeerRestart();
    if (!restart || !restart.clientRandom.equals(clientRandom)) {
      if (restart) this.discardPeerRestart(restart, "replaced");
      restart = this.startPeerRestart(clientRandom, {
        legacy12CookieSecret: hello.cookieSecret,
      });
    }
    this.forwardToPeerRestart(restart, packet, peer, meta);
  }

  /**
   * A peer-restart ClientHello in the external cookie mode
   * (`Options.verifyHelloVerifyCookie`): one without a cookie is dropped (the
   * listener answers it), a copy for the pending successor goes to it, and
   * another one starts a successor only when the verifier accepts its cookie.
   * The successor accepts exactly that ClientHello, so the verifier is asked
   * once per successor.
   * @see tests/e2e/self12_external_cookie_verifier.test.ts "a peer restart through the listener asks the verifier once and switches to the new association"
   */
  private handleExternallyVerifiedPeerRestart(
    verify: NonNullable<Options["verifyHelloVerifyCookie"]>,
    handshake: FragmentedHandshake,
    clientHello: ClientHello,
    clientRandom: Buffer,
    peerKey: string,
    packet: DtlsPlaintext,
    peer: Address | undefined,
    meta: DatagramRxMeta | undefined,
  ) {
    if (clientHello.cookie.length === 0) {
      log(
        this.dtls.sessionId,
        "peer restart: drop a ClientHello without a cookie (external cookie mode)",
      );
      return;
    }
    const pending = this.currentPeerRestart();
    if (pending?.clientRandom.equals(clientRandom)) {
      this.forwardToPeerRestart(pending, packet, peer, meta);
      return;
    }
    if (
      !this.acceptsExternalHelloVerifyCookie(
        verify,
        clientHello.cookie,
        handshake.fragment,
        peerKey,
        peer,
      )
    ) {
      return;
    }
    // The verifier may have closed this server.
    if (!this.acceptsPeerRestart()) return;
    const replaced = this.currentPeerRestart();
    if (replaced) this.discardPeerRestart(replaced, "replaced");
    const cookie = Buffer.from(clientHello.cookie);
    const body = Buffer.from(handshake.fragment);
    const restart = this.startPeerRestart(clientRandom, {
      verifyHelloVerifyCookie: (received, context) =>
        context.peerKey === peerKey &&
        received.equals(cookie) &&
        context.clientHello.equals(body),
    });
    this.forwardToPeerRestart(restart, packet, peer, meta);
  }

  /**
   * Collect the fragments of one peer-restart ClientHello. Bounded: one
   * message at a time, at most {@link PEER_RESTART_CLIENT_HELLO_MAX_LENGTH}
   * bytes, dropped {@link PEER_RESTART_REASSEMBLY_TTL_MS} after its first
   * fragment (checked on arrival, no timer). Returns the whole ClientHello as
   * one record once every byte arrived; reordered and duplicate fragments are
   * tolerated, a fragment contradicting the message in progress is ignored.
   */
  private reassemblePeerRestartClientHello(
    handshake: FragmentedHandshake,
    packet: DtlsPlaintext,
  ): { handshake: FragmentedHandshake; packet: DtlsPlaintext } | undefined {
    const {
      length,
      fragment_offset: offset,
      fragment_length: size,
    } = handshake;
    if (
      length === 0 ||
      length > PEER_RESTART_CLIENT_HELLO_MAX_LENGTH ||
      offset + size > length ||
      handshake.fragment.length !== size
    ) {
      log(
        this.dtls.sessionId,
        "peer restart: drop an invalid ClientHello fragment",
      );
      return undefined;
    }
    if (offset === 0 && size === length) {
      // A whole copy of another ClientHello (e.g. a retransmitted first one)
      // leaves the fragmented one in progress alone.
      if (this.peerRestartReassembly?.messageSeq === handshake.message_seq) {
        this.peerRestartReassembly = undefined;
      }
      return { handshake, packet };
    }
    const now = Date.now();
    let pending = this.peerRestartReassembly;
    if (
      pending &&
      (now > pending.expiresAt ||
        pending.messageSeq !== handshake.message_seq ||
        pending.data.length !== length)
    ) {
      pending = undefined;
    }
    if (!pending) {
      pending = this.peerRestartReassembly = {
        messageSeq: handshake.message_seq,
        data: Buffer.alloc(length),
        received: Buffer.alloc(length),
        expiresAt: now + PEER_RESTART_REASSEMBLY_TTL_MS,
      };
    }
    handshake.fragment.copy(pending.data, offset);
    pending.received.fill(1, offset, offset + size);
    if (pending.received.includes(0)) return undefined;
    this.peerRestartReassembly = undefined;
    const whole = new FragmentedHandshake(
      handshake.msg_type,
      length,
      handshake.message_seq,
      0,
      length,
      pending.data,
    );
    const body = whole.serialize();
    const header = { ...packet.recordLayerHeader, contentLen: body.length };
    return {
      handshake: whole,
      packet: new (packet.constructor as typeof DtlsPlaintext)(header, body),
    };
  }

  /** The pending successor, unless the carrier generation changed since it started. */
  private currentPeerRestart(): PeerRestart | undefined {
    const restart = this.peerRestart;
    if (!restart) return undefined;
    if (this.legacy12RxGenerationProvider?.() !== restart.rxGeneration) {
      this.discardPeerRestart(restart, "carrier generation changed");
      return undefined;
    }
    return restart;
  }

  private startPeerRestart(
    clientRandom: Buffer,
    /**
     * How the successor accepts the cookie: the parent's restart secret, or
     * (external cookie mode) a verifier of the ClientHello already accepted.
     */
    cookie: Pick<
      DtlsInternalOptions,
      "legacy12CookieSecret" | "verifyHelloVerifyCookie"
    >,
  ): PeerRestart {
    const parentTransport = this.transport;
    const parentSocket = parentTransport.socket as Transport & {
      rinfo?: unknown;
      peerAuthenticated?: boolean;
    };
    // Every field reads (and rinfo writes) through to the parent socket, so
    // the successor sees the same carrier state as the connected association.
    // The successor sends through this association's transport and receives
    // only what routeLegacy12PeerRestartRecord forwards; closing it (after a
    // successor failure) never closes the shared transport.
    const transport: Transport & { rinfo?: unknown } = {
      type: parentSocket.type,
      get address() {
        return parentSocket.address;
      },
      closed: false,
      onData: () => {},
      send: (data, addr, options) =>
        parentSocket.send(data, addr ?? parentTransport.pinnedPeer, options),
      close: async () => {
        transport.closed = true;
      },
      get peerAuthenticated() {
        return parentSocket.peerAuthenticated;
      },
      get rinfo() {
        return parentSocket.rinfo;
      },
      set rinfo(rinfo: unknown) {
        parentSocket.rinfo = rinfo;
      },
    };
    const options: DtlsInternalOptions = {
      ...this.options,
      transport,
      peerIdentityMode: this.peerIdentityMode,
      handshakeCarrier: undefined,
      legacy12CookieSecret: cookie.legacy12CookieSecret,
      verifyHelloVerifyCookie: cookie.verifyHelloVerifyCookie,
      acceptPeerRestart: false,
    };
    const socket = new DtlsServer(options as Options);
    socket.setExpectedRxGeneration(this.legacy12RxGenerationProvider);
    const subscriptions = new EventDisposer();
    const restart: PeerRestart = {
      socket,
      clientRandom,
      rxGeneration: this.legacy12RxGenerationProvider?.(),
      subscriptions,
      timer: globalThis.setTimeout(
        () => this.discardPeerRestart(restart, "timeout"),
        this.options.peerRestartTimeoutMs ?? DEFAULT_PEER_RESTART_TIMEOUT_MS,
      ),
    };
    restart.timer.unref?.();
    socket.onConnect
      .subscribe(() => this.completePeerRestart(restart))
      .disposer(subscriptions);
    socket.onError
      .subscribe((error) => this.discardPeerRestart(restart, error.message))
      .disposer(subscriptions);
    socket.onClose
      .subscribe(() => this.discardPeerRestart(restart, "closed"))
      .disposer(subscriptions);
    this.peerRestart = restart;
    log(this.dtls.sessionId, "peer restart: successor handshake started");
    return restart;
  }

  private forwardToPeerRestart(
    restart: PeerRestart,
    packet: DtlsPlaintext,
    peer: Address | undefined,
    meta: DatagramRxMeta | undefined,
  ) {
    restart.socket.udpOnMessage(packet.serialize(), peer, meta);
  }

  /**
   * The successor's handshake completed with every check of a first
   * handshake: switch to its association and drop the old one.
   * @see tests/e2e/self12_post_hs_epoch0_handshake.test.ts "a peer that restarts its DTLS 1.2 association with the same certificate is switched to the new keys"
   */
  private completePeerRestart(restart: PeerRestart) {
    if (this.peerRestart !== restart) return;
    if (!this.acceptsPeerRestart()) {
      this.discardPeerRestart(restart, "association ended");
      return;
    }
    this.peerRestart = undefined;
    globalThis.clearTimeout(restart.timer);
    restart.subscriptions.dispose();
    const successor = restart.socket;
    const replaced = this.cipher.remoteRandom?.serialize();
    if (replaced) {
      this.retiredClientRandoms = [
        ...this.retiredClientRandoms,
        replaced,
      ].slice(-RETIRED_CLIENT_RANDOMS_MAX);
    }
    this.flight6 = successor.flight6;
    this.associationPeerKey = successor.associationPeerKey;
    this.adoptLegacy12Association(successor);
    log(this.dtls.sessionId, "peer restart: switched to the new association");
    this.notify(this.onPeerRestart);
    this.flushLegacy12EarlyAppData();
  }

  /** Drop a successor; the connected association is not touched. */
  private discardPeerRestart(restart: PeerRestart, reason: string) {
    if (this.peerRestart !== restart) return;
    this.peerRestart = undefined;
    globalThis.clearTimeout(restart.timer);
    restart.subscriptions.dispose();
    restart.socket.retireLegacy12Successor(false);
    log(this.dtls.sessionId, "peer restart: successor dropped", reason);
  }

  /** @internal */
  protected releaseLegacy12PeerRestart(): void {
    this.peerRestartReassembly = undefined;
    if (this.peerRestart) {
      this.discardPeerRestart(this.peerRestart, "association ended or reset");
    }
  }

  /**
   * Commit the cookie-validated ClientHello to the association, pin its
   * source and send Flight4. `externallyVerified` is the ClientHello
   * `Options.verifyHelloVerifyCookie` accepted. Returns false when the
   * handshake handler must stop.
   */
  private async commitCookieClientHello(
    handshake: FragmentedHandshake,
    clientHello: ClientHello,
    peerKey: string,
    replyTo: Address | undefined,
    recordSequence: number | undefined,
    isActive: () => boolean,
    externallyVerified?: DtlsContext["externallyVerifiedClientHello"],
  ): Promise<boolean> {
    try {
      commitClientHelloToAssociation(
        clientHello,
        this.dtls,
        this.cipher,
        this.srtp,
      );
    } catch (e) {
      log(this.dtls.sessionId, "commit ClientHello after cookie failed", e);
      // UDP without pin: keep listening (do not DoS the server).
      // Authenticated-single-peer (ICE): handshake failed with the
      // only peer — association-fatal.
      // Test: tests/e2e/self12_peer_auth_signature.test.ts "a cookie-validated ClientHello without a common parameter fails with handshake_failure on an authenticated path"
      if (this.hasAssociationPeerAuth()) {
        this.failLegacy12HandshakeVerification(
          new HandshakeVerificationError(
            AlertDesc.HandshakeFailure,
            `ClientHello negotiation failed: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
      }
      return false;
    }
    this.dtls.clientHelloCommitted = true;
    this.dtls.cookie = Buffer.from(clientHello.cookie);
    this.dtls.externallyVerifiedClientHello = externallyVerified;
    this.associationPeerKey = peerKey;
    // Continue above the echoed ClientHello number (as OpenSSL), if
    // it leaves 48-bit room.
    // Test: tests/e2e/self12_hvr_rechallenge.test.ts "a pre-cookie ClientHello with the largest record number does not move the server's counters"
    if (
      recordSequence !== undefined &&
      recordSequence < DTLS12_MAX_RECORD_SEQUENCE - 2 ** 32
    ) {
      this.dtls.continueRecordSequenceFrom(0, recordSequence + 1);
    }
    // Pin even when cookie validation is explicitly disabled: the
    // selected ClientHello source owns this trusted no-cookie path.
    this.pinSendPeer(replyTo, "set-if-empty");
    log(this.dtls.sessionId, "send flight4");
    await new Flight4(this.transport, this.dtls, this.cipher, this.srtp).exec(
      handshake,
      clientHello,
      this.options.certificateRequest,
    );
    // close/fatal during Flight4 must not continue HS
    return isActive();
  }

  /**
   * Ask `Options.verifyHelloVerifyCookie` about a cookie, with copies of the
   * cookie and the received ClientHello body. Only a synchronous `true`
   * accepts: a throw, a Promise or any other value rejects (and is logged).
   * A peer-restart ClientHello the verifier itself hands to this server is
   * dropped here (others already in the ClientHello dispatch), so one
   * ClientHello never asks it twice.
   * @see tests/e2e/self12_external_cookie_verifier.test.ts "a ClientHello the verifier does not accept with true changes nothing (%s)"
   */
  private acceptsExternalHelloVerifyCookie(
    verify: NonNullable<Options["verifyHelloVerifyCookie"]>,
    cookie: Buffer,
    clientHelloBody: Buffer,
    peerKey: string,
    remoteAddress: Address | undefined,
  ): boolean {
    if (this.verifyingExternalCookie) {
      log(
        this.dtls.sessionId,
        "drop a ClientHello received while verifyHelloVerifyCookie runs",
        { peerKey },
      );
      return false;
    }
    const context: Dtls12HelloVerifyCookieContext = {
      peerKey,
      clientHello: Buffer.from(clientHelloBody),
    };
    if (remoteAddress) {
      context.remoteAddress = [remoteAddress[0], remoteAddress[1]];
    }
    let result: unknown;
    let isThenable = false;
    this.verifyingExternalCookie = true;
    try {
      result = verify(Buffer.from(cookie), context);
      if (result === true) return true;
      // Inside the try: reading `then` may throw as well (a getter, a Proxy).
      isThenable =
        result != null &&
        typeof (result as PromiseLike<unknown>).then === "function";
      // An async verifier: its rejection must not become unhandled.
      if (isThenable) Promise.resolve(result).catch(() => {});
    } catch (error) {
      err(
        this.dtls.sessionId,
        "verifyHelloVerifyCookie threw: ClientHello dropped",
        error,
      );
      return false;
    } finally {
      this.verifyingExternalCookie = false;
    }
    if (isThenable) {
      err(
        this.dtls.sessionId,
        "verifyHelloVerifyCookie must return a boolean synchronously, not a Promise: ClientHello dropped",
      );
      return false;
    }
    if (result !== false) {
      err(
        this.dtls.sessionId,
        "verifyHelloVerifyCookie returned a non-boolean value: ClientHello dropped",
        typeof result,
      );
      return false;
    }
    log(this.dtls.sessionId, "verifyHelloVerifyCookie rejected the cookie", {
      peerKey,
    });
    return false;
  }

  /**
   * A ClientHello in the external cookie mode that must not start anything:
   * one the running verifier handed over is dropped, and after the commit only
   * a copy of the committed ClientHello (same peer and received bytes, cookie
   * included) resends the cached Flight4. Compared before it is parsed or
   * selects a version, so another one can neither start DTLS 1.3 nor end the
   * committed handshake with an alert or a parse error. Returns false when
   * the handshake handler must stop.
   * @see tests/e2e/self12_external_cookie_verifier.test.ts "after the commit $name is dropped and the committed handshake goes on ($mode)"
   * @see tests/e2e/self12_external_cookie_verifier.test.ts "$name handed over from inside the verifier is dropped and the outer ClientHello commits ($mode)"
   */
  private async handleClientHelloDuringExternalHandshake(
    handshake: FragmentedHandshake,
    replyTo: Address | undefined,
    isActive: () => boolean,
  ): Promise<boolean> {
    const committed = this.dtls.externallyVerifiedClientHello;
    const peerKey = this.cookiePeerKey(replyTo);
    if (
      this.verifyingExternalCookie ||
      !committed ||
      committed.peerKey !== peerKey ||
      !committed.clientHello.equals(handshake.fragment)
    ) {
      log(
        this.dtls.sessionId,
        "external cookie mode: drop another ClientHello while the verifier runs or after the commit",
        { peerKey },
      );
      return false;
    }
    log(
      this.dtls.sessionId,
      "duplicate cookie CH2 — Flight4 resend without re-commit",
    );
    await new Flight4(this.transport, this.dtls, this.cipher, this.srtp).exec(
      handshake,
      ClientHello.deSerialize(handshake.fragment),
      this.options.certificateRequest,
    );
    return isActive();
  }

  /**
   * A DTLS 1.2 ClientHello in the external cookie mode
   * (`Options.verifyHelloVerifyCookie`) before the commit: never a
   * HelloVerifyRequest. The verifier is asked about the cookie; only its
   * `true` and a successful negotiation commit. Anything else changes no
   * state, except that a failed negotiation is fatal for an association with
   * peer authentication ({@link commitCookieClientHello}).
   * After the commit: {@link handleClientHelloDuringExternalHandshake}.
   * Returns false when the handshake handler must stop.
   * @see tests/e2e/self12_external_cookie_verifier.test.ts "a CH2 retransmission resends the cached Flight4 without calling a single-use verifier again"
   * @see tests/e2e/self12_external_cookie_verifier.test.ts "after the commit another cookie, source or ClientHello is dropped without calling the verifier"
   */
  private async handleExternallyVerifiedClientHello(
    verify: NonNullable<Options["verifyHelloVerifyCookie"]>,
    handshake: FragmentedHandshake,
    clientHello: ClientHello,
    replyTo: Address | undefined,
    recordSequence: number | undefined,
    isActive: () => boolean,
  ): Promise<boolean> {
    const peerKey = this.cookiePeerKey(replyTo);
    if (clientHello.cookie.length === 0) {
      log(
        this.dtls.sessionId,
        "external cookie mode: drop a ClientHello without a cookie",
        { peerKey },
      );
      return false;
    }
    if (
      !this.acceptsExternalHelloVerifyCookie(
        verify,
        clientHello.cookie,
        handshake.fragment,
        peerKey,
        replyTo,
      )
    ) {
      return false;
    }
    // The verifier may have closed this server or handed it another datagram:
    // re-check before the commit, with no await in between.
    if (
      !isActive() ||
      this.handshakeStopped ||
      this.connected ||
      this.dtls.clientHelloCommitted ||
      this.dtls.flight >= 4
    ) {
      return false;
    }
    return this.commitCookieClientHello(
      handshake,
      clientHello,
      peerKey,
      replyTo,
      recordSequence,
      isActive,
      {
        peerKey,
        cookie: Buffer.from(clientHello.cookie),
        clientHello: Buffer.from(handshake.fragment),
      },
    );
  }

  private handleHandshakes = async (
    assembled: FragmentedHandshake[],
    peer?: Address,
    meta?: DatagramRxMeta,
    recordSequence?: number,
  ) => {
    if (this.engine13) return;
    const rxGeneration = meta?.rxGeneration;
    // Test: tests/e2e/self12_peer_auth_renegotiation.test.ts "Finished waiting for a missing CertificateVerify (the client flight wait is aborted)"
    const ownsHandshake = this.captureLegacy12Handshake();
    const isActive = () =>
      ownsHandshake() &&
      !this.associationTornDown &&
      !this.engine13 &&
      this.isCurrentRxGeneration(rxGeneration);
    if (!isActive()) return;

    // Freeze the datagram source for this async turn. Concurrent spoof RX may
    // overwrite UdpTransport.rinfo before Flight2 / protocol alerts send.
    const replyTo: Address | undefined =
      peer ??
      (() => {
        const p = peerAddrFromTransport(
          this.options.transport as {
            rinfo?: { address?: string; port?: number };
          },
        );
        if (Array.isArray(p)) return [p[0], p[1]] as Address;
        if (p && p.address != null && p.port != null) {
          return [p.address, p.port] as Address;
        }
        return undefined;
      })();

    log(
      this.dtls.sessionId,
      "handleHandshakes",
      assembled.map((a) => a.msg_type),
    );

    for (const handshake of assembled) {
      if (!isActive() || this.handshakeStopped) return;
      switch (handshake.msg_type) {
        // flight1,3
        case HandshakeType.client_hello_1:
          {
            // A ClientHello after connect is a peer restart, handled by
            // routeLegacy12PeerRestartRecord before it reaches this
            // association (RFC 6347 §4.2.8); this association never resets
            // for it. Defense in depth if any path still delivers one.
            if (this.connected || this.associationTornDown) {
              log(
                this.dtls.sessionId,
                "ignore ClientHello after connected (peer restart runs apart)",
              );
              return;
            }
            // An external listener owns the HelloVerifyRequest: this server
            // only asks the application's verifier (never re-challenges).
            const verifyCookie = this.options.verifyHelloVerifyCookie;
            if (
              verifyCookie &&
              (this.verifyingExternalCookie ||
                this.dtls.clientHelloCommitted ||
                this.dtls.flight >= 4)
            ) {
              // Before parsing and version selection: neither may act on it.
              if (
                !(await this.handleClientHelloDuringExternalHandshake(
                  handshake,
                  replyTo,
                  isActive,
                ))
              ) {
                return;
              }
              break;
            }
            let clientHello: ClientHello;
            try {
              clientHello = ClientHello.deSerialize(handshake.fragment);
            } catch (error) {
              // External cookie mode: nothing proved this source yet, in any
              // peerIdentityMode, so it must not end the waiting server.
              // Test: tests/e2e/self12_external_cookie_verifier.test.ts "before the commit $name is dropped and the genuine ClientHello commits ($mode)"
              if (!verifyCookie) throw error;
              log(
                this.dtls.sessionId,
                "external cookie mode: drop a ClientHello that does not parse",
                error,
              );
              return;
            }

            // Association-layer version negotiation for every 1.2-path
            // ClientHello (1.2-only and dual). RFC 8446 / 9147: when
            // supported_versions is present, that list is the only input —
            // never infer 1.3-only from cipher suites (e.g. 0x1301+0x1302).
            // Extension absent → legacy DTLS 1.2.
            const selected = this.selectVersionFromClientHello(clientHello);
            if (selected === DtlsVersion.V1_3) {
              if (!isActive()) return;
              // Preserve ClientHello source for dtls-cookie peerKey mint/verify.
              const peerAddr: [string, number] | undefined = replyTo
                ? [replyTo[0], replyTo[1]]
                : undefined;
              this.startEngine13();
              const eng = this.engine13 as Dtls13Connection | undefined;
              if (eng) {
                if (!this.isCurrentRxGeneration(rxGeneration)) return;
                const fragBytes = handshake.serialize();
                const pkt = serializePlaintextRecord(
                  ContentType.handshake,
                  0,
                  0,
                  fragBytes,
                );
                eng.injectDatagram(pkt, peerAddr, meta?.rxGeneration);
              }
              log("association selected DTLS 1.3, reinjected ClientHello", {
                peer: peerAddr,
                preference: this.protocolVersions,
              });
              return;
            }
            if (selected === undefined) {
              if (verifyCookie) {
                // As above: neither an alert to an unverified source nor fatal.
                log(
                  this.dtls.sessionId,
                  "external cookie mode: drop a ClientHello without a common version",
                );
                return;
              }
              // No overlap (incl. 1.2-only × 1.3-only). Association-fatal
              // only when the peer is authenticated (UDP pin after cookie,
              // or ICE / authenticated-single-peer). Pre-auth UDP must not
              // DoS the listening server.
              await this.sendPlaintextAlert(
                AlertDesc.ProtocolVersion,
                replyTo,
                this.dtls.clientHelloCommitted ? undefined : recordSequence,
              );
              if (!isActive()) return;
              if (this.hasAssociationPeerAuth()) {
                this.reportLegacy12Fatal(
                  new ProtocolVersionError(
                    "no overlapping DTLS protocol version with peer",
                  ),
                );
              }
              return;
            }
            // selected === V1_2 → DTLS 1.2 path (flight2/4). Dual-capable
            // servers include the DOWNGRD sentinel in ServerHello.
            log("association selected DTLS 1.2 (local preference order)", {
              preference: this.protocolVersions,
            });

            if (verifyCookie) {
              if (
                !(await this.handleExternallyVerifiedClientHello(
                  verifyCookie,
                  handshake,
                  clientHello,
                  replyTo,
                  recordSequence,
                  isActive,
                ))
              ) {
                return;
              }
              break;
            }

            if (clientHello.cookie.length === 0) {
              // Late cookie-less CH after commit must not re-enter flight2 / HVR.
              if (this.dtls.clientHelloCommitted || this.dtls.flight >= 4) {
                log(
                  this.dtls.sessionId,
                  "ignore cookie-less ClientHello after association commit",
                );
                return;
              }
              // Pre-cookie: HVR only — no association cipher/srtp commit.
              log(this.dtls.sessionId, "send flight2 (HelloVerifyRequest)");
              flight2(this.transport, this.dtls)(
                clientHello,
                replyTo,
                handshake.message_seq,
                this.cookiePeerKey(replyTo),
                recordSequence,
              );
            } else {
              // Cookie must bind source address + ClientHello parameters
              // (RFC 6347 HMAC style / RFC 9147 address dependency).
              const peerKey = this.cookiePeerKey(replyTo);
              const chBody = clientHello.serialize();
              const cookieOk = verifyDtls12HelloVerifyCookie(
                this.dtls.cookieSecret,
                clientHello.cookie,
                peerKey,
                chBody,
              );
              if (!cookieOk) {
                // Already committed: do not re-challenge (would confuse client
                // mid-Flight4). Drop invalid late CH2.
                if (this.dtls.clientHelloCommitted || this.dtls.flight >= 4) {
                  log(
                    this.dtls.sessionId,
                    "ignore invalid cookie CH2 after association commit",
                    { peerKey },
                  );
                  return;
                }
                log(this.dtls.sessionId, "invalid DTLS 1.2 cookie — re-HVR", {
                  peerKey,
                  cookieLen: clientHello.cookie.length,
                });
                // Do not pin, do not Flight4, do not commit crypto state.
                // Re-challenge: mint fresh HVR for this source (RFC 6347).
                const ch1Shape = ClientHello.deSerialize(chBody);
                ch1Shape.cookie = Buffer.alloc(0);
                flight2(this.transport, this.dtls)(
                  ch1Shape,
                  replyTo,
                  handshake.message_seq,
                  peerKey,
                  recordSequence,
                );
                return;
              }

              // Duplicate / retransmitted CH2 after first commit: resend cached
              // Flight4 only — never regenerate serverRandom / ECDHE.
              if (this.dtls.clientHelloCommitted || this.dtls.flight >= 4) {
                log(
                  this.dtls.sessionId,
                  "duplicate cookie CH2 — Flight4 resend without re-commit",
                );
                await new Flight4(
                  this.transport,
                  this.dtls,
                  this.cipher,
                  this.srtp,
                ).exec(handshake, clientHello, this.options.certificateRequest);
                if (!isActive()) return;
                return;
              }

              // First cookie-validated CH2: commit CH params then pin and amplify.
              if (
                !(await this.commitCookieClientHello(
                  handshake,
                  clientHello,
                  peerKey,
                  replyTo,
                  recordSequence,
                  isActive,
                ))
              ) {
                return;
              }
            }
          }
          break;
        // flight 5
        case HandshakeType.certificate_11:
        case HandshakeType.certificate_verify_15:
        case HandshakeType.client_key_exchange_16:
          {
            if (this.connected || this.associationTornDown) return;
            if (!isActive()) return;
            // Test: tests/e2e/self12_peer_auth_signature.test.ts "an unrequested client Certificate fails with unexpected_message before verifyRemoteCertificate"
            if (
              !this.options.certificateRequest &&
              handshake.msg_type !== HandshakeType.client_key_exchange_16
            ) {
              this.failLegacy12HandshakeVerification(
                new HandshakeVerificationError(
                  AlertDesc.UnexpectedMessage,
                  "client Certificate / CertificateVerify without a CertificateRequest",
                ),
              );
              return;
            }
            // Do not replace Flight6 on retransmitted Flight5 fragments —
            // ClientKeyExchange handler is idempotent via cache, but replacing
            // the instance mid-waitForReady would race Finished processing.
            if (!this.flight6) {
              this.flight6 = new Flight6(
                this.transport,
                this.dtls,
                this.cipher,
              );
            }
            try {
              this.flight6.handleHandshake(handshake);
            } catch (error) {
              if (!(error instanceof HandshakeVerificationError)) throw error;
              this.failLegacy12HandshakeVerification(error);
              return;
            }
            // Test: tests/e2e/self12_peer_auth_signature.test.ts "a client without a certificate answers a CertificateRequest with an empty Certificate; the server fails it with handshake_failure (verifier: %s)"
            if (
              handshake.msg_type === HandshakeType.certificate_11 &&
              !this.cipher.remoteCertificate
            ) {
              this.failLegacy12HandshakeVerification(
                new HandshakeVerificationError(
                  AlertDesc.HandshakeFailure,
                  CLIENT_SENT_NO_CERTIFICATE,
                ),
              );
              return;
            }
            // Reject the client certificate before our Finished is sent.
            if (
              handshake.msg_type === HandshakeType.certificate_11 &&
              !this.verifyRemoteCertificate()
            ) {
              return;
            }
            // Test: tests/e2e/self12_peer_auth_boundaries.test.ts "a client message before the ClientKeyExchange that never arrives fails with handshake_failure (extended master secret)"
            if (
              handshake.msg_type === HandshakeType.client_key_exchange_16 &&
              !this.flight6.keysReady
            ) {
              const flight6 = this.flight6;
              try {
                await this.waitForReady(
                  () => flight6.keysReady || this.connected,
                );
              } catch {
                if (
                  !isActive() ||
                  this.handshakeStopped ||
                  this.associationTornDown ||
                  this.connected ||
                  this.flight6 !== flight6
                )
                  return;
                this.failLegacy12HandshakeVerification(
                  new HandshakeVerificationError(
                    AlertDesc.HandshakeFailure,
                    "client flight before ClientKeyExchange incomplete",
                  ),
                );
              }
            }
          }
          break;
        case HandshakeType.finished_20:
          {
            if (this.associationTornDown) return;
            if (this.connected) {
              // The client retransmitted Flight5: our Flight6 (ChangeCipherSpec
              // + Finished, which has no retransmission timer of its own) was
              // lost. Send it again (RFC 6347 §4.2.4) without re-entering the
              // connect path (onConnect fires once).
              // Test: tests/e2e/self12_peer_auth_generation.test.ts "only a copy from the current RX generation makes the connected server resend Flight6"
              if (
                isActive() &&
                !this.handshakeStopped &&
                this.flight6?.verifiedClientFinished?.equals(handshake.fragment)
              ) {
                log(
                  this.dtls.sessionId,
                  "resend flight6 for retransmitted Finished",
                );
                await this.flight6.exec();
              }
              return;
            }
            // Normally resolves at once: the Finished decrypts only with the
            // ClientKeyExchange keys, which create Flight6.
            try {
              await this.waitForReady(() => !!this.flight6);
            } catch (error) {
              if (
                !isActive() ||
                this.handshakeStopped ||
                this.associationTornDown ||
                this.connected
              )
                return;
              this.failLegacy12HandshakeVerification(
                new HandshakeVerificationError(
                  AlertDesc.HandshakeFailure,
                  `client flight incomplete: ${(error as Error).message}`,
                ),
              );
              return;
            }
            if (!isActive() || this.connected) return;
            this.flight6?.handleHandshake(handshake);

            // Test: tests/e2e/self12_peer_auth_boundaries.test.ts "a CertificateVerify gap that retransmissions never fill → server handshake_failure alert"
            // Test: tests/e2e/self12_peer_auth_compat.test.ts "re-fragmented flights with a lost fragment connect with mutual auth"
            try {
              await this.waitForReady(
                () => !!this.flight6?.clientFlightReceived(),
              );
            } catch (error) {
              if (
                !isActive() ||
                this.handshakeStopped ||
                this.associationTornDown ||
                this.connected
              )
                return;
              this.failLegacy12HandshakeVerification(
                new HandshakeVerificationError(
                  AlertDesc.HandshakeFailure,
                  `client flight incomplete: ${(error as Error).message}`,
                ),
              );
              return;
            }
            // Test: tests/e2e/self12_peer_auth_generation.test.ts "a server Finished handler of an old generation that resumes after its wait does not verify, alert or connect"
            if (
              !isActive() ||
              this.handshakeStopped ||
              this.associationTornDown ||
              this.connected ||
              !this.flight6
            )
              return;
            if (
              this.options.verifyRemoteCertificate &&
              !this.options.certificateRequest &&
              !this.cipher.remoteCertificate
            ) {
              // A verifier needs the client certificate (certificateRequest).
              // Test: tests/e2e/self12_peer_auth_signature.test.ts "certificateRequest with a verifier fails a client flight without a Certificate like without one (handshake_failure)"
              this.verifyRemoteCertificate();
              return;
            }
            // Test: tests/e2e/self12_peer_auth_signature.test.ts "client key does not match its %s certificate → server decrypt_error, no Flight6"
            if (!this.flight6.verifiedClientFinished) {
              try {
                this.flight6.verifyClientFlight();
              } catch (error) {
                this.failLegacy12HandshakeVerification(error);
                return;
              }
            }
            await this.flight6?.exec();
            if (
              !isActive() ||
              this.handshakeStopped ||
              this.associationTornDown ||
              this.connected
            )
              return;

            if (!isActive()) return;
            this.connected = true;
            // Safety net: pin from last authenticated HS peer if Flight4 pin
            // was skipped (should not overwrite an existing pin after spoof).
            this.pinSendPeerFromTransportRinfo("set-if-empty");
            // Flight4 retransmit sleep (nextFlight=6) may still be pending even
            // after flight=6; cancel before onConnect for lifecycle completeness.
            this.cancelLegacy12FlightTimers();
            this.notify(this.onConnect);
            this.flushLegacy12EarlyAppData();
            if (!this.isCurrentRxGeneration(rxGeneration)) return;
            log(this.dtls.sessionId, "dtls connected");
          }
          break;
      }
    }
  };
}
