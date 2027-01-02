import { randomUUID } from "crypto";
import {
  createDtlsClientInternal,
  createDtlsServerInternal,
  SignatureScheme13,
} from "../../../dtls/src/internal";
import type { Connection } from "../../../ice/src";
import {
  connectionDatagramEvent,
  type IceDatagramContext,
} from "../../../ice/src/internal/datagram";
import {
  getConnectionSpedRuntime,
  prepareConnectionSped,
  setConnectionSpedRuntime,
} from "../../../ice/src/internal/sped-bind";
import { SCTPSendPermissionRevokedError } from "../../../sctp/src";
import { EventTarget as DomEventTarget, notifySafely } from "../helper";
import { Event, isImmediateUdpSend } from "../imports/common";
import {
  AlertDesc,
  AlertLevel,
  DtlsAlertError,
  DtlsClient,
  DtlsServer,
  type DtlsSocket,
  DtlsVersion,
} from "../imports/dtls";
import {
  debug,
  isRtcp,
  type RtcpPacket,
  RtcpTransportLayerFeedback,
  type RtpHeader,
  type RtpPacket,
  type SrtcpSession,
  type SrtpProfile,
  type SrtpSession,
} from "../imports/rtp";
import type { SharedReceiverTWCC } from "../media/receiver/receiverTwcc";
import { getStatsTimestamp, type RTCStats } from "../media/stats";
import { milliTime } from "../utils";
import { InboundApplicationGate } from "./dtls-application-gate";
import { TransportAttempts } from "./dtls-attempt";
import {
  createMlDsaCertificate,
  createSelfSignedCertificate,
  type RTCCertificate,
  RTCDtlsParameters,
} from "./dtls-certificate";
import {
  EarlyClientHelloCache,
  type EarlyClientHelloSnapshot,
} from "./dtls-early-handshake";
import {
  deduplicateFingerprints,
  verifyRemoteCertificateFingerprint,
} from "./dtls-fingerprint";
import { createIceTransport } from "./dtls-ice-transport";
import { admitIceMedia } from "./dtls-media-admission";
import { PreAuthMediaQueue } from "./dtls-media-queue";
import { TransportReadiness } from "./dtls-readiness";
import { runSpedHandshake } from "./dtls-sped-handshake";
import { decryptRtcp, decryptRtp, SrtpAccess } from "./dtls-srtp";
import { buildDtlsTransportStats } from "./dtls-stats";
import {
  type DtlsRole,
  type DtlsState,
  type DtlsTransportConfig,
  type DtlsTransportStats,
  dtlsDirectKeyShareGroups,
  dtlsKeyExchangeNamedGroups,
  dtlsSpedKeyShareGroups,
  type TransportAttempt,
  usesMlDsaCertificate,
  usesSdpHpke,
} from "./dtls-types";
import type { RTCIceTransport } from "./ice";
import { destroyHpkeKeys, type SdpHpkeKeys } from "./sdp-hpke";
import type { IceSpedTransport } from "./sped";

export {
  type DtlsKeys,
  RTCCertificate,
  RTCDtlsFingerprint,
  RTCDtlsParameters,
} from "./dtls-certificate";
export {
  type DtlsHybridKeyShares,
  DtlsHybridKeySharesModes,
  type DtlsKeyExchange,
  DtlsKeyExchangeModes,
  type DtlsPeerAuthentication,
  DtlsPeerAuthenticationModes,
  type DtlsRole,
  type DtlsState,
  DtlsStates,
  type DtlsTransportConfig,
  type DtlsTransportStats,
} from "./dtls-types";

/**
 * Upper bound (ms) for waiting until close_notify / a fatal alert has been
 * handed to ICE in {@link RTCDtlsTransport.stop}; it adds directly to the
 * time `RTCPeerConnection.close()` takes.
 */
export const DTLS_ALERT_SEND_TIMEOUT_MS = 100;

/** The `errorDetail` values werift reports (W3C `RTCErrorDetailType`). */
export type RTCErrorDetailType =
  | "dtls-failure"
  | "fingerprint-failure"
  | "sctp-failure";

/**
 * Minimal `RTCError` (W3C webrtc-pc §10.1) for the DTLS failures that
 * {@link RTCDtlsTransport} reports with its `error` event, and the SCTP
 * failures that close an {@link RTCDataChannel} with `error`.
 *
 * - `"fingerprint-failure"`: the remote certificate matched none of the
 *   fingerprints of the remote description. `receivedAlert` / `sentAlert` are
 *   null, as the spec defines them only for `"dtls-failure"`, although werift
 *   still sends a fatal `bad_certificate` (42) to the peer, which in turn
 *   reports `"dtls-failure"` with `receivedAlert: 42`.
 * - `"dtls-failure"`: any other DTLS failure, e.g. a fatal alert received
 *   (`receivedAlert`) or sent (`sentAlert`).
 * - `"sctp-failure"`: the SCTP association ended without the local
 *   `close()`; `sctpCauseCode` is the cause of the peer's ABORT, if any.
 */
export class RTCError<
  Detail extends RTCErrorDetailType = RTCErrorDetailType,
> extends Error {
  readonly errorDetail: Detail;
  /**
   * `"dtls-failure"` only: the fatal alert description received from the
   * peer, otherwise null.
   */
  readonly receivedAlert: number | null;
  /**
   * `"dtls-failure"` only: the fatal alert description sent to the peer,
   * otherwise null.
   */
  readonly sentAlert: number | null;
  /** `"sctp-failure"` only: the SCTP error cause code, otherwise null. */
  readonly sctpCauseCode: number | null;

  constructor(
    init: {
      errorDetail: Detail;
      receivedAlert?: number | null;
      sentAlert?: number | null;
      sctpCauseCode?: number | null;
    },
    message?: string,
  ) {
    super(message);
    this.name = "OperationError";
    this.errorDetail = init.errorDetail;
    this.receivedAlert = init.receivedAlert ?? null;
    this.sentAlert = init.sentAlert ?? null;
    this.sctpCauseCode = init.sctpCauseCode ?? null;
  }
}

/** The `error` event of {@link RTCDtlsTransport} (`RTCErrorEvent`). */
export interface RTCDtlsTransportErrorEvent {
  type: "error";
  error: RTCError<"dtls-failure" | "fingerprint-failure">;
}

const log = debug("werift:packages/webrtc/src/transport/dtls.ts");
const twccLog = debug("werift/rtp/rtcp/rtpfb/twcc");

type AddressValidation = "dtls-cookie" | "ice-authenticated";

class AssociationReplacedError extends Error {
  constructor() {
    super("DTLS association replaced");
    this.name = "AssociationReplacedError";
  }
}

class FingerprintMismatchError extends Error {
  constructor() {
    super("remote certificate fingerprint mismatch");
    this.name = "FingerprintMismatchError";
  }
}
const certificateVerificationError = (reason: unknown) =>
  reason instanceof FingerprintMismatchError
    ? new RTCError({ errorDetail: "fingerprint-failure" }, reason.message)
    : new RTCError(
        { errorDetail: "dtls-failure", sentAlert: AlertDesc.BadCertificate },
        String(reason),
      );

/** Result of encrypting and enqueueing one RTP packet on ICE. */
export type DtlsSendRtpResult = {
  /** On-wire SRTP size in bytes. */
  size: number;
  /**
   * {@link milliTime} immediately before ICE/UDP enqueue (RFC 8888 send time).
   */
  sendingAtMs: number;
};

// DTLS over an RTCIceTransport, with the WebRTC rules on top: nothing from
// the peer (application data, RTP, RTCP) reaches upper layers before its
// certificate matches the SDP fingerprint.
//
// The transport's state is split by concern, each part owning the fields
// that change together:
// - TransportAttempts (dtls-attempt.ts): which handshake / authentication
//   attempt owns the continuations (an ICE restart starts a new one);
// - TransportReadiness (dtls-readiness.ts): write-ready / peer-authenticated
//   / handshake-complete and the handshake timing;
// - SrtpAccess (dtls-srtp.ts): SRTP keys and the read / write permissions;
// - InboundApplicationGate (dtls-application-gate.ts) / PreAuthMediaQueue
//   (dtls-media-queue.ts): application data and media held until
//   authentication;
// - EarlyClientHelloCache (dtls-early-handshake.ts): a ClientHello that
//   arrived before the (non-SPED) DTLS server socket existed;
// - runSpedHandshake (dtls-sped-handshake.ts): the SPED carrier and runtime
//   when PeerConfig.sped is enabled.
export class RTCDtlsTransport implements DtlsTransportStats {
  readonly config: DtlsTransportConfig;
  readonly iceTransport: RTCIceTransport;
  public localCertificate?: RTCCertificate | undefined;
  private readonly srtpProfiles: SrtpProfile[];
  /**
   * @internal The TWCC feedback generator the receivers on this transport
   * share, see `acquireTransportReceiverTWCC`.
   */
  sharedReceiverTWCC?: SharedReceiverTWCC;
  /** @internal Set from PeerConfig.sped; not a public RTCDtlsTransport option. */
  sped = false;

  id = randomUUID().toString();
  state: DtlsState = "new";
  private _role: DtlsRole = "auto";
  /**
   * Fires synchronously whenever {@link RTCDtlsTransport.role} changes (a
   * local or remote answer / pranswer, or `start()` resolving `auto`).
   * @see tests/issue/815.test.ts "issue 815: data channel stream IDs follow the DTLS role"
   * @see tests/issue/815.test.ts "the DTLS start resolving auto assigns the IDs of the role it took"
   */
  readonly onRoleChange = new Event<[DtlsRole]>();
  /**
   * Internal: the ICE role when the handshake started. werift sets the ICE role at
   * every offer / answer, so an SCTP association that starts later on this
   * transport takes its INIT client / server side from here, as both peers
   * agreed on it when they started DTLS. Data channel stream IDs follow
   * {@link RTCDtlsTransport.role} instead.
   * @see tests/issue/815.test.ts "#815 report: reversed ICE / DTLS roles with channels from both ends do not collide"
   */
  iceRoleAtStart?: RTCIceTransport["role"];
  srtpStarted = false;
  /**
   * Monotonic transport-wide sequence allocated at ICE enqueue time.
   * Never wraps in JS Number. {@link transportSequenceNumber} is the wire
   * 16-bit view (`extended & 0xffff`).
   */
  transportSequenceNumberExtended = 0;
  /** Wire 16-bit TWCC sequence (low bits of {@link transportSequenceNumberExtended}). */
  transportSequenceNumber = 0;

  // Statistics tracking
  public bytesSent = 0;
  public bytesReceived = 0;
  public packetsSent = 0;
  public packetsReceived = 0;

  dataReceiver: (buf: Buffer) => void = () => {};
  dtls?: DtlsSocket;
  srtp!: SrtpSession;
  srtcp!: SrtcpSession;
  lastError?: Error;
  private startPromise?: Promise<void>;
  private settleStart?: () => void;
  /** @internal Notifies SCTP that its pre-authenticated early start was revoked. */
  readonly onEarlyApplicationSendRevoked = new Event<[]>();
  /** @internal Cancels pre-established associations owned by an old attempt. */
  readonly onEarlyApplicationAttemptCancelled = new Event<[]>();

  private readonly attempts = new TransportAttempts();
  private readonly readiness: TransportReadiness;
  private readonly srtpAccess = new SrtpAccess();
  private readonly applicationGate: InboundApplicationGate;
  private readonly mediaQueue: PreAuthMediaQueue;
  private readonly earlyClientHello = new EarlyClientHelloCache();
  /**
   * WARP early server output was withdrawn for this attempt (SPED abort,
   * direct DTLS fallback); a new attempt allows it again.
   */
  private earlyModeDisabled = false;
  /** Application data or media left before peer authentication (stats). */
  private earlyServerSendUsed = false;
  private spedTransport?: IceSpedTransport;
  private iceDatagramSubscription?: { unSubscribe(): void };

  readonly onStateChange = new Event<[DtlsState]>();
  readonly onRtcp = new Event<[RtcpPacket]>();
  readonly onRtp = new Event<[RtpPacket]>();
  /**
   * Fires once when {@link RTCDtlsTransport.stop} has finished, i.e. ICE has
   * stopped too. The DTLS "closed" state alone (e.g. a received alert) does
   * not mean ICE has released its resources.
   */
  readonly onStopped = new Event<[]>();
  private readonly events = new DomEventTarget();
  onstatechange?: () => void;
  /**
   * Fires once when the transport becomes `failed`:
   * - the remote certificate matched none of the remote fingerprints:
   *   `errorDetail: "fingerprint-failure"` (`receivedAlert` / `sentAlert`
   *   null; a fatal `bad_certificate` is still sent to the peer);
   * - a fatal alert received from the peer, or sent by this side (e.g.
   *   `bad_certificate` for a certificate it could not verify for another
   *   reason), and other DTLS errors: `errorDetail: "dtls-failure"` with
   *   `receivedAlert` / `sentAlert`.
   *
   * A close_notify (`closed`) does not fire it. Also delivered as
   * `addEventListener("error", ...)`.
   */
  onerror?: ((event: RTCDtlsTransportErrorEvent) => void) | undefined;

  /** Process-wide certificate cache of `certificateScope: "process"`, see {@link RTCDtlsTransport.SetupCertificate}. */
  static localCertificate?: RTCCertificate;
  static localCertificatePromise?: Promise<RTCCertificate>;
  private remoteParameters?: RTCDtlsParameters;
  /** SDP HPKE keys: replace the certificate and the DTLS-SRTP keys. */
  private hpkeKeys?: SdpHpkeKeys;
  private associationNumber = 0;
  private directCarrier?: {
    close(): Promise<void>;
    pin(): void;
    retire(): void;
  };
  private abandonSocketStart?: () => void;
  private newAssociationAwaitingStart = false;
  /**
   * Drops media from the previous selected pair until the new association receives on a current pair.
   * @see tests/issue/927.test.ts "after a handover, media the old peer still sends on the previous selected pair does not reach the new association"
   * @see tests/issue/927.test.ts "after a handover, an ICE restart with the new peer keeps receiving its DTLS on the previous selected pair"
   */
  private previousPairOfReplacedAssociation = false;
  /** Started without SDP HPKE keys: DTLS-SRTP, also when they were preferred. */
  private startedClassic = false;

  constructor(
    config: DtlsTransportConfig,
    iceTransport: RTCIceTransport,
    localCertificate?: RTCCertificate,
    srtpProfiles: SrtpProfile[] = [],
  ) {
    this.iceTransport = iceTransport;
    this.localCertificate = localCertificate;
    this.srtpProfiles = srtpProfiles;
    // Keep the transport-local policy independent from the caller's mutable
    // PeerConfig object. setConfiguration() updates this copy explicitly.
    this.config = {
      ...config,
      warp: config.warp ? { ...config.warp } : undefined,
    };
    this.localCertificate ??= RTCDtlsTransport.localCertificate;
    this.readiness = new TransportReadiness({
      onAttemptChanged: this.attempts.onChanged,
      onStateChange: this.onStateChange,
      isTerminated: () => this.isTerminated(),
      lastError: () => this.lastError,
    });
    this.applicationGate = new InboundApplicationGate(
      (data) => this.dataReceiver?.(data),
      {
        maxRecords: this.config.maxEarlyAppDataRecords,
        maxBytes: this.config.maxEarlyAppDataBytes,
      },
    );
    this.mediaQueue = new PreAuthMediaQueue(this.bufferEarlyMedia);
    // start() までの到着も落とさないよう、ICE datagram 購読は生成直後に開始
    // する。認証前の到着は gate / mediaQueue 側で保持し、上位へは出さない。
    const ice = this.iceTransport.connection as Connection;
    this.iceDatagramSubscription = connectionDatagramEvent(ice).subscribe(
      (ctx) => this.onIceDatagram(ctx),
    );
  }

  /** WARP: the DTLS server may send before the peer is authenticated. */
  private get allowsEarlyServerData(): boolean {
    return this.config.warp?.allowEarlyServerData === true;
  }

  /**
   * WARP: keep (instead of drop) media that arrives before authentication.
   * SDP HPKE: the peer may send SRTP as soon as it applied its answer, so media
   * is kept until the answer brings the keys and start() begins delivery. A
   * transport that starts without them follows the WARP policy alone.
   * @see tests/integrate/dtlsPqAuth.test.ts "sdp-hpke-preferred that fell back to a certificate follows warp.earlyMediaPolicy %s"
   */
  private get bufferEarlyMedia(): boolean {
    return (
      this.config.warp?.earlyMediaPolicy === "buffer" ||
      (usesSdpHpke(this.config.experimentalPeerAuthentication) && !this.startedClassic)
    );
  }

  private get liveIceGeneration(): number {
    return (this.iceTransport.connection as Connection).generation;
  }

  private get isFinalState(): boolean {
    return this.state === "closed" || this.state === "failed";
  }

  /** @internal Update the live WARP policy without leaving a stale snapshot. */
  updateWarpConfig(warp: DtlsTransportConfig["warp"]): void {
    const previousAllowEarlyServerData = this.allowsEarlyServerData;
    const previousPolicy = this.config.warp?.earlyMediaPolicy ?? "drop";
    const nextWarp = {
      allowEarlyServerData: warp?.allowEarlyServerData === true,
      earlyMediaPolicy: warp?.earlyMediaPolicy ?? "drop",
      sendBeforeNomination: warp?.sendBeforeNomination === true,
    } as const;

    this.config.warp = nextWarp;
    this.spedTransport?.setEarlyApplicationSendEnabled(
      nextWarp.allowEarlyServerData,
    );
    this.spedTransport?.setSendBeforeNomination(nextWarp.sendBeforeNomination);
    // Early server send exists only on SPED transports; never revoke (and so
    // never cancel an SCTP start) on the default non-SPED path.
    if (
      this.sped &&
      previousAllowEarlyServerData &&
      !nextWarp.allowEarlyServerData
    ) {
      this.onEarlyApplicationSendRevoked.execute();
    }
    if (previousPolicy !== nextWarp.earlyMediaPolicy) {
      // A policy change invalidates protected media accumulated under the old
      // policy; the old retention timer is disposed with its queue.
      this.mediaQueue.renew(this.bufferEarlyMedia);
    }
    // A live policy change can happen after DTLS 1.3 write-ready.  Re-run the
    // same key-install edge used by markWriteReady so enabling early outbound
    // cannot leave permissions true while SRTP remains unavailable.
    this.ensureEarlySrtpKeys();
    this.updateSrtpPermissions();
  }

  addEventListener = (
    type: string,
    listener: (...args: any[]) => void,
    options?: boolean | { once?: boolean },
  ) => {
    this.events.addEventListener(type, listener, options);
  };

  removeEventListener = (type: string, listener: (...args: any[]) => void) => {
    this.events.removeEventListener(type, listener);
  };

  dispatchEvent = (event: globalThis.Event) => this.events.dispatchEvent(event);

  /**
   * The DTLS role: `auto` until a description or the handshake start decides
   * it. Data channel stream IDs follow it (client even, server odd).
   * @see tests/issue/815.test.ts "issue 815: data channel stream IDs follow the DTLS role"
   */
  get role(): DtlsRole {
    return this._role;
  }

  set role(role: DtlsRole) {
    if (role === this._role) return;
    this._role = role;
    if (role === "client") this.earlyClientHello.clear();
    this.onRoleChange.executeIsolated(
      (error) => log("onRoleChange listener failed", error),
      role,
    );
  }

  get localParameters() {
    return new RTCDtlsParameters(
      this.localCertificate ? this.localCertificate.getFingerprints() : [],
      this.role,
    );
  }

  /**
   * The DER-encoded end-entity certificate of the remote peer of the current DTLS association (at most one entry).
   * @see tests/issue/927.dtls.test.ts "getRemoteCertificates is empty until the transport is connected"
   * @see tests/issue/927.dtls.test.ts "getRemoteCertificates returns the peer's end-entity certificate as one new copy per call"
   * @see tests/issue/927.test.ts "$direction handover, a takes DTLS $role, bundlePolicy $bundlePolicy: a new association connects on the same transports"
   */
  getRemoteCertificates(): ArrayBuffer[] {
    const certificate = this.currentRemoteCertificate();
    if (!certificate) return [];
    const copy = new ArrayBuffer(certificate.byteLength);
    new Uint8Array(copy).set(certificate);
    return [copy];
  }

  /**
   * Generates a new self-signed certificate (ECDSA P-256 / SHA-256) on every call.
   * Used by an RTCPeerConnection created with `certificateScope: "standard"` (the default)
   * when `RTCConfiguration.certificates` is not given.
   *
   * `algorithm` (experimental) creates an ML-DSA-44 certificate instead, for
   * `dtls.experimentalPeerAuthentication` `"ml-dsa-44"` / `"ml-dsa-44-unsigned"`.
   */
  static async generateCertificate(
    algorithm?: "ml-dsa-44" | "ml-dsa-44-unsigned",
  ) {
    if (algorithm) {
      return createMlDsaCertificate({
        unsigned: algorithm === "ml-dsa-44-unsigned",
      });
    }
    return createSelfSignedCertificate();
  }

  /**
   * Returns the default certificate cached for the whole process
   * (`certificateScope: "process"`).
   */
  static async SetupCertificate() {
    if (this.localCertificate) {
      return this.localCertificate;
    }

    this.localCertificatePromise ??= this.generateCertificate().then(
      (certificate) => {
        this.localCertificate = certificate;
        return certificate;
      },
    );

    return this.localCertificatePromise;
  }

  /** @internal SDP HPKE keyed this transport: no certificate, one association. */
  get usesHpke(): boolean {
    return this.hpkeKeys !== undefined;
  }

  /**
   * @internal SRTP can run before DTLS completes: the SDP HPKE keys are
   * installed and the handshake has started, i.e. ICE has a path.
   */
  get isHpkeMediaReady(): boolean {
    return (
      this.hpkeKeys?.srtp !== undefined &&
      (this.state === "connecting" || this.state === "connected")
    );
  }

  /**
   * @internal Key this transport with an SDP HPKE exchange, before it starts:
   * SRTP from now on, and the external PSK as the only DTLS authentication.
   * @see tests/pbt/sdpHpkeMedia/sdpHpkeMediaProperty.test.ts "RTP arrives both ways whatever DTLS and ICE restarts do"
   */
  useHpkeKeys(keys: SdpHpkeKeys): void {
    if (this.state !== "new" || this.hpkeKeys || this.sped) {
      destroyHpkeKeys(keys);
      throw new Error("SDP HPKE keys need a new DTLS transport without SPED");
    }
    this.hpkeKeys = keys;
    if (keys.srtp) {
      const { srtp, srtcp } = this.srtpAccess.installExternalKeys(keys.srtp);
      this.srtp = srtp;
      this.srtcp = srtcp;
      this.updateSrtpPermissions();
    }
  }

  setRemoteParams(remoteParameters: RTCDtlsParameters) {
    // A new remote SDP supersedes the previous authentication assertion.
    // Keep alternatives advertised by this SDP, but never let an old
    // fingerprint remain valid across an ICE restart / re-negotiation.
    const fingerprints = deduplicateFingerprints(remoteParameters.fingerprints);
    const role =
      remoteParameters.role === "auto" && this.remoteParameters?.role
        ? this.remoteParameters.role
        : remoteParameters.role;
    this.remoteParameters = new RTCDtlsParameters(fingerprints, role);
    // 接続済み transport に新 fingerprint が来たら現 association の証明書で
    // 再検証する。不一致は旧 SDP に基づく認証状態の残留を許さず失敗させる。
    if (this.readiness.peerAuthenticated && !this.isTerminated()) {
      try {
        this.verifyRemoteCertificateFingerprint();
      } catch (error) {
        this.failAuthenticatedTransport(toError(error));
      }
    }
  }

  /**
   * 認証済み association の事後失敗処理。fingerprint 不一致の再検証など、
   * handshake 完了後に認証が崩れた場合に状態・gate・queue を確実に落とす。
   */
  private failAuthenticatedTransport(error: Error): void {
    this.readiness.revokePeerAuthentication();
    this.lastError = error;
    this.fail(error);
    this.srtpAccess.revoke();
    this.releasePreAuthData();
    this.abortSpedSession();
    this.dtls?.close();
  }

  /**
   * Remembers the selected pair of the current association before the ICE switch.
   * @internal
   * @see tests/issue/927.test.ts "$direction handover with SPED: a new SPED association connects, both DataChannels close, and the old peer gets close_notify"
   */
  pinAssociationPath() {
    this.directCarrier?.pin();
    this.spedTransport?.pin();
  }

  /**
   * Detaches the current association from ICE so its goodbye reaches only the old peer.
   * @internal
   * @see tests/issue/927.test.ts "$direction handover with SPED: a new SPED association connects, both DataChannels close, and the old peer gets close_notify"
   */
  retireAssociationPath() {
    this.directCarrier?.retire();
    this.spedTransport?.retire();
  }

  /**
   * @internal Starts a new DTLS association on this transport (RFC 8842 section 3.1).
   * @see tests/issue/927.test.ts "$direction handover, a takes DTLS $role, bundlePolicy $bundlePolicy: a new association connects on the same transports"
   * @see tests/issue/927.test.ts "a handover while the first handshake is in flight: only the new association connects"
   * @see tests/issue/927.test.ts "$direction handover interrupted by $interrupt before the new association connected: it connects once"
   */
  beginNewAssociation(parameters: RTCDtlsParameters) {
    if (this.isTerminated()) return;
    // Its keys belong to one association (planDtlsAssociation never replaces it)
    if (this.hpkeKeys) throw new Error("SDP HPKE has a single association");
    this.associationNumber++;
    this.previousPairOfReplacedAssociation = true;
    this.attempts.invalidate();
    const socket = this.dtls;
    const carrier = this.directCarrier;
    const spedTransport = this.spedTransport;
    const abandon = this.abandonSocketStart;
    this.retireAssociationPath();
    this.dtls = undefined;
    this.directCarrier = undefined;
    this.spedTransport = undefined;
    this.abandonSocketStart = undefined;
    if (this.sped) this.replaceSpedSession();
    void (async () => {
      try {
        // Sends close_notify on the replaced association before closing it.
        // Test: tests/issue/927.test.ts "$direction handover, a takes DTLS $role, bundlePolicy $bundlePolicy: a new association connects on the same transports"
        if (socket && !socket.terminated) {
          await socket.sendAlert(AlertLevel.warning, AlertDesc.CloseNotify, {
            timeoutMs: DTLS_ALERT_SEND_TIMEOUT_MS,
          });
        }
        await socket?.close();
      } catch (error) {
        log("replaced association close failed", error);
      }
      await carrier
        ?.close()
        .catch((error) => log("carrier close failed", error));
      await spedTransport
        ?.close()
        .catch((error) => log("SPED transport close failed", error));
    })();
    abandon?.();
    this.startPromise = undefined;
    this.settleStart?.();
    this.settleStart = undefined;

    this.srtpAccess.reset();
    this.readiness.resetForNewAssociation();
    this.applicationGate.restartForNewAttempt();
    this.mediaQueue.renew(this.bufferEarlyMedia);
    this.earlyModeDisabled = false;
    this.lastError = undefined;

    this.remoteParameters = new RTCDtlsParameters(
      deduplicateFingerprints(parameters.fingerprints),
      parameters.role,
    );
    this.newAssociationAwaitingStart = true;
    this.setState("connecting");
  }

  /** @internal */
  get association() {
    return this.associationNumber;
  }

  /** @internal */
  get awaitsAssociationStart() {
    return this.newAssociationAwaitingStart;
  }

  /** @internal */
  get remoteDtlsParameters(): RTCDtlsParameters | undefined {
    return this.remoteParameters;
  }

  /** Internal: whether a description gave this transport the peer's DTLS parameters. */
  get hasRemoteParameters() {
    return (
      this.usesHpke || (this.remoteParameters?.fingerprints.length ?? 0) > 0
    );
  }

  async start() {
    if (this.state === "connected") {
      return;
    }
    if (this.state === "closed") {
      throw new Error("RTCDtlsTransport is closed");
    }
    if (this.state === "failed") {
      throw this.lastError ?? new Error("dtls failed");
    }
    if (this.startPromise) {
      await this.startPromise;
      return;
    }
    const newAssociation =
      this.newAssociationAwaitingStart && this.state === "connecting";
    if (this.state !== "new" && !newAssociation) {
      throw new Error("state must be new");
    }
    if (!this.hasRemoteParameters) {
      throw new Error("remote fingerprint not exist");
    }
    // Whatever led here, "required" never authenticates with a certificate
    if (
      this.config.experimentalPeerAuthentication === "sdp-hpke-required" &&
      !this.usesHpke
    ) {
      throw new Error("sdp-hpke-required: the transport has no SDP HPKE keys");
    }
    if (!this.usesHpke) {
      const buffered = this.bufferEarlyMedia;
      this.startedClassic = true;
      if (buffered && !this.bufferEarlyMedia) this.mediaQueue.renew(false);
    }

    this.iceRoleAtStart = this.iceTransport.role;
    if (this.role === "auto") {
      if (this.iceTransport.role === "controlling") {
        this.role = "server";
      } else {
        this.role = "client";
      }
    }

    this.newAssociationAwaitingStart = false;
    this.setState("connecting");
    // A connecting listener may have stopped the transport synchronously.
    if (this.isTerminated()) return;
    this.srtpStarted = true;
    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: unknown) => {
        if (settled) return;
        settled = true;
        this.settleStart = undefined;
        if (error === undefined) resolve();
        else reject(error);
      };
      this.settleStart = () => settle();
      void this.completeHandshake().then(
        () => settle(),
        (error) => settle(error),
      );
    });
    await this.startPromise;
  }

  /** @internal */
  async waitForWriteReady(): Promise<void> {
    if (this.readiness.writeReady) return;
    if (!this.dtls) await Promise.resolve();
    if (!this.dtls) throw new Error("DTLS handshake has not started");
    const attempt = this.attempts.current;
    await this.dtls.waitForWriteReady();
    // The lower socket can finish an old carrier generation after ICE restart.
    // That completion may never re-grant upper-layer permission: only the
    // current attempt's handshake path may call markWriteReady().
    if (attempt && this.isCurrentAttempt(attempt)) {
      this.markWriteReady(attempt);
      return;
    }
    await this.readiness.waitFor("writeReady");
  }

  /** @internal */
  isEarlyServerWriteAllowed(): boolean {
    return this.isEarlyServerOutboundReady();
  }

  /**
   * Single permission boundary for server 0.5-RTT application/media output.
   * Public RTCDtlsTransport instances are deliberately not WARP transports;
   * the marker is installed only by SecureTransportManager for PeerConfig.sped.
   */
  private isEarlyServerOutboundReady(): boolean {
    const attempt = this.attempts.current;
    return (
      this.sped &&
      this.role === "server" &&
      this.allowsEarlyServerData &&
      !this.earlyModeDisabled &&
      this.readiness.writeReady &&
      this.dtls?.isDtls13 === true &&
      attempt !== undefined &&
      this.isCurrentAttempt(attempt)
    );
  }

  /** @internal */
  waitForPeerAuthenticated(): Promise<void> {
    return this.readiness.waitFor("peerAuthenticated");
  }

  /** @internal */
  waitForHandshakeComplete(): Promise<void> {
    return this.readiness.waitFor("handshakeComplete");
  }

  /** @internal Rebind an in-flight direct handshake to the new ICE generation. */
  handleIceRestart(): void {
    this.syncAttemptToIceGeneration();
  }

  /**
   * answerer 側の ICE restart は DTLS への明示通知なしに generation だけが
   * 進む。offerer の明示 restart と datagram 受信時・handshake 待機中の
   * drift 検出を同じ処理にまとめ、旧 attempt の継続を無効化する。
   */
  private syncAttemptToIceGeneration(): void {
    const current = this.attempts.current;
    // start() 前にも authenticated media は mediaQueue に到着し得る。
    // attempt 未発行のまま ICE restart された場合も、旧世代の queue と
    // retention timer を新世代へ持ち越さない。
    if (!current) {
      this.mediaQueue.renew(this.bufferEarlyMedia);
      this.earlyClientHello.clear();
      return;
    }
    if (this.sped) return;

    const generation = this.liveIceGeneration;
    if (generation === current.iceGeneration) return;
    // ここに来るのは SPED でない transport だけで、early 送信は SPED 専用
    // (isEarlyServerOutboundReady) なので early attempt は存在しない。
    // onEarlyApplicationAttemptCancelled を発火すると、確立前の通常 SCTP
    // association まで cancelStart で閉じてしまうため発火しない。
    if (this.state === "connected") {
      // 認証済み association は維持し、新 generation へ attempt を付け替える。
      this.rebindConnectedAttempt(this.attempts.begin(generation));
      return;
    }
    if (this.state !== "connecting") return;
    this.restartConnectingAttempt(generation);
  }

  /**
   * An ICE restart replaced the generation of a handshake that is still
   * connecting. The cryptographic association continues as a new attempt:
   * continuations captured by the previous generation fail the identity
   * check, and the pre-authentication state starts over for the new one.
   */
  private restartConnectingAttempt(generation: number): void {
    // A restart never mutates an in-flight attempt; the owning
    // completeHandshake loop adopts this new immutable token.
    this.attempts.begin(generation);
    // 新 attempt 用に gate を開き直す (旧 drain 残余は呼び出し側が破棄する)。
    this.applicationGate.restartForNewAttempt();
    this.mediaQueue.renew(this.bufferEarlyMedia);
    this.dtls?.clearEarlyDataBuffer();
    this.earlyModeDisabled = false;
    this.readiness.restartAttempt();
    this.srtpAccess.revoke();
    // SDP HPKE keys do not depend on the handshake that starts over
    if (this.hpkeKeys) this.updateSrtpPermissions();
  }

  /**
   * SPED: the session restarted for `generation` (ICE restart, or a reset in
   * the same generation). The early attempt is cancelled; a connected
   * association moves to a new attempt, a connecting one starts over.
   */
  private resetSpedGeneration(generation: number): void {
    this.onEarlyApplicationAttemptCancelled.execute();
    this.mediaQueue.renew(this.bufferEarlyMedia);
    this.spedTransport?.setEarlyApplicationSendEnabled(
      this.allowsEarlyServerData,
    );
    this.dtls?.clearEarlyDataBuffer();
    const current = this.attempts.current;
    if (
      this.state === "connected" &&
      current &&
      current.iceGeneration !== generation
    ) {
      // SPED owns the generation reset callback; connected associations
      // still need to rebind upper readiness waiters to the new attempt.
      this.rebindConnectedAttempt(this.attempts.begin(generation));
    }
    if (this.state === "connecting" && this.attempts.current) {
      this.restartConnectingAttempt(generation);
    } else {
      this.applicationGate.discardPending();
    }
  }

  /**
   * SPED: early application data of the current attempt is abandoned (SPED
   * session abort, direct DTLS fallback). Early server output stays off until
   * a new attempt; `revoke` names the SRTP permissions withdrawn now.
   */
  private abandonEarlyApplication(revoke: "read-and-write" | "write"): void {
    this.onEarlyApplicationAttemptCancelled.execute();
    this.earlyModeDisabled = true;
    this.spedTransport?.setEarlyApplicationSendEnabled(false);
    if (revoke === "write") this.srtpAccess.revokeWrite();
    else this.srtpAccess.revoke();
    this.applicationGate.discardPending();
    this.mediaQueue.discard();
    this.dtls?.clearEarlyDataBuffer();
  }

  private async completeHandshake() {
    let attempt = this.attempts.begin(this.liveIceGeneration);
    this.readiness.startHandshake();
    const association = this.associationNumber;
    const replaced = () => association !== this.associationNumber;
    // Media that arrived between the ICE path and start(). A handler may stop
    // the transport: no DTLS socket may follow, stop() would never close it.
    // Test: tests/integrate/dtlsPqAuth.test.ts "when %s in the handler of early SRTP, no DTLS socket is created and no more is delivered"
    if (this.isHpkeMediaReady) {
      this.drainMediaBuffer(attempt);
      if (replaced()) return;
      const state = this.state as DtlsState;
      if (state === "failed") {
        throw this.lastError ?? new Error("dtls transport failed");
      }
      if (state === "closed") return;
    }
    const sped = this.sped;
    const addressValidation: AddressValidation = sped
      ? "ice-authenticated"
      : this.config.helloRetryRequest
        ? "dtls-cookie"
        : "ice-authenticated";
    try {
      if (sped) await this.startWithSped(addressValidation);
      else await this.startSerial(addressValidation);
    } catch (error) {
      if (replaced()) return;
      throw error;
    }
    if (replaced()) return;

    // A fatal alert raced with the end of the handshake.
    // (Narrowed by the checks above, the state may have changed meanwhile.)
    const state = this.state as DtlsState;
    if (state === "failed") throw new Error("dtls transport failed");
    // stop() raced with the end of the handshake: closed stays.
    if (state === "closed") return;

    // An ICE restart can retain the cryptographic association while changing
    // its carrier generation.  Every authentication/drain phase is therefore
    // owned by an immutable attempt.  If a callback restarts the ICE
    // generation, abandon only the old phase and run the phase again for the
    // new attempt before allowing start() to resolve.
    while (true) {
      if (replaced()) return;
      // answerer 側の restart では generation drift をここで吸収し、旧 attempt
      // での無限待機を防ぐ (SPED は runtime 側が所有するため対象外)。
      this.syncAttemptToIceGeneration();
      if (!this.isCurrentAttempt(attempt)) {
        if (this.isTerminated()) return;
        const current = this.attempts.current;
        if (!current) return;
        attempt = current;
        continue;
      }
      await this.dtls?.waitForPeerHandshakeAuthenticated();
      if (replaced()) return;
      if (!this.isCurrentAttempt(attempt)) continue;
      if (this.dtls?.readiness.writeReady) this.markWriteReady(attempt);

      try {
        this.verifyRemoteCertificateFingerprint();
      } catch (error) {
        this.failAuthenticatedTransport(toError(error));
        throw error;
      }

      if (!this.isCurrentAttempt(attempt)) continue;
      if (this.state !== "connecting") return;
      this.readiness.authenticatePeer();
      // The one DTLS handshake used the PSK: only the SRTP keys are needed now
      this.hpkeKeys?.psk.key.fill(0);
      if (this.srtpProfiles.length > 0) {
        this.installSrtpKeys();
        this.updateSrtpPermissions();
        this.drainMediaBuffer(attempt);
        // drain 中の close/restart では認証確定へ進まず、新 attempt で
        // readiness と保留データの処理をやり直す。
        if (!this.isCurrentAttempt(attempt)) continue;
        if (this.state !== "connecting") return;
      }
      this.applicationGate.authenticate(
        () => this.isCurrentAttempt(attempt) && this.state === "connecting",
        () => this.isTerminated(),
      );
      // deliver callback 内の restart は start() を成功扱いにせず、次の
      // attempt が同じ association の認証完了処理を引き継ぐ。
      if (!this.isCurrentAttempt(attempt)) continue;
      if (this.state !== "connecting") return;
      this.setState("connected");
      // state callback 内の restart/close で attempt が変わり得るため、通知直前に再検証する。
      if (!this.isCurrentAttempt(attempt)) {
        if (this.isTerminated()) return;
        // connected association の restart は rebindConnectedAttempt() が
        // readiness waiter と DTLS 完了待機を新 attempt へ引き継いだ。
        if (this.attempts.current) {
          this.bindHandshakeCompletion(this.attempts.current);
          return;
        }
        continue;
      }
      if (this.isTerminated()) return;
      this.readiness.announcePeerAuthenticated();
      this.bindHandshakeCompletion(attempt);

      log("dtls connected");
      return;
    }
  }

  private isCurrentAttempt(attempt: TransportAttempt): boolean {
    if (this.isTerminated()) return false;
    return this.attempts.isCurrent(attempt, this.liveIceGeneration);
  }

  /**
   * Keep a connected association's readiness waiters attached after ICE
   * restart. The cryptographic association remains valid, so the readiness
   * latch is preserved; only callbacks that captured the old attempt need a
   * new identity-bound continuation.
   */
  private rebindConnectedAttempt(attempt: TransportAttempt): void {
    if (!this.isCurrentAttempt(attempt) || this.isTerminated()) return;
    // SPED abort invalidates both SRTP permissions.  A connected association
    // remains cryptographically authenticated across ICE restart, so the new
    // attempt must explicitly re-evaluate those permissions after the path is
    // rebound instead of leaving media permanently disabled.
    this.updateSrtpPermissions();
    this.bindHandshakeCompletion(attempt);
    // Do not re-fire onPeerAuthenticated/onHandshakeComplete here: those are
    // one-shot notifications. Re-evaluate only waiters registered before the
    // restart, which otherwise have no event edge after their attempt drifted.
  }

  /** Attach the lower DTLS completion latch to the current transport attempt. */
  private bindHandshakeCompletion(attempt: TransportAttempt): void {
    if (this.readiness.handshakeComplete) return;
    const dtls = this.dtls;
    if (!dtls || !this.attempts.claimHandshakeWait(attempt)) return;

    if (dtls.readiness.handshakeComplete) {
      this.markHandshakeComplete(attempt);
      return;
    }
    void dtls.waitForHandshakeComplete().then(
      () => this.markHandshakeComplete(attempt),
      () => {
        // Terminal state is surfaced by the DTLS socket state bridge.
      },
    );
  }

  private markHandshakeComplete(attempt: TransportAttempt): void {
    if (!this.isCurrentAttempt(attempt) || this.isTerminated()) return;
    this.readiness.reachHandshakeComplete();
  }

  private markWriteReady(attempt?: TransportAttempt): void {
    const current = attempt ?? this.attempts.current;
    if (!current || !this.isCurrentAttempt(current)) return;
    this.readiness.reachWriteReady(() => {
      this.spedTransport?.markApplicationWriteReady();
      this.ensureEarlySrtpKeys();
      this.updateSrtpPermissions();
    });
  }

  private ensureEarlySrtpKeys(): void {
    if (this.srtpProfiles.length > 0 && this.isEarlyServerOutboundReady()) {
      this.installSrtpKeys();
    }
  }

  /** Options every DTLS socket of this transport shares. */
  private dtlsSocketOptions(addressValidation: AddressValidation) {
    const association = this.associationNumber;
    if (this.hpkeKeys) return this.hpkeSocketOptions(addressValidation);
    return {
      // ML-DSA-44 from both sides; an ECDSA / RSA peer fails the handshake
      signatureSchemes: usesMlDsaCertificate(this.config.experimentalPeerAuthentication)
        ? [SignatureScheme13.mldsa44]
        : undefined,
      cert: this.localCertificate?.certPem,
      key: this.localCertificate?.privateKey,
      signatureHash: this.localCertificate?.signatureHash,
      srtpProfiles: this.srtpProfiles,
      extendedMasterSecret: true,
      // The association owns version selection. SPED carries the 1.3
      // candidate while a negotiated 1.2 candidate commits to direct DTLS.
      protocolVersions: this.config.protocolVersions,
      peerIdentityMode: "authenticated-single-peer" as const,
      handshakeValidation: this.config.handshakeValidation,
      maxEarlyAppDataRecords: this.config.maxEarlyAppDataRecords,
      maxEarlyAppDataBytes: this.config.maxEarlyAppDataBytes,
      namedGroups: dtlsKeyExchangeNamedGroups(this.config.keyExchange),
      cipherSuites: this.config.cipherSuites,
      isX25519MLKEM768Supported: this.config.isX25519MLKEM768Supported,
      addressValidation,
      verifyRemoteCertificate: (certificate: Buffer) => {
        if (association !== this.associationNumber) {
          throw new AssociationReplacedError();
        }
        try {
          verifyRemoteCertificateFingerprint(
            this.remoteParameters?.fingerprints,
            certificate,
          );
          return true;
        } catch (error) {
          const reason =
            error instanceof Error &&
            error.message === "remote certificate fingerprint mismatch"
              ? new FingerprintMismatchError()
              : error;
          // A connected transport only rejects a peer-restart handshake,
          // which never fails this transport.
          if (this.state !== "connected") this.lastError = toError(reason);
          throw reason;
        }
      },
    };
  }

  /**
   * SDP HPKE: DTLS 1.3 with the exported PSK, no certificate in either
   * direction and no use_srtp. A peer without the PSK fails the handshake.
   */
  private hpkeSocketOptions(addressValidation: AddressValidation) {
    return {
      externalPsk: this.hpkeKeys!.psk,
      protocolVersions: [DtlsVersion.V1_3],
      peerIdentityMode: "authenticated-single-peer" as const,
      maxEarlyAppDataRecords: this.config.maxEarlyAppDataRecords,
      maxEarlyAppDataBytes: this.config.maxEarlyAppDataBytes,
      namedGroups: dtlsKeyExchangeNamedGroups(this.config.keyExchange),
      isX25519MLKEM768Supported: this.config.isX25519MLKEM768Supported,
      addressValidation,
    };
  }

  /**
   * The direct (non-SPED) handshake: the client sends its ClientHello at once,
   * the server handles the ClientHello held before its socket existed.
   * @see tests/issue/926.test.ts "issue 926: the first ClientHello is not lost when the DTLS server starts late"
   * @see tests/issue/926.test.ts "the DTLS client sends its ClientHello without waiting for a timer"
   */
  private startSerial(addressValidation: AddressValidation) {
    return new Promise<void>((resolve, reject) => {
      const transport = createIceTransport(this.iceTransport.connection, {
        acceptPreviousSelectedPair: this.associationNumber === 0,
      });
      this.directCarrier = transport;
      this.abandonSocketStart = () => reject(new AssociationReplacedError());
      const options = {
        ...this.dtlsSocketOptions(addressValidation),
        transport,
      };
      const keyShareGroups = dtlsDirectKeyShareGroups(
        this.config.keyExchange,
        this.config.hybridKeyShares,
      );
      const dtls =
        this.role === "server"
          ? new DtlsServer({
              ...options,
              certificateRequest: !this.usesHpke,
            })
          : new DtlsClient(
              keyShareGroups ? { ...options, keyShareGroups } : options,
            );
      this.dtls = dtls;
      this.bindDtlsSocketEvents(resolve, reject);

      if (dtls instanceof DtlsClient) {
        this.earlyClientHello.close();
        dtls.connect().catch((error) => {
          if (this.dtls !== dtls) return;
          this.failStart(error, reject);
        });
        return;
      }
      const connection = this.iceTransport.connection as Connection;
      this.earlyClientHello.drain(
        this.liveIceGeneration,
        (pair) => connection.checkList.includes(pair),
        (ctx) => transport.injectEarlyDatagram(ctx),
      );
    });
  }

  /**
   * A start of a replaced SPED association neither resolves nor fails the new one.
   * @see tests/issue/927.test.ts "a SPED handover while the first handshake runs: the replaced client's late connect() failure does not fail the new association"
   */
  private startWithSped(addressValidation: AddressValidation) {
    this.earlyClientHello.close();
    const association = this.associationNumber;
    const replaced = () => association !== this.associationNumber;
    return new Promise<void>((resolve, reject) => {
      this.abandonSocketStart = () => reject(new AssociationReplacedError());
      this.runSped(addressValidation, replaced).then(resolve, reject);
    });
  }

  private runSped(
    addressValidation: AddressValidation,
    replaced: () => boolean,
  ) {
    return runSpedHandshake({
      connection: this.iceTransport.connection as Connection,
      allowsEarlyServerData: () => this.allowsEarlyServerData,
      sendsBeforeNomination: () =>
        this.config.warp?.sendBeforeNomination === true,
      state: () => this.state,
      adoptSpedTransport: (transport) => {
        this.spedTransport = transport;
      },
      createSocket: (transport, carrier, resolve, reject) => {
        const options = {
          ...this.dtlsSocketOptions(addressValidation),
          transport,
          handshakeCarrier: carrier,
        };
        const keyShareGroups = dtlsSpedKeyShareGroups(
          this.config.keyExchange,
          this.iceTransport.remoteIceOptions,
          this.config.hybridKeyShares,
        );
        const socket =
          this.role === "server"
            ? createDtlsServerInternal({ ...options, certificateRequest: true })
            : createDtlsClientInternal(
                keyShareGroups ? { ...options, keyShareGroups } : options,
              );
        this.dtls = socket;
        this.bindDtlsSocketEvents(resolve, reject);
        return socket;
      },
      failStart: (error, reject) => {
        if (replaced()) {
          log("replaced association's SPED connect failed", error);
          return;
        }
        this.failStart(error, reject);
      },
      resetForGeneration: (generation) => this.resetSpedGeneration(generation),
      abandonEarlyApplication: (revoke) => this.abandonEarlyApplication(revoke),
      endEarlyServerMode: () => {
        this.earlyModeDisabled = true;
      },
      markWriteReady: () => this.markWriteReady(),
    });
  }

  /** connect() of the DTLS client failed: the start fails with `error`. */
  private failStart(error: Error, reject: (error: Error) => void): void {
    // stop()/close() 後の遅延失敗で closed を failed へ上書きしない。
    if (this.isTerminated()) return;
    // ICE restart で attempt を付け替えても DTLS socket は同じで、
    // connect() をやり直す経路はない。失敗を捨てると start() が
    // 終わらないため、attempt に関係なく現在の失敗として扱う。
    this.lastError = error;
    this.fail(error);
    this.abortSpedSession();
    log("dtls connect failed", error);
    reject(error);
  }

  private bindDtlsSocketEvents(
    resolve: () => void,
    reject: (error: Error) => void,
  ) {
    const socket = this.dtls;
    if (!socket) {
      return;
    }
    const replaced = () => this.dtls !== socket;
    // engine RX queue の stale 実行を世代で遮断する (ICE restart race)。
    // 対象は世代ごとに注入される SPED carrier だけ。非 SPED では restart を
    // またいでも同じ DTLS association の datagram なので遮断しない (warp と同じ)。
    if (this.sped) {
      socket.setExpectedRxGeneration(() => this.liveIceGeneration);
    }
    socket.onData.subscribe((buf) => {
      if (replaced()) return;
      if (this.dropForDebug("inbound")) return;
      // restart 後に engine queue から遅延配送された旧世代 data は gate に入れない。
      if (!this.isFreshApplicationReceive()) return;
      this.applicationGate.receive(buf);
    });
    // close_notify from the peer, also during the handshake: closed (with
    // statechange, the peer caused it; W3C RTCDtlsTransportState "closed").
    // close_notify is not a fatal alert, so neither failed nor an error
    // event. closed / failed are final.
    socket.onClose.subscribe(() => {
      if (replaced()) return;
      // 全 close 経路で送信許可を解除し、close 後の SRTP/SRTCP 送信を防ぐ。
      this.srtpAccess.revoke();
      if (this.isTerminated()) return;
      if (this.state === "connecting") {
        this.abortSpedSession();
        this.discardUnauthenticatedData();
      }
      if (this.state !== "failed") {
        log("dtls closed by the peer");
        this.setState("closed");
      }
      // Settle start() on a close: it returns with the transport closed
      // (transport activation then ends a connection attempt that never
      // connected as failed). A failure rejects through onError instead.
      resolve();
    });
    socket.onConnect.once(resolve);
    // The association switched to new keys on the same transport: the peer
    // restarted its DTLS 1.2 association (server, RFC 6347 §4.2.8, certificate
    // already checked against a=fingerprint by verifyRemoteCertificate), or a
    // local renegotiation() connected again.
    socket.onPeerRestart.subscribe(() => {
      if (replaced()) return;
      this.rekeyAssociation();
    });
    // A connect while already connected is the local renegotiation()
    // (DtlsClient restarting its association, tests/transport/dtlsPeerRestart.test.ts).
    socket.onConnect.subscribe(() => {
      if (replaced()) return;
      if (this.state === "connected") this.rekeyAssociation();
    });
    // Reflect the core's write readiness (DTLS 1.3 server: after its own
    // Finished) as soon as it exists, independent of SCTP. Media-only early
    // server sends depend on it; the permission itself is still decided by
    // updateSrtpPermissions() (peer authentication or the early-server policy).
    this.waitForWriteReady().catch((error) => {
      // close / failure is reported by the handshake path above.
      log("core write readiness not reached", error);
    });
    socket.onError.once((error) => {
      if (replaced()) return;
      if (!(this.lastError instanceof FingerprintMismatchError)) {
        this.lastError =
          error instanceof DtlsAlertError &&
          error.source === "local" &&
          error.reason instanceof Error
            ? error.reason
            : error;
      }
      this.fail(error);
      this.abortSpedSession();
      this.discardUnauthenticatedData();
      log("dtls failed", error);
      // A local certificate rejection rejects with the verifier's error
      // (e.g. "remote certificate fingerprint mismatch").
      reject(
        error instanceof DtlsAlertError &&
          error.source === "local" &&
          error.reason instanceof Error
          ? error.reason
          : error,
      );
    });
  }

  /** closed / failed are terminal and produce one isolated DTLS error event. */
  private fail(error: unknown): void {
    if (this.isTerminated()) return;
    this.srtpAccess.revoke();
    this.setState("failed");
    const rtcError =
      error instanceof RTCError
        ? error
        : // A fingerprint mismatch found after the handshake is fingerprint-failure.
          // Test: tests/issue/927.test.ts "with SPED a new association whose certificate does not match the description fails with fingerprint-failure"
          this.lastError instanceof FingerprintMismatchError
          ? certificateVerificationError(this.lastError)
          : error instanceof DtlsAlertError &&
              error.source === "local" &&
              error.reason instanceof FingerprintMismatchError
            ? certificateVerificationError(error.reason)
            : error instanceof DtlsAlertError
              ? new RTCError(
                  {
                    errorDetail: "dtls-failure",
                    ...(error.source === "remote"
                      ? { receivedAlert: error.description }
                      : { sentAlert: error.description }),
                  },
                  error.message,
                )
              : new RTCError({ errorDetail: "dtls-failure" }, String(error));
    const event: RTCDtlsTransportErrorEvent = {
      type: "error",
      error: rtcError,
    };
    this.notifySafely("onerror", () => this.onerror?.(event));
    this.events.emitIsolated(
      (listenerError) => log("error listener failed", listenerError),
      "error",
      event,
    );
  }

  private abortSpedSession() {
    const ice = this.iceTransport.connection as Connection;
    getConnectionSpedRuntime(ice)?.abort();
  }

  /**
   * Gives the new association a fresh SPED session.
   * @see tests/issue/927.test.ts "$direction handover with SPED: a new SPED association connects, both DataChannels close, and the old peer gets close_notify"
   */
  private replaceSpedSession() {
    const ice = this.iceTransport.connection as Connection;
    this.abortSpedSession();
    setConnectionSpedRuntime(ice, undefined);
    prepareConnectionSped(ice);
  }

  /** Drop every application / media record held for authentication, for good. */
  private releasePreAuthData(): void {
    this.applicationGate.abort();
    this.mediaQueue.close();
  }

  /** {@link releasePreAuthData}, unless the peer was already authenticated. */
  private discardUnauthenticatedData(): void {
    if (this.readiness.peerAuthenticated) return;
    this.releasePreAuthData();
  }

  /**
   * engine から届いた application data を gate へ入れてよいか判定する。
   * connecting 中の旧 attempt 由来や close/failed 後の遅延配送を遮断する。
   * connected 中の answerer restart はここで attempt を付け替えて継続する。
   */
  private isFreshApplicationReceive(): boolean {
    if (this.isTerminated()) return false;
    const generation = this.liveIceGeneration;
    const current = this.attempts.current;
    if (this.state === "connected") {
      if (!current) return false;
      if (generation !== current.iceGeneration) {
        this.syncConnectedAttempt();
        const synced = this.attempts.current;
        return !!synced && generation === synced.iceGeneration;
      }
      return true;
    }
    if (!current) return true;
    return generation === current.iceGeneration;
  }

  /**
   * Reports a certificate that does not match as FingerprintMismatchError (fingerprint-failure).
   * @see tests/issue/927.test.ts "a new association whose certificate does not match the description fails without returning to the old one"
   */
  private verifyRemoteCertificateFingerprint() {
    if (this.hpkeKeys) {
      if (this.dtls?.peerAuthentication?.type !== "external-psk") {
        throw new Error("the DTLS peer did not prove the SDP HPKE PSK");
      }
      return;
    }
    try {
      verifyRemoteCertificateFingerprint(
        this.remoteParameters?.fingerprints,
        this.dtls?.remoteCertificate,
      );
    } catch (error) {
      throw error instanceof Error &&
        error.message === "remote certificate fingerprint mismatch"
        ? new FingerprintMismatchError()
        : error;
    }
  }

  updateSrtpSession() {
    this.installSrtpKeys();
  }

  /**
   * Re-key SRTP / SRTCP for the association the DTLS socket switched to.
   * @see tests/transport/dtlsPeerRestart.test.ts "media and DataChannel recover after the DTLS client restarts its association on the same ICE pair"
   */
  private rekeyAssociation() {
    if (this.isTerminated() || !this.dtls || this.hpkeKeys) return;
    log("dtls association restarted: re-key SRTP");
    try {
      const sessions = this.srtpAccess.reinstallKeys(this.dtls);
      if (!sessions) return;
      this.srtp = sessions.srtp;
      this.srtcp = sessions.srtcp;
      this.updateSrtpPermissions();
    } catch (error) {
      // The new association has no SRTP keys (e.g. the restarted peer did not
      // offer use_srtp): media cannot flow any more, so fail the transport
      // instead of staying "connected" with revoked media permissions.
      log("dtls association restarted without SRTP keys", error);
      this.failAuthenticatedTransport(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  private installSrtpKeys() {
    // SDP HPKE: SRTP keys never come from DTLS
    if (this.srtpAccess.keysInstalled || this.hpkeKeys) return;
    if (!this.dtls) throw new Error();
    const { srtp, srtcp } = this.srtpAccess.installKeys(this.dtls);
    this.srtp = srtp;
    this.srtcp = srtcp;
  }

  startSrtp() {
    this.srtpStarted = true;
    this.installSrtpKeys();
    this.updateSrtpPermissions();
  }

  /** Key availability never grants media access by itself. */
  private updateSrtpPermissions() {
    this.srtpAccess.update({
      // SDP HPKE: only the peer of the offer / answer has the SRTP keys
      peerAuthenticated:
        this.readiness.peerAuthenticated ||
        (this.usesHpke && !this.isTerminated()),
      earlyServerWriteAllowed: this.isEarlyServerOutboundReady(),
    });
  }

  /**
   * ICE datagram 受信層の media 処理。購読は constructor 時に開始済みのため、
   * DTLS `start()` 前に届いた early RTP/RTCP もここで保持する。認証前の到着
   * は encrypted のまま buffer/drop し、復号・配送は fingerprint 認証後だけ。
   */
  private onIceDatagram(ctx: IceDatagramContext): void {
    if (this.dropForDebug("inbound")) return;

    // 旧 generation・close 後・未認証 pair の media は配送も buffer もしない。
    if (this.isTerminated()) return;
    if (this.holdEarlyClientHello(ctx)) return;
    this.syncConnectedAttempt();
    // A remote ICE restart only advances the generation: a handshake still
    // waiting for the peer adopts it here, so media of the new generation is
    // buffered (or counted as dropped) instead of being taken for stale. SDP
    // HPKE media does not wait for DTLS, so its transport adopts it too.
    // Test: tests/integrate/earlyMediaIceRestart.test.ts "RTP that arrives after an ICE restart and before DTLS connects is delivered ($restarts restarts)"
    // Test: tests/pbt/sdpHpkeMedia/sdpHpkeMediaProperty.test.ts "RTP arrives both ways whatever DTLS and ICE restarts do"
    if (
      (this.state === "connecting" || this.usesHpke) &&
      this.attempts.current
    ) {
      this.syncAttemptToIceGeneration();
    }
    // DTLS / SCTP datagrams also end the replaced association's hold on the
    // previous selected pair, so the flag is updated before the media check.
    // ICE restart 後も相手が新 pair へ移るまでは、旧世代の選択 pair の media を
    // 受け付ける (RFC 8445 §9)。DTLS の認証経路には使わない。
    // Media from the replaced association's previous pair is dropped.
    // Test: tests/issue/927.test.ts "after a handover, media the old peer still sends on the previous selected pair does not reach the new association"
    // Test: tests/issue/927.test.ts "after a handover with a DataChannel-only new peer and an ICE restart, RTP the new peer sends on the previous selected pair reaches a"
    const admission = admitIceMedia(ctx, {
      liveIceGeneration: this.liveIceGeneration,
      previousPairOfReplacedAssociation: this.previousPairOfReplacedAssociation,
    });
    this.previousPairOfReplacedAssociation =
      admission.previousPairOfReplacedAssociation;
    if (!admission.admitted) return;
    const data = ctx.bytes;
    const current = this.attempts.current;

    this.recordReceived(data.length);

    // SDP HPKE keys allow reading before start() issues the first attempt
    if (!this.srtpAccess.canRead || (!current && this.usesHpke)) {
      // handshake 開始前 (attempt 未発行) の pre-auth media は現世代に
      // 限り buffer し、配送は認証後の drain に委ねる。
      if (current && !this.isCurrentAttempt(current)) return;
      if (current && ctx.generation !== current.iceGeneration) return;
      this.mediaQueue.push(data);
      return;
    }

    // 配送は現 attempt のみに限定し、close/restart 後の旧 queue は扱わない。
    if (!current || !this.isCurrentAttempt(current)) return;
    if (ctx.generation !== current.iceGeneration) return;
    this.handleMediaPacket(data, current);
  }

  /**
   * @see tests/issue/926.test.ts "a ClientHello is held for role auto and server"
   * @see tests/issue/926.test.ts "a SPED transport holds no ClientHello"
   */
  private holdEarlyClientHello(ctx: IceDatagramContext): boolean {
    if (this.sped || this.dtls || this.role === "client") return false;
    return this.earlyClientHello.offer(ctx, this.liveIceGeneration);
  }

  /** @internal */
  earlyClientHelloSnapshot(): EarlyClientHelloSnapshot {
    return this.earlyClientHello.snapshot();
  }

  private handleMediaPacket(data: Buffer, attempt: TransportAttempt) {
    if (!this.canDeliverMedia(attempt)) return;
    if (isRtcp(data)) {
      const rtcpPackets = decryptRtcp(this.srtcp, data);
      if (!rtcpPackets) return;
      for (const rtcp of rtcpPackets) {
        // 1つの SRTCP datagram に複数 packet が含まれる場合も、先頭の
        // callback 内の close/restart/fingerprint failure を直ちに反映する。
        if (!this.canDeliverMedia(attempt)) return;
        try {
          this.onRtcp.execute(rtcp);
        } catch (error) {
          log("RTCP error", error);
        }
      }
    } else {
      const rtp = decryptRtp(this.srtp, data);
      if (!rtp) return;
      if (!this.canDeliverMedia(attempt)) return;
      try {
        this.onRtp.execute(rtp);
      } catch (error) {
        log("RTP error", error);
      }
    }
  }

  /** Deliver media queued before authentication while `attempt` stays current. */
  private drainMediaBuffer(attempt: TransportAttempt) {
    // 各要素配送前と配送後に attempt/state を再検証し、close/restart で中断する。
    this.mediaQueue.drain(
      (data) => this.handleMediaPacket(data, attempt),
      () => this.canDeliverMedia(attempt),
    );
  }

  private canDeliverMedia(attempt: TransportAttempt): boolean {
    return (
      this.srtpAccess.canRead &&
      !this.isTerminated() &&
      this.isCurrentAttempt(attempt)
    );
  }

  private isTerminated(): boolean {
    const state: DtlsState = this.state;
    return state === "closed" || state === "failed";
  }

  /**
   * answerer 側の ICE restart は DTLS への明示通知なしに generation だけが
   * 進む。認証済み association は維持し、新 generation へ attempt を付け替える。
   * queue 破棄を伴わないため SPED でも共通に扱える。
   */
  private syncConnectedAttempt(): void {
    const current = this.attempts.current;
    if (this.state !== "connected" || !current) return;
    const generation = this.liveIceGeneration;
    if (generation !== current.iceGeneration) {
      this.rebindConnectedAttempt(this.attempts.begin(generation));
    }
  }

  /** `config.debug` packet loss simulation for `direction`. */
  private dropForDebug(direction: "inbound" | "outbound"): boolean {
    const loss =
      direction === "inbound"
        ? this.config.debug?.inboundPacketLoss
        : this.config.debug?.outboundPacketLoss;
    return !!loss && loss / 100 < Math.random();
  }

  /**
   * Record that WARP early server output left before the peer was authenticated
   * (stats). SRTP under SDP HPKE keys is not: its peer is authenticated.
   */
  private noteEarlyServerSend(): void {
    if (this.usesHpke || this.readiness.peerAuthenticated) return;
    this.earlyServerSendUsed = true;
  }

  private recordSent(size: number): void {
    this.bytesSent += size;
    this.packetsSent++;
  }

  private recordReceived(size: number): void {
    this.bytesReceived += size;
    this.packetsReceived++;
  }

  readonly sendData = (data: Buffer): Promise<void> => {
    if (this.dropForDebug("outbound")) return Promise.resolve();

    if (!this.dtls) {
      return Promise.reject(new Error("dtls not established"));
    }
    if (
      !this.readiness.peerAuthenticated &&
      !this.isEarlyServerOutboundReady()
    ) {
      return Promise.reject(
        new SCTPSendPermissionRevokedError("DTLS peer is not authenticated"),
      );
    }
    this.noteEarlyServerSend();
    return this.dtls.send(data);
  };

  /**
   * Allocate the next transport-wide sequence at send time.
   * Call immediately before DTLS/ICE enqueue so BUNDLE senders cannot
   * reserve a TSN then wait in a per-sender pacer.
   */
  allocateTransportWideSequence(): { wire: number; extended: number } {
    const wireNow = this.transportSequenceNumber & 0xffff;
    if ((this.transportSequenceNumberExtended & 0xffff) !== wireNow) {
      const gen = Math.floor(this.transportSequenceNumberExtended / 0x10000);
      this.transportSequenceNumberExtended = gen * 0x10000 + wireNow;
    }
    this.transportSequenceNumberExtended += 1;
    this.transportSequenceNumber =
      this.transportSequenceNumberExtended & 0xffff;
    return {
      wire: this.transportSequenceNumber,
      extended: this.transportSequenceNumberExtended,
    };
  }

  /**
   * Encrypt RTP and enqueue on ICE. Returns on-wire size.
   * Send-time metadata: {@link sendRtpWithMeta}.
   */
  async sendRtp(payload: Buffer, header: RtpHeader): Promise<number> {
    const { size } = await this.sendRtpWithMeta(payload, header);
    return size;
  }

  /**
   * Encrypt RTP and enqueue on ICE, capturing the clock immediately before
   * the ICE write (RFC 8888). Prefer {@link sendRtp} unless send time is needed.
   *
   * Nothing is sent once the transport is `closed` / `failed` (close_notify
   * or a fatal alert, `stop()`): ICE may still be up, but the DTLS
   * association that keyed SRTP has ended. The size is then 0.
   */
  sendRtpWithMeta(
    payload: Buffer,
    header: RtpHeader,
  ): Promise<DtlsSendRtpResult> {
    // Not an async function: its frame would be allocated for every packet.
    return Promise.resolve(this.writeRtp(payload, header));
  }

  private writeRtp(
    payload: Buffer,
    header: RtpHeader,
  ): DtlsSendRtpResult | Promise<DtlsSendRtpResult> {
    if (this.isFinalState) {
      log("drop RTP on a", this.state, "transport");
      return { size: 0, sendingAtMs: milliTime() };
    }
    const failed = (error: unknown) => {
      log("failed to send", error);
      return { size: 0, sendingAtMs: milliTime() };
    };
    try {
      if (this.isTerminated() || !this.srtpAccess.canWrite) {
        return { size: 0, sendingAtMs: milliTime() };
      }
      this.noteEarlyServerSend();
      const enc = this.srtp.encrypt(payload, header);

      if (this.dropForDebug("outbound")) {
        return { size: enc.length, sendingAtMs: milliTime() };
      }

      const sendingAtMs = milliTime();
      const sending = this.sendProtectedMedia(enc);
      // 実際の wire 送信が成功した後だけ統計を更新する。SPED の early
      // path は authenticated pair 待ちで reject することがある。
      if (isImmediateUdpSend(sending)) {
        this.recordSent(enc.length);
        return { size: enc.length, sendingAtMs };
      }
      const { length } = enc;
      return sending
        .then(() => {
          this.recordSent(length);
          return { size: length, sendingAtMs };
        })
        .catch(failed);
    } catch (error) {
      return failed(error);
    }
  }

  async sendRtcp(packets: RtcpPacket[]): Promise<number> {
    if (this.isTerminated() || !this.srtpAccess.canWrite) return 0;
    this.noteEarlyServerSend();
    const payload = Buffer.concat(
      packets.map((packet) =>
        packet.type === RtcpTransportLayerFeedback.type
          ? (packet as RtcpTransportLayerFeedback).serialize(twccLog)
          : packet.serialize(),
      ),
    );
    const enc = this.srtcp.encrypt(payload);

    if (this.dropForDebug("outbound")) {
      return enc.length;
    }

    try {
      await this.sendProtectedMedia(enc);
      // 実際の wire 送信が成功した後だけ統計を更新する。
      this.recordSent(enc.length);
      return enc.length;
    } catch (error) {
      log("failed to send RTCP", error);
      return 0;
    }
  }

  private sendProtectedMedia(data: Buffer): Promise<void> {
    if (this.spedTransport) {
      // メディア統計は実 wire 送信後に更新するため、nomination/consent
      // 前はキューが実際に flush されるまで待機する。
      return this.spedTransport.sendMediaAndWait(data);
    }
    // Connection.send() intentionally keeps its compatibility no-op contract
    // when ICE consent is unavailable. Media must not turn that no-op into a
    // successful SRTP send or a misleading transport statistic.
    if (!this.iceTransport.connection.canSendApplicationData()) {
      return Promise.reject(new Error("ICE application path is not ready"));
    }
    return this.iceTransport.connection.send(data);
  }

  /**
   * The DTLS socket throws if the association is torn down, so skip the
   * getter unless this transport is connected. Unexpected throws while
   * connected are left to propagate.
   * @see tests/issue/927.dtls.test.ts "getRemoteCertificates is empty until the transport is connected"
   */
  private currentRemoteCertificate() {
    if (!this.dtls || this.state !== "connected") {
      return;
    }
    return this.dtls.remoteCertificate;
  }
  /**
   * Change the state and notify. Each notification is isolated: an
   * exception thrown by a listener is logged and never interrupts the
   * caller (stop() cleanup, settling start(), failing the transport).
   */
  private setState(state: DtlsState, emitEvent = true) {
    if (this.isFinalState) return;
    if (state != this.state) {
      this.state = state;
      if (state === "failed" || state === "closed") {
        this.newAssociationAwaitingStart = false;
      }
      if (this.isFinalState) {
        this.earlyClientHello.close();
        if (this.hpkeKeys) destroyHpkeKeys(this.hpkeKeys);
      }
      // Per subscriber: an application subscriber registered before the
      // internal ones (SCTP closing its association, connectionState) must
      // not stop them by throwing.
      this.onStateChange.executeIsolated(
        (error) => log("onStateChange listener failed", error),
        state,
      );
      if (emitEvent) {
        this.notifySafely("onstatechange", () => this.onstatechange?.());
        this.events.emitIsolated(
          (error) => log("statechange listener failed", error),
          "statechange",
        );
      }
    }
  }

  private notifySafely(name: string, notify: () => void) {
    notifySafely(log, name, notify);
  }

  /**
   * @internal
   * The synchronous part of {@link RTCDtlsTransport.stop}: `closed` without
   * statechange (W3C webrtc-pc `close()`), and a start() still waiting for
   * the handshake settles. `RTCPeerConnection.close()` calls it before its
   * first await; the alert and the ICE / socket teardown follow in stop().
   */
  markClosed() {
    this.setState("closed", false);
    // A start() still waiting for the handshake returns here; the caller
    // sees the transport closed (it never connected).
    this.settleStart?.();
  }

  private stopPromise?: Promise<void>;

  /** Resolves once ICE has stopped; concurrent callers share one stop. */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    // Publish the shared promise before runStop() notifies "closed": a
    // subscriber that re-enters stop() must get this same promise.
    let settle!: (stopping: Promise<void>) => void;
    this.stopPromise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    settle(this.runStop());
    return this.stopPromise;
  }

  /**
   * 1. closed, synchronously and without statechange (W3C webrtc-pc
   *    `close()`).
   * 2. close_notify to the peer (RFC 5246 §7.2.1), encrypted once the
   *    handshake reached epoch 1, plaintext while it is still at epoch 0. It
   *    is awaited for at most {@link DTLS_ALERT_SEND_TIMEOUT_MS}, so a dead
   *    ICE path cannot hold the close. Nothing is sent after a fatal alert,
   *    a received close_notify, or when ICE is already closed / failed.
   * 3. ICE stops (the alert must reach ICE before it closes).
   * 4. The DTLS socket closes, so a handshake still in flight stops
   *    retransmitting.
   *
   * Steps 3 and 4 and `onStopped` always run, even if an earlier step or a
   * listener threw, so the underlying transports never outlive stop().
   */
  private async runStop() {
    const dtls = this.dtls;
    try {
      this.markClosed();
      if (
        dtls &&
        !dtls.terminated &&
        !["closed", "failed"].includes(this.iceTransport.state)
      ) {
        await dtls.sendAlert(AlertLevel.warning, AlertDesc.CloseNotify, {
          timeoutMs: DTLS_ALERT_SEND_TIMEOUT_MS,
        });
      } else if (dtls?.terminated) {
        await dtls.alertFlushed();
      }
    } catch (error) {
      log("stop: close_notify step failed", error);
    }
    try {
      // 旧 attempt の callback・drain が再開しないよう ICE 停止前に無効化。
      this.attempts.invalidate();
      this.iceDatagramSubscription?.unSubscribe();
      this.iceDatagramSubscription = undefined;
      this.srtpAccess.revoke();
      this.releasePreAuthData();
      await this.iceTransport.stop();
    } catch (error) {
      log("stop: ice stop failed", error);
    }
    try {
      // SPED 購読は ICE 停止後に解除し、close_notify の送信を妨げない。
      const spedTransport = this.spedTransport;
      this.spedTransport = undefined;
      await spedTransport?.close();
    } catch (error) {
      log("stop: SPED close failed", error);
    }
    try {
      await dtls?.close();
    } catch (error) {
      log("stop: dtls close failed", error);
    }
    // Per subscriber: the owner releasing this transport must run.
    this.onStopped.executeIsolated((error) =>
      log("onStopped listener failed", error),
    );
    this.notifySafely("onStopped", () => this.onStopped.complete());
  }

  async getStats(timestamp = getStatsTimestamp()): Promise<RTCStats[]> {
    const { transportId, stats } = buildDtlsTransportStats(
      {
        id: this.id,
        state: this.state,
        role: this.role,
        iceTransport: this.iceTransport,
        dtls: this.dtls,
        hpkeSrtpProfile: this.hpkeKeys?.srtp?.profile,
        localCertificate: this.usesHpke ? undefined : this.localCertificate,
        remoteCertificate: this.currentRemoteCertificate(),
        remoteFingerprints: this.remoteParameters?.fingerprints,
        bytesSent: this.bytesSent,
        bytesReceived: this.bytesReceived,
        packetsSent: this.packetsSent,
        packetsReceived: this.packetsReceived,
        applicationQueue: this.applicationGate.snapshot(),
        mediaQueue: this.mediaQueue.snapshot(),
        handshakeStartedAt: this.readiness.handshakeStartedAt,
        peerAuthenticatedAt: this.readiness.peerAuthenticatedAt,
        earlyServerSendUsed: this.earlyServerSendUsed,
        preNominationSendUsed:
          this.spedTransport?.preNominationSendUsed ?? false,
      },
      timestamp,
    );

    // Get ICE stats
    const iceStats = await this.iceTransport.getStats(timestamp, transportId);
    stats.push(...iceStats);

    return stats;
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
