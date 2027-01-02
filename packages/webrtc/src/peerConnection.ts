import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "crypto";
import {
  clonePeerConfiguration,
  generateDefaultPeerConfig,
  type IceGatheringCompletion,
  mergePeerConfiguration,
  type PeerConfig,
  type RTCPeerConnectionConfig,
  resolveDataChannelBinaryType,
} from "./api/peerConfig";
import {
  type PeerConnectionEventHandlers,
  RTCDataChannelEvent,
  type RTCIceGatheringErrorEvent,
  RTCPeerConnectionIceErrorEvent,
  type RTCPeerConnectionIceEvent,
  RTCTrackEvent,
} from "./api/peerConnectionEvents";
import {
  assertDataChannelFieldLengths,
  type RTCDataChannel,
} from "./dataChannel";
import { createWebRtcDomException } from "./errors";
import { EventTarget, enumerate, notifySafely } from "./helper";
import { debug, Event } from "./imports/common";
import {
  type MediaStream,
  type MediaStreamTrack,
  type RTCRtpCodecParameters,
  type RTCRtpSender,
  type RTCRtpTransceiver,
  RtpRouter,
  TransceiverManager,
  type TransceiverOptions,
} from "./media";
import {
  buildStatsReport,
  generateStatsId,
  getStatsTimestamp,
  type RTCPeerConnectionStats,
  type RTCStats,
  type RTCStatsReport,
} from "./media/stats";
import { BundleTopology } from "./negotiation/bundleTopology";
import { DescriptionValidation } from "./negotiation/descriptionValidation";
import { IceRestartRequest } from "./negotiation/iceRestartRequest";
import { NegotiationNeeded } from "./negotiation/negotiationNeeded";
import { assertApplicableOfferModification } from "./negotiation/offerMunging";
import {
  normalizeCandidateUfrag,
  normalizeEmptyCandidateMid,
  RemoteCandidates,
} from "./negotiation/remoteCandidates";
import { RemoteMediaApplication } from "./negotiation/remoteMediaApplication";
import { TransportActivation } from "./negotiation/transportActivation";
import { NegotiationTransaction } from "./negotiationTransaction";
import { SctpTransportManager } from "./sctpManager";
import {
  descriptionIceOptions,
  type RTCSessionDescription,
  SessionDescription,
} from "./sdp";
import { type RTCSessionDescriptionInit, SDPManager } from "./sdpManager";
import { SecureTransportManager } from "./secureTransportManager";
import type { DtlsRole, RTCDtlsTransport } from "./transport/dtls";
import type {
  GatherUntil,
  IceCandidateErrorDetails,
  IceGathererState,
  RTCIceCandidate,
  RTCIceCandidateInit,
  RTCIceConnectionState,
  RTCIceTransport,
} from "./transport/ice";
import type { ConnectionState, Kind, RTCSignalingState } from "./types/domain";
import type { Callback, CallbackWithValue } from "./types/util";
import { andDirection } from "./utils";

export {
  type CompatibilityOption,
  type CompatibilityOptionValue,
  CompatibilityOptionValues,
} from "./api/compatibilityOptions";
export {
  type CertificateScope,
  CertificateScopeModes,
  type CompatibilityPreset,
  CompatibilityPresets,
  DataChannelBinaryTypeModes,
  type DataChannelBinaryTypeOption,
  type DebugConfig,
  type DeprecatedCertificateScope,
  DeprecatedCompatibilityValues,
  type DeprecatedKeyFrameRequestRouting,
  type DeprecatedMLineReuse,
  type DtlsHandshakeValidation,
  DtlsHandshakeValidationModes,
  defaultPeerConfig,
  findCodecByMimeType,
  type IceGatheringCompletion,
  IceGatheringCompletionModes,
  MLineReuseModes,
  type PeerConfig,
  type RTCBundlePolicy,
  type RTCConfiguration,
  type RTCIceServer,
  type RTCPeerConnectionConfig,
  type RTCRtcpMuxPolicy,
  type RTCSctpConfiguration,
  type TransceiverPairing,
  TransceiverPairingModes,
} from "./api/peerConfig";
export {
  RTCDataChannelEvent,
  type RTCDataChannelEventInit,
  type RTCIceGatheringErrorEvent,
  RTCPeerConnectionIceErrorEvent,
  type RTCPeerConnectionIceErrorEventInit,
  type RTCPeerConnectionIceEvent,
  RTCTrackEvent,
} from "./api/peerConnectionEvents";

const log = debug("werift:packages/webrtc/src/peerConnection.ts");

type GatheringServerOutcome = {
  reached: { transport: RTCIceTransport; generation: number }[];
  unreached: {
    transport: RTCIceTransport;
    generation: number;
    details: IceCandidateErrorDetails;
  }[];
};

/** A remote track the transceivers announced, before its `track` event. */
type TrackNotice = Parameters<TransceiverManager["onTrack"]["execute"]>[0];

/**
 * W3C compatibility notes kept near the public RTCPeerConnection surface so the
 * reviewable diff does not depend on external PR text.
 *
 * - `current/pending*Description`, `canTrickleIceCandidates`, `sctp`,
 *   `addIceCandidate(null)`, and `RTCConfiguration` round-trip behavior are
 *   implemented here and covered by `tests/wpt/peerConnectionApiCompatibility.test.ts`.
 * - `addIceCandidate()` also validates `sdpMid` / `sdpMLineIndex` /
 *   `usernameFragment` against the applied remote description and appends
 *   candidates or end-of-candidates markers to the corresponding m-section.
 *   An empty `sdpMid` with a numeric `sdpMLineIndex` (as Pion sends) is
 *   resolved by the index, as libwebrtc and Firefox do; the W3C steps reject it with
 *   OperationError. An empty `sdpMid` without an index is still rejected.
 *   The public API keeps werift's historical pre-SRD buffering behavior, while
 *   the WPT runner wraps the class to exercise strict spec rejection.
 * - `bundlePolicy: "balanced"` is accepted for input compatibility but is
 *   normalized to werift's `"max-compat"` behavior, so `getConfiguration()`
 *   returns the normalized value.
 * - `setLocalDescription()` keeps the historical `SessionDescription` return
 *   value for non-rollback calls, while `{ type: "rollback" }` resolves `void`
 *   to match the actual behavior without pretending to return a description.
 * - API reference markdown is regenerated with `cd packages/webrtc && npm run doc`.
 *   The generated output lives under `packages/webrtc/doc/`; compatibility
 *   notes remain here and in the package README so review context is visible
 *   even when generated docs are not committed in the same change.
 */
export class RTCPeerConnection extends EventTarget {
  readonly id = randomUUID().toString();
  readonly cname = randomUUID().toString();

  config: Required<PeerConfig> = generateDefaultPeerConfig();
  signalingState: RTCSignalingState = "stable";
  private readonly negotiationNeed = new NegotiationNeeded({
    signalingState: () => this.signalingState,
    isClosed: () => this.isClosed,
    invalidate: () => this.invalidateLastCreatedDescriptions(),
    fire: () => {
      this.onNegotiationneeded.execute();
      if (this.onnegotiationneeded) {
        this.onnegotiationneeded(new globalThis.Event("negotiationneeded"));
      }
      this.emit("negotiationneeded");
    },
  });
  private readonly iceRestartRequest = new IceRestartRequest();

  /** W3C [[NegotiationNeeded]]. */
  get negotiationneeded() {
    return this.negotiationNeed.flag;
  }
  set negotiationneeded(value: boolean) {
    this.negotiationNeed.flag = value;
  }
  /** A `restartIce()` request that no committed negotiation satisfied yet. */
  get needRestart() {
    return this.iceRestartRequest.requested;
  }
  set needRestart(value: boolean) {
    if (value) this.iceRestartRequest.requested = true;
    else this.iceRestartRequest.clear();
  }
  private readonly router = new RtpRouter();
  private readonly sdpManager: SDPManager;
  private readonly transceiverManager: TransceiverManager;
  private readonly sctpManager: SctpTransportManager;
  private readonly secureManager: SecureTransportManager;
  private readonly negotiation: NegotiationTransaction;
  private readonly topology: BundleTopology;
  private readonly remoteCandidates: RemoteCandidates;
  private readonly validator: DescriptionValidation;
  private readonly remoteMedia: RemoteMediaApplication;
  private readonly activation: TransportActivation;
  private isClosed = false;
  private dtlsTransportCreated = false;
  private applyingIceRestart = false;
  /**
   * The current gathering's STUN / TURN outcomes by URL, for the 701 of
   * `icecandidateerror` (see RTCPeerConnectionIceErrorEvent): the
   * transports that reached the server, and the 701s of the transports
   * that tried and did not, in order. Judged once when `iceGatheringState`
   * leaves "gathering" (fireUnreachableServerErrors) and cleared when it
   * enters "gathering".
   */
  /**
   * True while the 701s of the gathering that just ended are dispatched:
   * `iceGatheringState` still reads "gathering" for their handlers.
   */
  private firingGatheringErrors = false;
  private gatheringServerOutcomes = new Map<string, GatheringServerOutcome>();
  /**
   * @see tests/transport/iceGatheringCompletion.test.ts "a 701 held until the offer announced it fires then, after the gathering ended"
   * @see tests/transport/iceGatheringCompletion.test.ts "the server outcomes the 701 judgment keeps hold no closed transport"
   */
  private judgedServerOutcomes = new Map<
    string,
    GatheringServerOutcome & { fired: boolean }
  >();
  /**
   * The last operation of the chain: `done` when it finished, `applied` when
   * the description it applies is in place (setLocalDescription's gathering
   * wait comes after it). addIceCandidate only needs `applied`.
   */
  private descriptionTail: { done: Promise<void>; applied: Promise<void> } = {
    done: Promise.resolve(),
    applied: Promise.resolve(),
  };
  /**
   * The `track` events of the running setLocalDescription /
   * setRemoteDescription, held until the description and the signaling state
   * are updated (see holdTrackEvents).
   */
  private heldTrackEvents?: TrackNotice[];
  /** Marks the running operation's description as applied (see descriptionTail). */
  private markDescriptionApplied = () => {};
  private localGatheringCompletion: IceGatheringCompletion = "blocking";
  private applyingGatheringCompletion: IceGatheringCompletion | undefined;
  /**
   * @see tests/transport/iceGatheringCompletion.test.ts "blocking after a standard setLocalDescription() waits for the gathering still running"
   * @see tests/transport/iceGatheringCompletion.test.ts "a blocking transport that ends first does not end the candidates of a standard gathering"
   */
  private gatheringModes = new WeakMap<
    RTCIceTransport,
    IceGatheringCompletion
  >();
  /** @see tests/transport/iceGatheringCompletion.test.ts "with two transports end-of-candidates comes once, after the last candidate" */
  private endOfCandidatesPending = false;
  private lastCreatedAnswer?: RTCSessionDescription;
  /** Reusable by a parameterless setLocalDescription while still valid. */
  private lastCreatedOffer?: RTCSessionDescription;
  /**
   * W3C [[LastCreatedOffer]] and its generation record: the SDP of this
   * peer's latest createOffer and the transceiver each of its MIDs was
   * created for. Only createOffer replaces it; an explicit local offer is
   * applied against it (its SDP as created, or modified within what
   * assertApplicableOfferModification accepts). Applying the offer takes the MIDs from the SDP and this
   * record (never from state kept elsewhere); its ICE restart generations are
   * registered on the transports (see RTCIceTransport.localGenerationFor).
   */
  private createdOffer?: {
    readonly sdp: string;
    readonly transceiverByMid: ReadonlyMap<string, RTCRtpTransceiver>;
    /** The negotiation-needed changes the offer includes. */
    readonly changeSeq: number;
  };

  readonly iceGatheringStateChange = new Event<[IceGathererState]>();
  readonly iceConnectionStateChange = new Event<[RTCIceConnectionState]>();
  readonly signalingStateChange = new Event<[RTCSignalingState]>();
  readonly connectionStateChange = new Event<[ConnectionState]>();
  readonly onDataChannel = new Event<[RTCDataChannel]>();
  readonly onRemoteTransceiverAdded = new Event<[RTCRtpTransceiver]>();
  readonly onTransceiverAdded = new Event<[RTCRtpTransceiver]>();
  readonly onIceCandidate = new Event<[RTCIceCandidate | undefined]>();
  /**
   * `icecandidateerror` (see {@link RTCPeerConnectionIceErrorEvent}): the
   * same event object is passed here, to `onicecandidateerror` and to the
   * `icecandidateerror` listeners.
   */
  readonly onIceCandidateError = new Event<[RTCPeerConnectionIceErrorEvent]>({
    onListenerError: (error) =>
      log("onIceCandidateError subscriber threw", error),
  });
  /**
   * The gathering of one ICE transport reported an error (werift extension,
   * not W3C, so there is no `on<event>` property or `addEventListener` type;
   * see {@link RTCIceGatheringErrorEvent}). New reasons may be added.
   * @see packages/webrtc/tests/transport/iceGatheringError.test.ts「without STUN / TURN: gathering completes with end-of-candidates and both reasons are reported」
   * @see packages/webrtc/tests/transport/iceGatheringError.test.ts「an unreachable STUN server still gives only its 701 as icecandidateerror」
   * @see packages/webrtc/tests/transport/iceGatheringError.test.ts「without BUNDLE each transport reports its own errors」
   * @see packages/webrtc/tests/transport/iceGatheringError.test.ts「nothing is reported after close」
   * @see packages/webrtc/tests/transport/iceGatheringError.test.ts「a transport a rollback discards (pending only) reports nothing」
   */
  readonly onIceGatheringError = new Event<[RTCIceGatheringErrorEvent]>({
    onListenerError: (error) =>
      log("onIceGatheringError subscriber threw", error),
  });
  readonly onNegotiationneeded = new Event<[]>();
  readonly onTrack = new Event<[MediaStreamTrack]>();
  private readonly eventHandlers: PeerConnectionEventHandlers = {};

  get ondatachannel() {
    return this.eventHandlers.ondatachannel ?? null;
  }

  set ondatachannel(value: CallbackWithValue<RTCDataChannelEvent> | null) {
    this.eventHandlers.ondatachannel = value ?? undefined;
  }

  get onicecandidate() {
    return this.eventHandlers.onicecandidate ?? null;
  }

  set onicecandidate(value: CallbackWithValue<RTCPeerConnectionIceEvent> | null,) {
    this.eventHandlers.onicecandidate = value ?? undefined;
  }

  get onicecandidateerror() {
    return this.eventHandlers.onicecandidateerror ?? null;
  }

  set onicecandidateerror(value: CallbackWithValue<RTCPeerConnectionIceErrorEvent> | null,) {
    this.eventHandlers.onicecandidateerror = value ?? undefined;
  }

  get onicegatheringstatechange() {
    return this.eventHandlers.onicegatheringstatechange ?? null;
  }

  set onicegatheringstatechange(value: CallbackWithValue<any> | null) {
    this.eventHandlers.onicegatheringstatechange = value ?? undefined;
  }

  get onnegotiationneeded() {
    return this.eventHandlers.onnegotiationneeded ?? null;
  }

  set onnegotiationneeded(value: CallbackWithValue<any> | null) {
    this.eventHandlers.onnegotiationneeded = value ?? undefined;
  }

  get onsignalingstatechange() {
    return this.eventHandlers.onsignalingstatechange ?? null;
  }

  set onsignalingstatechange(value: CallbackWithValue<any> | null) {
    this.eventHandlers.onsignalingstatechange = value ?? undefined;
  }

  get ontrack() {
    return this.eventHandlers.ontrack ?? null;
  }

  set ontrack(value: CallbackWithValue<RTCTrackEvent> | null) {
    this.eventHandlers.ontrack = value ?? undefined;
  }

  get onconnectionstatechange() {
    return this.eventHandlers.onconnectionstatechange ?? null;
  }

  set onconnectionstatechange(value: Callback | null) {
    this.eventHandlers.onconnectionstatechange = value ?? undefined;
  }

  get oniceconnectionstatechange() {
    return this.eventHandlers.oniceconnectionstatechange ?? null;
  }

  set oniceconnectionstatechange(value: Callback | null) {
    this.eventHandlers.oniceconnectionstatechange = value ?? undefined;
  }

  constructor(config: RTCPeerConnectionConfig = {}) {
    super();

    this.setConfiguration(config);

    this.sdpManager = new SDPManager({
      cname: this.cname,
      bundlePolicy: this.config.bundlePolicy,
      mLineReuse: this.config.mLineReuse,
      bundleCandidates: this.config.bundleCandidates,
      iceRenomination: this.config.iceRenomination,
      iceOptionIce2: this.config.iceOptionIce2,
      iceOptionSped: () => this.config.sped === true,
    });
    this.transceiverManager = new TransceiverManager(
      this.cname,
      this.config,
      this.router,
    );
    this.transceiverManager.onTransceiverAdded.pipe(this.onTransceiverAdded);
    this.transceiverManager.onRemoteTransceiverAdded.pipe(
      this.onRemoteTransceiverAdded,
    );
    this.transceiverManager.onTrack.subscribe((notice) => {
      if (this.heldTrackEvents) {
        this.heldTrackEvents.push(notice);
      } else {
        this.dispatchTrackEvent(notice);
      }
    });
    this.transceiverManager.onNegotiationNeeded.subscribe(() =>
      this.needNegotiation(),
    );
    this.sctpManager = new SctpTransportManager({
      dataChannelBinaryType: () =>
        resolveDataChannelBinaryType(this.config.dataChannelBinaryType),
      startsNewDtlsAssociation: (transport) =>
        this.negotiation.startsNewDtlsAssociation(transport),
    });
    this.negotiation = new NegotiationTransaction(
      this.sdpManager,
      this.transceiverManager,
      this.router,
      this.sctpManager,
    );
    this.topology = new BundleTopology(
      this.sdpManager,
      this.transceiverManager,
      this.sctpManager,
      this.negotiation,
      () => this.findOrCreateTransport(true),
      () => this.isClosed,
    );
    this.remoteMedia = new RemoteMediaApplication(
      this.sdpManager,
      this.transceiverManager,
      this.sctpManager,
      this.router,
      this.negotiation,
      {
        createSctpTransport: () => this.createSctpTransport(),
        createTransport: () => this.findOrCreateTransport(),
        createOwnerTransport: () => this.createOwnerTransport(),
        onRemoteTransceiverAdded: (transceiver) =>
          this.onRemoteTransceiverAdded.execute(transceiver),
      },
      this.config.transceiverPairing,
    );
    this.validator = new DescriptionValidation(
      this.config,
      this.sdpManager,
      this.transceiverManager,
      this.sctpManager,
      this.negotiation,
      this.topology,
    );
    // Test: tests/issue/815.notification.test.ts "datachannel: later listeners run and the channel opens on both ends"
    this.sctpManager.onDataChannel.subscribe((channel) => {
      const onError = (error: unknown) =>
        log("datachannel listener failed", error);
      this.onDataChannel.executeIsolated(onError, channel);
      const event = new RTCDataChannelEvent("datachannel", { channel });
      notifySafely(log, "ondatachannel", () => this.ondatachannel?.(event));
      this.emitIsolated(onError, "datachannel", event);
    });
    this.secureManager = new SecureTransportManager({
      config: this.config,
      sctpManager: this.sctpManager,
      transceiverManager: this.transceiverManager,
      sdpManager: this.sdpManager,
    });
    this.remoteCandidates = new RemoteCandidates(
      this.sdpManager,
      this.secureManager,
      this.negotiation,
      this.topology,
      {
        signalingState: () => this.signalingState,
        hasRemoteDescription: () =>
          !!this.remoteDescription && !!this.sdpManager._remoteDescription,
      },
    );
    this.activation = new TransportActivation(
      this.sdpManager,
      this.secureManager,
      this.transceiverManager,
      this.sctpManager,
      this.negotiation,
      this.topology,
      {
        signalingState: () => this.signalingState,
        config: () => this.config,
        createTransport: () => this.findOrCreateTransport(),
      },
    );
    this.secureManager.iceGatheringStateChange.subscribe((state) => {
      // テスト: tests/transport/iceGatheringCompletion.test.ts "the 701s of the gathering come before its end-of-candidates"
      if (state === "gathering") {
        this.endOfCandidatesPending = false;
        this.gatheringServerOutcomes = new Map();
        this.judgedServerOutcomes = new Map();
      } else {
        this.fireUnreachableServerErrors();
      }
      // テスト: tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s while it gathers: end-of-candidates still comes once"
      const endsCandidates =
        state !== "gathering" &&
        this.endOfCandidatesPending &&
        this.everyGatheringEnded();
      if (endsCandidates) this.endOfCandidatesPending = false;
      // A closed connection fires no event (also when a handler of those
      // 701s closed it, or a transport closing mid-gathering ends it).
      if (this.isClosed) return;
      // テスト: tests/transport/iceGatheringCompletion.test.ts "a state-change handler that throws does not lose the end-of-candidates"
      this.iceGatheringStateChange.executeIsolated(
        (error) => log("iceGatheringStateChange listener failed", error),
        state,
      );
      notifySafely(log, "onicegatheringstatechange", () =>
        this.onicegatheringstatechange?.(
          new globalThis.Event("icegatheringstatechange"),
        ),
      );
      this.emitIsolated(
        (error) => log("icegatheringstatechange listener failed", error),
        "icegatheringstatechange",
      );
      // テスト: tests/transport/iceGatheringCompletion.test.ts "the state change comes before the end-of-candidates on every surface"
      // テスト: tests/transport/iceGatheringCompletion.test.ts "a state-change handler that closes the connection fires no end-of-candidates"
      if (endsCandidates && !this.isClosed && this.localDescription) {
        this.fireEndOfCandidates();
      }
    });
    // Each notification is isolated: an application listener that throws
    // must not stop the others nor what triggered it: applying a description,
    // or the transport state propagation (e.g. SCTP closing after a DTLS
    // failure).
    // Test: tests/transport/iceConnectionStateNegotiation.test.ts "iceconnectionstatechange listeners that throw do not stop applying an answer"
    this.secureManager.iceConnectionStateChange.subscribe((state) => {
      if (state === "closed") {
        this.close();
      }
      this.iceConnectionStateChange.executeIsolated(
        (error) => log("iceConnectionStateChange listener failed", error),
        state,
      );
      notifySafely(log, "oniceconnectionstatechange", () =>
        this.oniceconnectionstatechange?.(),
      );
      this.emitIsolated(
        (error) => log("iceconnectionstatechange listener failed", error),
        "iceconnectionstatechange",
      );
    });
    this.secureManager.connectionStateChange.subscribe((state) => {
      this.connectionStateChange.executeIsolated(
        (error) => log("connectionStateChange listener failed", error),
        state,
      );
      notifySafely(log, "onconnectionstatechange", () =>
        this.onconnectionstatechange?.(),
      );
      this.emitIsolated(
        (error) => log("connectionstatechange listener failed", error),
        "connectionstatechange",
      );
    });
    this.secureManager.onIceCandidate.subscribe((candidate) => {
      const iceCandidate = candidate ? candidate.toJSON() : undefined;
      this.onIceCandidate.execute(iceCandidate);
      const event: RTCPeerConnectionIceEvent = {
        type: "icecandidate",
        candidate: iceCandidate,
      };
      this.onicecandidate?.(event);
      this.emit("icecandidate", event);
    });
  }

  get connectionState() {
    return this.secureManager.connectionState;
  }
  get iceConnectionState() {
    return this.secureManager.iceConnectionState;
  }
  get iceGathererState() {
    return this.secureManager.iceGatheringState;
  }
  get iceGatheringState() {
    // The 701s of a gathering fire while it is still "gathering" (W3C): the
    // ended state shows only from its icegatheringstatechange on.
    if (this.firingGatheringErrors) return "gathering";
    return this.secureManager.iceGatheringState;
  }
  get dtlsTransports() {
    return this.secureManager.dtlsTransports;
  }
  get sctpTransport() {
    return this.sctpManager.sctpTransport;
  }
  get sctp() {
    return this.sctpTransport ?? null;
  }
  get sctpRemotePort() {
    return this.sctpManager.sctpRemotePort;
  }
  get iceTransports() {
    return this.secureManager.iceTransports;
  }

  /** @see tests/transport/iceGatheringCompletion.test.ts "the server outcomes the 701 judgment keeps hold no closed transport" */
  private forgetServerOutcomesOf(iceTransport: RTCIceTransport) {
    for (const outcomes of [
      this.gatheringServerOutcomes,
      this.judgedServerOutcomes,
    ]) {
      for (const outcome of outcomes.values()) {
        outcome.reached = outcome.reached.filter(
          (entry) => entry.transport !== iceTransport,
        );
        outcome.unreached = outcome.unreached.filter(
          (entry) => entry.transport !== iceTransport,
        );
      }
    }
  }

  /** The outcome record of `url` in the current gathering. */
  private gatheringServerOutcome(url: string) {
    let outcome = this.gatheringServerOutcomes.get(url);
    if (!outcome) {
      outcome = { reached: [], unreached: [] };
      this.gatheringServerOutcomes.set(url, outcome);
    }
    return outcome;
  }

  /**
   * Judge the gathering that just ended (W3C: a 701 means no host candidate
   * reached the server, once per URL per gathering): fire one 701 for each
   * URL some transport tried without reaching it and none reached. Only
   * transports still live count (not closed, not pending only), with the
   * ICE generation they had: one that left during the gathering, or whose
   * generation an ICE restart replaced, neither reached nor failed for it.
   * The event carries the first counted failure (its local address and
   * text). Stops as soon as the connection is closed (a handler may close
   * it).
   */
  private fireUnreachableServerErrors() {
    this.firingGatheringErrors = true;
    try {
      this.judgeUnreachableServers();
    } finally {
      this.firingGatheringErrors = false;
    }
  }

  private judgeUnreachableServers() {
    const outcomes = this.gatheringServerOutcomes;
    this.gatheringServerOutcomes = new Map();
    if (this.isClosed) return;
    // テスト: tests/transport/iceGatheringCompletion.test.ts "701 of a new BUNDLE owner transport"
    const live = new Set(
      [
        ...this.secureManager.iceTransports,
        ...this.negotiation.announcedPendingOnlyIceTransports(),
      ].filter(
        (transport) =>
          transport.state !== "closed" &&
          !this.negotiation.holdsGatheringEventsOf(transport.id),
      ),
    );
    const counts = (entry: {
      transport: RTCIceTransport;
      generation: number;
    }) =>
      live.has(entry.transport) &&
      entry.transport.connection.generation === entry.generation;
    for (const [url, { reached, unreached }] of outcomes) {
      const judged = this.judgedServerOutcomes.get(url) ?? {
        reached: [],
        unreached: [],
        fired: false,
      };
      judged.reached.push(...reached);
      judged.unreached.push(...unreached);
      this.judgedServerOutcomes.set(url, judged);
    }
    for (const url of outcomes.keys()) {
      // A handler of an earlier 701 may have closed the connection: a
      // closed connection fires nothing more.
      if (this.isClosed) return;
      const judged = this.judgedServerOutcomes.get(url)!;
      if (judged.fired) continue;
      if (judged.reached.some(counts)) continue;
      const first = judged.unreached.find(counts);
      if (!first) continue;
      judged.fired = true;
      this.dispatchIceCandidateError(first.details);
    }
  }

  /**
   * @see tests/transport/iceGatheringCompletion.test.ts "a 701 held until the offer announced it fires then, after the gathering ended"
   * @see tests/transport/iceGatheringCompletion.test.ts "%s: the events it had before its offer was applied are reported: %s"
   */
  private announceHeldGatheringEvents(held: (() => void)[]) {
    if (held.length === 0) return;
    for (const replay of held) replay();
    if (this.secureManager.iceGatheringState !== "gathering") {
      this.fireUnreachableServerErrors();
    }
  }

  /**
   * Dispatch an `icecandidateerror` to `onIceCandidateError`,
   * `onicecandidateerror` and the listeners, in that order, with one event
   * object. A handler calling `stopImmediatePropagation()` stops the ones
   * after it (also the later subscribers of onIceCandidateError); a
   * listener removed during the dispatch is not called, one added during it
   * is not called this time.
   */
  private dispatchIceCandidateError(details: IceCandidateErrorDetails) {
    const event = new RTCPeerConnectionIceErrorEvent(
      "icecandidateerror",
      details,
    );
    // Not dispatched through a native EventTarget, so set what a listener
    // sees of the dispatch itself (W3C DOM: target, currentTarget, phase).
    const setDispatchState = (currentTarget: unknown, eventPhase: number) => {
      for (const [key, value] of Object.entries({
        target: this,
        currentTarget,
        eventPhase,
      })) {
        // Allowed monkey-patch (root AGENTS.md): DOM Event dispatch state.
        Object.defineProperty(event, key, {
          value,
          configurable: true,
          enumerable: false,
        });
      }
    };
    setDispatchState(this, 2);
    // Fired by the connection (the user agent), not constructed by the
    // application: a trusted event (W3C DOM `isTrusted`).
    // Allowed monkey-patch (root AGENTS.md): DOM Event `isTrusted`.
    Object.defineProperty(event, "isTrusted", {
      value: true,
      enumerable: true,
    });
    // stopImmediatePropagation() stops the listeners after the caller (W3C
    // DOM), in the order below.
    let stopped = false;
    const stopImmediatePropagation = event.stopImmediatePropagation.bind(event);
    // Allowed monkey-patch (root AGENTS.md): DOM stopImmediatePropagation().
    Object.defineProperty(event, "stopImmediatePropagation", {
      value: () => {
        stopped = true;
        stopImmediatePropagation();
      },
      configurable: true,
      enumerable: false,
      writable: true,
    });
    const onError = (error: unknown) =>
      log("icecandidateerror handler threw", error);
    // The listeners when the dispatch starts (W3C DOM): one added meanwhile
    // is not called this time.
    const listeners = this.rawListeners("icecandidateerror");
    // One throwing handler must not hide the event from the others, and the
    // stop is checked before each one (also between the subscribers of
    // onIceCandidateError).
    this.onIceCandidateError.executeUntil(() => stopped, onError, event);
    if (!stopped) {
      try {
        this.onicecandidateerror?.(event);
      } catch (error) {
        onError(error);
      }
    }
    // EventEmitter stops at the first throwing listener: call each one.
    for (const listener of listeners) {
      if (stopped) break;
      // Removed meanwhile (removeEventListener): not called (W3C DOM).
      if (!this.rawListeners("icecandidateerror").includes(listener)) {
        continue;
      }
      try {
        listener.call(this, event);
      } catch (error) {
        onError(error);
      }
    }
    setDispatchState(null, 0);
  }

  get extIdUriMap() {
    return this.router.extIdUriMap;
  }
  get iceGeneration() {
    return this.iceTransports[0].connection.generation;
  }
  get localDescription() {
    return this.sdpManager.localDescription ?? null;
  }
  get currentLocalDescription() {
    return this.sdpManager.currentLocalDescription?.toJSON() ?? null;
  }
  get pendingLocalDescription() {
    return this.sdpManager.pendingLocalDescription?.toJSON() ?? null;
  }
  get remoteDescription() {
    return this.sdpManager.remoteDescription ?? null;
  }
  get currentRemoteDescription() {
    return this.sdpManager.currentRemoteDescription?.toJSON() ?? null;
  }
  get pendingRemoteDescription() {
    return this.sdpManager.pendingRemoteDescription?.toJSON() ?? null;
  }
  get canTrickleIceCandidates() {
    const remoteDescription = this.sdpManager._remoteDescription;
    if (!remoteDescription) {
      return null;
    }
    return descriptionIceOptions(remoteDescription).includes("trickle");
  }
  /**
   * Whether the remote description declares the `ice2` ice-option (an
   * RFC 8445 agent, RFC 8839 §5.6), or null without a remote description.
   * Informational: werift runs the RFC 8445 procedures either way.
   */
  get remoteIceOptionIce2() {
    const remoteDescription = this.sdpManager._remoteDescription;
    if (!remoteDescription) {
      return null;
    }
    return descriptionIceOptions(remoteDescription).includes("ice2");
  }
  get remoteIsBundled() {
    return this.sdpManager.remoteIsBundled;
  }
  /**@private */
  get _localDescription() {
    return this.sdpManager._localDescription;
  }
  /**@private */
  get _remoteDescription() {
    return this.sdpManager._remoteDescription;
  }

  getTransceivers() {
    return this.transceiverManager.getTransceivers();
  }

  getSenders(): RTCRtpSender[] {
    return this.transceiverManager.getSenders();
  }

  getReceivers() {
    return this.transceiverManager.getReceivers();
  }

  /**
   * Update the configuration (W3C `setConfiguration`).
   *
   * STUN/TURN settings (`iceServers`, `iceTransportPolicy`, `turnUdpFamily`)
   * apply to the next ICE gathering phase (JSEP, RFC 9429 §4.1.18):
   *
   * - A transport that has not gathered yet takes them at once, so servers
   *   learned after `createOffer()` (e.g. a WHIP Link header) are used by the
   *   following `setLocalDescription()`. No ICE restart is needed.
   * - Once gathering has started, the live ICE session is left untouched (its
   *   selected pair and TURN allocation keep working) and, if the settings
   *   actually changed, the next `createOffer()` performs an ICE restart. That
   *   restart gathers with the new settings and releases the TURN allocation
   *   made with the old ones; its relay candidates are not carried over.
   *   Setting the same servers again (e.g. `setConfiguration(getConfiguration())`)
   *   requests no restart. `negotiationneeded` does not fire for this, so call
   *   `restartIce()` (or renegotiate) to apply the change now.
   * - On the answering side the new settings are used when the remote peer
   *   restarts ICE.
   *
   * Rotating expiring TURN credentials on a live connection:
   *
   * ```ts
   * pc.setConfiguration({ iceServers: freshIceServers });
   * pc.restartIce();
   * // in onnegotiationneeded:
   * await pc.setLocalDescription(await pc.createOffer());
   * ```
   */
  setConfiguration(config: RTCPeerConnectionConfig) {
    const isReconfiguration = !!this.sdpManager;
    const previousIceServerSettings = this.secureManager?.iceServerSettings();
    // Transports only use the first STUN/TURN, but any change in the
    // normalized list (e.g. a second TURN) counts as a configuration change.
    const previousIceServers = structuredClone(this.config.iceServers);
    const previousPeerAuthentication = this.config.dtls?.experimentalPeerAuthentication;
    const normalizedConfig = mergePeerConfiguration(this.config, config, {
      isReconfiguration,
      hasLocalDescription: isReconfiguration && !!this.localDescription,
      hasSctpTransport: !!this.sctpManager?.sctpTransport,
      dtlsTransportCreated: this.dtlsTransportCreated,
      hasPendingDescription:
        isReconfiguration && this.signalingState !== "stable",
    });

    if (
      this.secureManager &&
      (this.config.dtls.experimentalPeerAuthentication ?? "classic") !==
        (previousPeerAuthentication ?? "classic")
    ) {
      this.secureManager.resetPeerAuthentication();
      // An argument-less setLocalDescription() must not reuse their a=hpke lines
      this.invalidateLastCreatedDescriptions();
    }

    this.router.keyFrameRequestRouting = this.config.keyFrameRequestRouting;

    if (this.sctpManager?.sctpTransport) {
      this.sctpManager.sctpTransport.maxMessageSize =
        this.config.maxMessageSize;
    }
    // Transports a pending description prepared take the new WARP policy too:
    // they become live when that description is applied.
    if (isReconfiguration && normalizedConfig.warp !== undefined) {
      for (const transport of this.secureManager.openDtlsTransports) {
        transport.updateWarpConfig(this.config.warp);
      }
    }

    // JSEP (RFC 9429 §4.1.18): STUN/TURN changes affect the next gathering
    // phase. Transports still in gathering state "new" take them now (WHIP:
    // createOffer → setConfiguration → setLocalDescription); the others keep
    // the live Connection untouched and take them at their next ICE restart.
    // Every STUN/TURN-related field (iceServers, policy, turnTransport,
    // turnTlsOptions, turnUdpFamily, iceUseTcp) goes through the same resolved
    // settings, so any of them changing is picked up here.
    if (isReconfiguration && this.secureManager) {
      const gatheringStarted = this.secureManager.gatheringStarted;
      this.secureManager.updateIceServers();
      // Changed servers after gathering started set the "needs-ice-restart"
      // bit, so the next createOffer() restarts ICE with them. JSEP only sets
      // the bit and W3C says "no action will be taken until the next
      // gathering phase", so this does not fire negotiationneeded by itself.
      if (
        gatheringStarted &&
        (!isDeepStrictEqual(
          previousIceServerSettings,
          this.secureManager.iceServerSettings(),
        ) ||
          !isDeepStrictEqual(previousIceServers, this.config.iceServers))
      ) {
        this.iceRestartRequest.request(
          this.sdpManager.currentLocalDescription,
          this.sdpManager.pendingLocalDescription,
        );
      }
    }
  }

  getConfiguration() {
    return clonePeerConfiguration(this.config);
  }

  /**
   * W3C operations chain: createOffer runs after every earlier description
   * operation, so an offer it produces cannot invalidate a setLocalDescription
   * that was called before it.
   */
  createOffer(options: { iceRestart?: boolean } = {}) {
    return this.enqueueDescriptionOperation(() => this.createOfferNow(options));
  }

  /** createOffer body; call directly only from inside a queued operation. */
  private async createOfferNow({ iceRestart }: { iceRestart?: boolean } = {}) {
    // Transports prepared for an applied pending offer stay until that offer
    // is replaced or rolled back; setLocalDescription stages new ones first.
    if (this.signalingState === "stable") this.negotiation.snapshotForOffer();
    const restartRequested = !!iceRestart || this.needRestart;
    if (restartRequested) {
      if (
        this.sdpManager.currentLocalDescription &&
        this.sdpManager.currentRemoteDescription
      ) {
        this.secureManager.stageIceRestart(undefined, {
          replacing: this.iceRestartRequest.replacing,
        });
      } else {
        // No current credentials to replace: fresh ones satisfy restartIce().
        this.iceRestartRequest.clear();
        this.secureManager.restartIce();
      }
    } else if (
      ["stable", "have-local-offer", "have-remote-pranswer"].includes(
        this.signalingState,
      )
    ) {
      // An offer without a restart carries the live credentials, or those of
      // the applied pending offer (JSEP 5.2.1). Only the selection changes;
      // registered generations stay.
      this.secureManager.discardUnappliedIceRestart();
    }
    // While a remote offer is pending, an offer without a restart carries the
    // generation the answer would commit: applied once that answer made the
    // session stable, its credentials are the live ones.

    await this.secureManager.ensureCerts();

    // Every offer lists what each transceiver can use now, whatever an earlier
    // answer narrowed (RFC 8829 5.2.2); a negotiated transceiver keeps its
    // negotiated codecs live until an answer commits new ones
    // (TransceiverManager.resolveOfferCodecs).
    const offerCodecs = this.transceiverManager.resolveOfferCodecs();
    const extensionLists = this.transceiverManager
      .getTransceivers()
      .map((t) => [t.headerExtensions, t.configuredHeaderExtensions] as const);
    this.transceiverManager.releaseProposedHeaderExtensions(
      this.sdpManager.pendingLocalMids(),
    );
    for (const transceiver of this.transceiverManager.getTransceivers()) {
      this.transceiverManager.assignConfiguredHeaderExtensions(
        transceiver,
        this.sdpManager.sessionHeaderExtensions(
          this.transceiverManager.getTransceivers(),
        ),
      );
    }

    // As in develop, an offer created where it can be applied associates its
    // MIDs and m-line positions now (issue 705 expectations). While a remote
    // offer is pending it cannot be applied, so the associations stay as the
    // pending offer made them; the offer's generation record keeps the MIDs
    // it assigned and applying it later takes them from there. The header
    // extensions go back too: the answer to the pending offer may list only
    // the ones that offer has, also when none is common.
    // Test: tests/issue/googleMeetInterop.test.ts "remote offer の保留中に createOffer しても、answer に offer にない extension を足さない"
    const unapplicable = ["have-remote-offer", "have-local-pranswer"].includes(
      this.signalingState,
    );
    const transceivers = this.transceiverManager.getTransceivers();
    const positions = transceivers.map((t) => [t.mid, t.mLineIndex] as const);
    const sctp = this.sctpTransport;
    const sctpPosition = sctp && ([sctp.mid, sctp.mLineIndex] as const);
    const description = this.sdpManager.buildOfferSdp(
      transceivers,
      this.sctpTransport,
      offerCodecs,
    );
    const transceiverByMid = new Map(
      transceivers
        .filter((t) => t.mid != undefined)
        .map((t) => [t.mid!, t] as const),
    );
    if (unapplicable) {
      transceivers.forEach((t, i) => {
        [t.mid, t.mLineIndex] = positions[i];
        [t.headerExtensions, t.configuredHeaderExtensions] = extensionLists[i];
      });
      if (sctp && sctpPosition) [sctp.mid, sctp.mLineIndex] = sctpPosition;
    }
    this.secureManager.hpke?.describeOffer(description);
    const createdOffer = description.toJSON();
    this.lastCreatedOffer = createdOffer;
    this.createdOffer = {
      sdp: createdOffer.sdp,
      transceiverByMid,
      changeSeq: this.negotiationNeed.noteCreatedOffer(),
    };
    return createdOffer;
  }

  /**
   * W3C webrtc-pc 4.4.1.6 step 2.2.6: an answer / pranswer negotiating the
   * application m-line assigns stream IDs before its promise resolves, also
   * when the DTLS role it keeps did not change.
   * @see tests/issue/815.test.ts "issue 815: data channel stream IDs follow the DTLS role"
   * @see tests/issue/815.test.ts "a %s gives the IDs back and the next answer, keeping the DTLS role, assigns them again"
   */
  private assignDataChannelIds(description: SessionDescription) {
    if (description.type !== "answer" && description.type !== "pranswer") {
      return;
    }
    const negotiatesApplication = description.media.some(
      (media) => media.kind === "application" && media.port !== 0,
    );
    if (negotiatesApplication) {
      this.sctpTransport?.assignPendingStreamIds();
    }
  }

  private createSctpTransport() {
    const sctp = this.sctpManager.createSctpTransport(
      this.config.maxMessageSize,
      this.config.sctp,
    );
    const dtlsTransport = this.findOrCreateTransport();
    sctp.setDtlsTransport(dtlsTransport);
    return sctp;
  }

  createDataChannel(
    label: string,
    options: Partial<{
      maxPacketLifeTime?: number;
      protocol: string;
      maxRetransmits?: number;
      ordered: boolean;
      negotiated: boolean;
      id?: number;
    }> = {},
  ): RTCDataChannel {
    // W3C webrtc-pc createDataChannel step 2: [[IsClosed]].
    // Test: tests/issue/815.notification.test.ts "pc.close(): createDataChannel throws, channel.close() and pc.close() complete"
    this.assertNotClosed();
    // Reject invalid input before creating the transport or scheduling
    // negotiation, so a failed call leaves the connection unchanged.
    assertDataChannelFieldLengths({ label, protocol: options.protocol });

    if (!this.sctpTransport) {
      this.createSctpTransport();
      this.needNegotiation();
    }

    const channel = this.sctpManager.createDataChannel(label, options);
    if (!channel.sctp.dtlsTransport) {
      const dtlsTransport = this.findOrCreateTransport();
      channel.sctp.setDtlsTransport(dtlsTransport);
    }
    return channel;
  }

  removeTrack(sender: RTCRtpSender) {
    if (this.isClosed) {
      throw createWebRtcDomException("InvalidStateError", "peer closed");
    }
    if (this.transceiverManager.removeTrack(sender)) {
      this.needNegotiation();
    }
  }

  /**交渉が必要な変更を記録し、negotiationneeded を予約する */
  private needNegotiation = () => {
    this.negotiationNeed.change();
  };

  /**
   * The transceiver each audio / video m-line of a local offer associates:
   * the one with that MID, or the one the offer's generation record created
   * the MID for while it is still unassociated (an offer created while a
   * remote offer was pending, or one whose rollback took the MID back).
   */
  private planOfferAssignments(description: SessionDescription) {
    const transceivers = this.transceiverManager.getTransceivers();
    // Every applied offer (as created or modified) has the MIDs of the last
    // created offer (assertApplicableOfferModification).
    const record = this.createdOffer;
    const assignments: {
      transceiver: RTCRtpTransceiver;
      mid: string;
      index: number;
    }[] = [];
    for (const [index, media] of description.media.entries()) {
      const mid = media.rtp.muxId;
      if (!mid || !["audio", "video"].includes(media.kind)) continue;
      let transceiver = transceivers.find((t) => t.mid === mid);
      if (!transceiver) {
        const created = record?.transceiverByMid.get(mid);
        if (
          created &&
          created.mid == undefined &&
          !created.stopped &&
          transceivers.includes(created)
        ) {
          transceiver = created;
        }
      }
      if (transceiver) assignments.push({ transceiver, mid, index });
    }
    return assignments;
  }

  private selectDescribedIceGenerations(description: SessionDescription) {
    for (const media of description.media) {
      if (media.port === 0 || !media.iceParams || !media.rtp.muxId) continue;
      const transport =
        this.negotiation.transportByMid.get(media.rtp.muxId) ??
        this.topology.currentTransportForMid(media.rtp.muxId);
      transport?.iceTransport.selectLocalGeneration(
        media.iceParams.usernameFragment,
        media.iceParams.password,
      );
    }
  }

  /** The DTLS transport an m-line of `mid` uses now, if any. */
  private transportOfMid(mid: string | undefined) {
    if (mid == undefined) return undefined;
    const sctp = this.sctpTransport;
    return (
      this.negotiation.transportByMid.get(mid) ??
      this.transceiverManager.getTransceivers().find((t) => t.mid === mid)
        ?.dtlsTransport ??
      (sctp?.mid === mid ? sctp.dtlsTransport : undefined)
    );
  }

  private invalidateLastCreatedDescriptions() {
    this.lastCreatedAnswer = undefined;
    this.lastCreatedOffer = undefined;
  }

  private async waitForPendingDescriptionTask() {
    await Promise.resolve();
    this.assertOpenAfterYield();
  }

  /**
   * W3C "chain an operation", in one place: an operation registered on a
   * closed connection is rejected at once; one that close() overtook while
   * it waited for the previous operation, or while it ran, is rejected with
   * InvalidStateError when it resumes. Every operation's promise settles
   * (W3C would leave an overtaken one pending forever; werift settles it so
   * an application awaiting it is never stuck).
   */
  private async enqueueDescriptionOperation<T>(
    operation: () => Promise<T>,
    {
      afterApplied = false,
    }: {
      /**
       * Start once the previous operation applied its description instead of
       * once it finished (addIceCandidate does not wait for gathering). Later
       * operations still wait for this one.
       */
      afterApplied?: boolean;
    } = {},
  ): Promise<T> {
    this.assertNotClosed();
    const previous = this.descriptionTail;
    let releaseDone!: () => void;
    let releaseApplied!: () => void;
    const done = new Promise<void>((resolve) => {
      releaseDone = resolve;
    });
    const applied = new Promise<void>((resolve) => {
      releaseApplied = resolve;
    });
    this.descriptionTail = afterApplied
      ? {
          done: Promise.all([previous.done, done]).then(() => undefined),
          applied: Promise.all([previous.applied, done]).then(() => undefined),
        }
      : { done, applied };
    try {
      await (afterApplied ? previous.applied : previous.done);
      this.assertOpenAfterYield();
      if (!afterApplied) this.markDescriptionApplied = releaseApplied;
      let result: T;
      try {
        result = await operation();
      } catch (error) {
        // An operation close() overtook fails as overtaken, not with the
        // error its interrupted step raised.
        this.assertOpenAfterYield();
        throw error;
      }
      // W3C: an operation that close() overtook does not report success.
      this.assertOpenAfterYield();
      return result;
    } finally {
      releaseApplied();
      releaseDone();
    }
  }

  private connect() {
    return this.activation.connect();
  }

  /**
   * Undo the pending description's changes. The transports it discards end
   * their gathering when they stop, which is no `complete` of this
   * connection: `iceGatheringState` is updated once, for the transports left.
   * Whoever calls it checks afterwards that the connection is still open.
   * Test: tests/transport/iceGatheringRollback.test.ts "a rollback while the first offer gathers returns iceGatheringState to new ($how, $bundlePolicy)"
   */
  private rollbackNegotiation() {
    return this.secureManager.holdIceGatheringState(async () => {
      await this.negotiation.rollback();
      if (this.isClosed) return;
      await this.activation.cleanupInitialProvisional();
    });
  }

  private findOrCreateTransport(forceNew = false) {
    // A closed connection creates no transport (close() could not stop it).
    this.assertNotClosed();
    const existingDtlsTransport = this.dtlsTransports.find(
      (transport) => transport.state !== "closed",
    );
    const existing = existingDtlsTransport?.iceTransport;

    // Gather ICE candidates for only one track. If the remote endpoint is not bundle-aware, negotiate only one media track.
    // https://w3c.github.io/webrtc-pc/#rtcbundlepolicy-enum
    if (
      !forceNew &&
      (this.sdpManager.bundlePolicy === "max-bundle" ||
        (this.sdpManager.bundlePolicy !== "disable" && this.remoteIsBundled))
    ) {
      if (existingDtlsTransport) {
        this.dtlsTransportCreated = true;
        return existingDtlsTransport;
      }
    }

    const dtlsTransport = this.secureManager.createTransport(forceNew);
    this.dtlsTransportCreated = true;
    dtlsTransport.onRtp.subscribe((rtp) => {
      this.router.routeRtp(rtp, dtlsTransport);
    });
    dtlsTransport.onRtcp.subscribe((rtcp) => {
      this.router.routeRtcp(rtcp, dtlsTransport);
    });
    this.negotiation.noteCreatedTransport(dtlsTransport);
    const iceTransport = dtlsTransport.iceTransport;

    iceTransport.onNegotiationNeeded.subscribe(() => {
      this.needNegotiation();
    });
    iceTransport.onStateChange.subscribe((state) => {
      if (state === "closed") this.forgetServerOutcomesOf(iceTransport);
    });
    // テスト: tests/transport/iceGatheringCompletion.test.ts "%s: the events it had before its offer was applied are reported: %s"
    const announce = (handle: () => void) => {
      if (this.isClosed) return;
      const generation = iceTransport.connection.generation;
      const replay = () => {
        if (this.isClosed) return;
        if (iceTransport.connection.generation !== generation) return;
        handle();
      };
      if (this.negotiation.holdGatheringEvent(iceTransport.id, replay)) {
        return;
      }
      handle();
    };
    // テスト: tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s with an end-of-candidates held: the replaced gathering announces none"
    iceTransport.onGatheringReset.subscribe(() => {
      this.endOfCandidatesPending = false;
    });
    // テスト: tests/transport/iceGatheringCompletion.test.ts "701 of a new BUNDLE owner transport"
    // テスト: tests/transport/iceGatheringCompletion.test.ts "a transport closed while its other sockets still gather ends its gathering"
    iceTransport.addEventListener("gatheringstatechange", () => {
      if (iceTransport.gatheringState === "gathering") {
        this.gatheringModes.set(
          iceTransport,
          this.applyingGatheringCompletion ?? this.localGatheringCompletion,
        );
      }
      if (
        iceTransport.gatheringState === "gathering" &&
        this.secureManager.iceGatheringState !== "gathering"
      ) {
        this.judgedServerOutcomes = new Map();
      }
      if (
        iceTransport.gatheringState !== "gathering" &&
        this.endOfCandidatesPending &&
        this.everyGatheringEnded()
      ) {
        this.fireUnreachableServerErrors();
        if (!this.endOfCandidatesPending || !this.everyGatheringEnded()) return;
        this.endOfCandidatesPending = false;
        if (!this.isClosed && this.localDescription) this.fireEndOfCandidates();
      }
    });
    iceTransport.onIceServerReached.subscribe((urls) => {
      const generation = iceTransport.connection.generation;
      announce(() => {
        for (const url of urls) {
          this.gatheringServerOutcome(url).reached.push({
            transport: iceTransport,
            generation,
          });
        }
      });
    });
    iceTransport.onGatheringError.subscribe((details) => {
      // テスト: iceGatheringError.test.ts「nothing is reported after close」「a transport a rollback discards」「without BUNDLE each transport」
      announce(() => {
        this.onIceGatheringError.execute({ ...details, iceTransport });
      });
    });
    iceTransport.onIceCandidateError.subscribe((details) => {
      // A closed connection fires nothing; a transport a rollback discards
      // (pending only) is not announced, as for its candidates.
      const generation = iceTransport.connection.generation;
      announce(() => {
        if (details.errorCode === 701) {
          this.gatheringServerOutcome(details.url).unreached.push({
            transport: iceTransport,
            generation,
            details,
          });
          return;
        }
        this.dispatchIceCandidateError(details);
      });
    });
    iceTransport.onIceCandidate.subscribe((candidate) => {
      if (
        this.applyingIceRestart ||
        this.negotiation.holdsGatheringEventsOf(iceTransport.id)
      )
        return;
      if (!this.localDescription) {
        log("localDescription not found when ice candidate was gathered");
        return;
      }
      if (!candidate) {
        // テスト: tests/transport/iceGatheringCompletion.test.ts "701 of a new BUNDLE owner transport"
        if (
          this.negotiation.isPendingOnlyTransport(iceTransport.id) &&
          this.secureManager.iceGatheringState !== "gathering"
        ) {
          this.fireUnreachableServerErrors();
          if (this.isClosed) return;
        }
        this.sdpManager.setLocal(
          this._localDescription!,
          this.transceiverManager.getTransceivers(),
          this.sctpTransport,
          this.negotiation.transportByMid,
        );
        this.endOfCandidates(this.gatheringModeOf(iceTransport), iceTransport);
        return;
      }

      if (!this._localDescription) {
        log("localDescription not found when ice candidate was gathered");
        return;
      }

      const owner = this.resolveLocalCandidateOwner(iceTransport);
      if (!owner) {
        // 停止 / 拒否した m-line だけが使う transport の候補は通知しない
        log("no accepted m-line owns the ice transport", iceTransport.id);
        return;
      }
      // テスト: tests/transport/iceGatheringCompletion.test.ts "trickled candidates are added to localDescription"
      if (this.gatheringModeOf(iceTransport) === "standard") {
        this.sdpManager.setLocal(
          this._localDescription,
          this.transceiverManager.getTransceivers(),
          this.sctpTransport,
          this.negotiation.transportByMid,
        );
      }
      this.secureManager.handleNewIceCandidate({
        candidate,
        sdpMid: owner.mid,
        sdpMLineIndex: owner.index,
      });
    });

    return dtlsTransport;
  }

  /**
   * @see tests/transport/iceGatheringCompletion.test.ts "blocking keeps one end-of-candidates per transport, all before it resolves"
   * @see tests/transport/iceGatheringCompletion.test.ts "with two transports end-of-candidates comes once, after the last candidate"
   * @see tests/transport/iceGatheringCompletion.test.ts "a blocking transport that ends first does not end the candidates of a standard gathering"
   */
  private endOfCandidates(
    mode: IceGatheringCompletion,
    ending?: RTCIceTransport,
  ) {
    if (
      (mode === "standard" && !this.everyGatheringEnded(ending)) ||
      this.trickleGatheringRunning(ending)
    ) {
      this.endOfCandidatesPending = true;
      return;
    }
    this.endOfCandidatesPending = false;
    this.fireEndOfCandidates();
  }

  /**
   * @see tests/transport/iceGatheringCompletion.test.ts "a new BUNDLE owner that gathers longer than the others ends the candidates once"
   * @see tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s while it gathers: end-of-candidates still comes once"
   */
  private everyGatheringEnded(except?: RTCIceTransport) {
    return (
      this.secureManager.iceGatheringState !== "gathering" &&
      this.negotiation
        .announcingPendingOnlyIceTransports()
        .every(
          (transport) =>
            transport === except || transport.gatheringState !== "gathering",
        )
    );
  }

  /**
   * @see tests/transport/iceGatheringCompletion.test.ts "a blocking transport that ends first does not end the candidates of a standard gathering"
   */
  private trickleGatheringRunning(except?: RTCIceTransport) {
    return [
      ...this.secureManager.iceTransports,
      ...this.negotiation.announcingPendingOnlyIceTransports(),
    ].some(
      (transport) =>
        transport !== except &&
        transport.gatheringState === "gathering" &&
        !this.negotiation.holdsGatheringEventsOf(transport.id) &&
        this.gatheringModeOf(transport) === "standard",
    );
  }

  private async withGatheringMode<T>(
    mode: IceGatheringCompletion,
    operation: () => Promise<T>,
  ) {
    this.applyingGatheringCompletion = mode;
    try {
      return await operation();
    } finally {
      this.applyingGatheringCompletion = undefined;
    }
  }

  private gatheringModeOf(iceTransport: RTCIceTransport) {
    return (
      this.gatheringModes.get(iceTransport) ?? this.localGatheringCompletion
    );
  }

  /** @see tests/transport/iceGatheringCompletion.test.ts "the state change comes before the end-of-candidates on every surface" */
  private fireEndOfCandidates() {
    this.onIceCandidate.execute(undefined);
    const event: RTCPeerConnectionIceEvent = {
      type: "icecandidate",
      candidate: undefined,
    };
    this.onicecandidate?.(event);
    this.emit("icecandidate", event);
  }

  /**Resolve candidate metadata from an accepted m-line that owns this transport. */
  private resolveLocalCandidateOwner(iceTransport: RTCIceTransport) {
    const description = this._localDescription;
    if (!description) return;
    // テスト: tests/transport/iceGatheringCompletion.test.ts "a new BUNDLE owner transport trickles"
    const pendingOnly = this.negotiation.isPendingOnlyTransport(
      iceTransport.id,
    );
    const owners = description.media
      .map((media, index) => ({ media, index }))
      .filter(({ media }) => {
        if (media.port === 0) return false;
        const mid = media.rtp.muxId;
        if (pendingOnly) {
          return (
            !!mid &&
            this.negotiation.transportByMid.get(mid)?.iceTransport.id ===
              iceTransport.id
          );
        }
        if (media.kind === "application") {
          return (
            !!this.sctpTransport &&
            this.sctpTransport.mid === mid &&
            this.sctpTransport.dtlsTransport?.iceTransport.id ===
              iceTransport.id
          );
        }
        const transceiver = this.transceiverManager
          .getTransceivers()
          .find((t) => t.mid === mid && !t.stopped);
        return transceiver?.dtlsTransport?.iceTransport.id === iceTransport.id;
      });
    const tags = description.group
      .filter((group) => group.semantic === "BUNDLE")
      .map((group) => group.items[0]);
    const owner =
      owners.find(({ media }) => tags.includes(media.rtp.muxId!)) ?? owners[0];
    if (!owner) return;
    return { mid: owner.media.rtp.muxId, index: owner.index };
  }

  /**
   * answer 確定後の stopping transceiver を整理する。
   * @returns port 0 を自分の offer で交渉すべき transceiver が残っているか
   */
  private settleStoppingTransceivers() {
    const negotiatedMids = new Set(
      (this.sdpManager.currentLocalDescription?.media ?? [])
        .filter((media) => media.port !== 0 && media.rtp.muxId)
        .map((media) => media.rtp.muxId!),
    );
    const pending =
      this.transceiverManager.settleStoppingTransceivers(negotiatedMids);
    this.closeIdleTransports();
    return pending;
  }

  /**停止した transceiver の transport のうち、live な利用者がいないものを閉じる */
  private closeIdleTransports(
    candidates: (RTCDtlsTransport | undefined)[] = this.transceiverManager
      .getTransceivers()
      .filter((t) => t.stopped)
      .map((t) => t.dtlsTransport),
  ) {
    const live = new Set(this.dtlsTransports.map((t) => t.id));
    for (const transport of this.negotiation.transportByMid.values()) {
      live.add(transport.id);
    }
    for (const transport of new Set(candidates)) {
      if (
        !transport ||
        transport.state === "closed" ||
        live.has(transport.id)
      ) {
        continue;
      }
      transport.stop().catch((error) => {
        log("failed to close idle transport", error);
      });
    }
  }

  /**
   * Applying a created description is built only from its SDP and its
   * generation record (`createdOffer`, the ICE generations registered on the
   * transports), never from state kept elsewhere, so a description may be
   * applied later or again (after other descriptions were created, after a
   * rollback, as a replacement). First the proposal: parse, plan the MID /
   * m-line assignments, validate every m-line's credentials against its
   * transport and stage the transports the topology needs. Only after all of
   * that passed are pending descriptions retired, assignments written and
   * each transport switched to the generation the SDP carries, so a failure
   * leaves the peer exactly as it was.
   */
  async setLocalDescription(sessionDescription: {
    type: "rollback";
  }): Promise<void>;
  async setLocalDescription(
    sessionDescription?: RTCLocalSessionDescriptionInit,
  ): Promise<SessionDescription>;
  async setLocalDescription(
    sessionDescription?: RTCLocalSessionDescriptionInit,
  ): Promise<SessionDescription | void> {
    // テスト: tests/transport/iceGatheringCompletion.test.ts "a change queued behind a pending setLocalDescription() does not affect the queued call"
    const gatheringCompletion = this.config.iceGatheringCompletion;
    return this.holdEarlyMessagesUntilSettled(
      this.enqueueDescriptionOperation(() =>
        this.withGatheringMode(gatheringCompletion, () =>
          this.holdTrackEvents(() =>
            this.applyLocalDescription(sessionDescription, gatheringCompletion),
          ),
        ),
      ),
    );
  }

  /**
   * A description operation is applied asynchronously by the queue, and a
   * rollback (explicit, or implied by a new offer) or a replacement may
   * discard an SCTP association. Each SCTP transport holds the message whose
   * early `open` listener queued the operation until it settles, then
   * delivers it unless its association or channel is gone: the actual
   * outcome decides, also for an operation that is rejected or rolls nothing
   * back.
   * @see tests/pbt/earlyMessage/earlyMessageProperty.test.ts "rollback in the open callback of a pending association's channel via $method: no message is delivered, no statistics, no error"
   * @see tests/pbt/earlyMessage/earlyMessageProperty.test.ts "an implicit rollback (a new local offer over the remote pranswer) in the open callback: no message is delivered"
   * @see tests/pbt/earlyMessage/earlyMessageProperty.test.ts "a $name in the open listener that keeps the association: the early message follows its outcome, in order"
   */
  private holdEarlyMessagesUntilSettled<T>(operation: Promise<T>) {
    for (const transport of this.negotiation.sctpTransports()) {
      transport.trackDescriptionOperation(operation);
    }
    return operation;
  }

  private async applyLocalDescription(
    sessionDescription: RTCLocalSessionDescriptionInit | undefined,
    gatheringCompletion: IceGatheringCompletion,
  ): Promise<SessionDescription | void> {
    // https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/setLocalDescription#type
    const implicitOfferState: RTCSignalingState[] = [
      "stable",
      "have-local-offer",
      "have-remote-pranswer",
    ];

    await this.waitForPendingDescriptionTask();

    if (sessionDescription?.type === "rollback") {
      this.negotiation.retireRemoteGeneration(
        this.sdpManager.pendingRemoteDescription,
      );
      this.sdpManager.rollbackLocalDescription(this.signalingState);
      this.secureManager.rollbackStagedIceRestart();
      await this.rollbackNegotiation();
      this.assertOpenAfterYield();
      this.setSignalingState("stable");
      this.negotiationNeed.discardPendingOffer();
      // An unsatisfied restartIce() request makes negotiation needed again.
      if (this.negotiationNeed.recheck || this.needRestart) {
        this.negotiationNeed.schedule();
      }
      this.invalidateLastCreatedDescriptions();
      return;
    }

    const needsGeneratedDescription =
      !sessionDescription?.type ||
      !sessionDescription.sdp ||
      sessionDescription.sdp.length === 0;

    const generatedDescription = needsGeneratedDescription
      ? sessionDescription?.type === "offer"
        ? (this.lastCreatedOffer ?? (await this.createOfferNow()))
        : sessionDescription?.type === "answer" ||
            sessionDescription?.type === "pranswer"
          ? (this.lastCreatedAnswer ?? (await this.createAnswerNow()))
          : implicitOfferState.includes(this.signalingState)
            ? (this.lastCreatedOffer ?? (await this.createOfferNow()))
            : (this.lastCreatedAnswer ?? (await this.createAnswerNow()))
      : undefined;
    this.assertOpenAfterYield();

    sessionDescription = {
      type: sessionDescription?.type ?? generatedDescription!.type,
      sdp:
        sessionDescription?.sdp && sessionDescription.sdp.length > 0
          ? sessionDescription.sdp
          : generatedDescription!.sdp,
    };

    // An offer is applied against the last offer this peer's createOffer
    // produced (its ICE / DTLS generation record). A peer that never
    // created an offer has nothing to apply an offer against, so it accepts
    // none; this is not a munging check.
    if (sessionDescription.type === "offer" && !this.createdOffer) {
      throw createWebRtcDomException(
        "InvalidModificationError",
        "setLocalDescription(offer) needs an offer created by createOffer()",
      );
    }
    // Intentional deviation from W3C webrtc-pc: an offer whose SDP differs
    // from [[LastCreatedOffer]] is not rejected (W3C throws
    // InvalidModificationError). Like Chrome, werift negotiates with the
    // modified ("munged") SDP, which browser libraries depend on (codec
    // order / fmtp). Changes werift cannot apply
    // are rejected below (assertApplicableOfferModification) before any
    // state changes. The upstream WPT wrapper restores the strict check.
    // See docs/browser-api-compatibility.md "Remaining differences".
    const modifiedOffer =
      sessionDescription.type === "offer" &&
      sessionDescription.sdp !== this.createdOffer!.sdp;

    // # build the proposal from the SDP and its generation record
    // Nothing below writes live or transaction state until every check
    // passed: a failure while parsing, validating or staging leaves the
    // peer exactly as it was.
    const descriptionType = sessionDescription.type as Exclude<
      RTCSessionDescriptionInit["type"],
      "rollback" | undefined
    >;
    // A modification is compared before the description is validated, so
    // every change werift cannot apply is an InvalidModificationError.
    if (modifiedOffer) {
      assertApplicableOfferModification(
        SessionDescription.parse(this.createdOffer!.sdp),
        SessionDescription.parse(sessionDescription.sdp!),
        (mid) => (this.transportOfMid(mid)?.state ?? "new") === "new",
      );
    }
    const description = this.sdpManager.parseSdp({
      sdp: sessionDescription.sdp!,
      isLocal: true,
      signalingState: this.signalingState,
      type: descriptionType,
    });
    const { hpke } = this.secureManager;
    if (!hpke) description.hpke = [];
    else if (description.type === "pranswer") throw hpkePranswerError();
    else if (description.type === "offer") hpke.assertLocalOffer(description);
    else {
      hpke.assertLocalAnswer(
        description,
        this.sdpManager.pendingRemoteDescription,
      );
    }
    const offerAssignments =
      description.type === "offer"
        ? this.planOfferAssignments(description)
        : [];
    // The SCTP m-line of an offer belongs to the SCTP transport (a
    // rollback may have taken its MID back).
    const sctpAssignment =
      description.type === "offer" && this.sctpTransport
        ? description.media
            .map((media, index) => ({ media, index }))
            .find(
              ({ media }) =>
                media.kind === "application" &&
                media.port !== 0 &&
                !!media.rtp.muxId &&
                (this.sctpTransport!.mid == undefined ||
                  this.sctpTransport!.mid === media.rtp.muxId),
            )
        : undefined;
    const assignedTransports = new Map(
      offerAssignments.map(({ mid, transceiver }) => [
        mid,
        transceiver.dtlsTransport,
      ]),
    );
    if (sctpAssignment && this.sctpTransport) {
      assignedTransports.set(
        sctpAssignment.media.rtp.muxId!,
        this.sctpTransport.dtlsTransport,
      );
    }
    this.validator.validateLocal(description, (mid) =>
      assignedTransports.get(mid),
    );
    // Stage the offer's new transports before retiring anything pending.
    const stagedOfferTopology =
      description.type === "offer"
        ? await this.topology.stageLocalOffer(
            description,
            assignedTransports,
            gatheringCompletion === "standard" ? "start" : "complete",
          )
        : undefined;
    this.assertOpenAfterYield();

    // # apply
    try {
      if (
        description.type === "offer" &&
        this.signalingState === "have-remote-pranswer"
      ) {
        this.negotiation.retireRemoteGeneration(
          this.sdpManager.pendingRemoteDescription,
        );
        this.sdpManager.setRemoteDescription(
          { type: "rollback" },
          this.signalingState,
        );
        this.secureManager.rollbackStagedIceRestart();
        await this.rollbackNegotiation();
        this.assertOpenAfterYield();
        this.setSignalingState("stable");
        // A "stable" handler may close the connection.
        this.assertOpenAfterYield();
      }
      if (description.type === "offer") {
        if (this.signalingState === "have-local-offer") {
          await this.negotiation.replace();
          this.assertOpenAfterYield();
          this.sdpManager.pendingLocalDescription = undefined;
        } else {
          this.negotiation.begin({ fromCreatedOffer: true });
        }
        for (const { transceiver, mid, index } of offerAssignments) {
          transceiver.mid = mid;
          transceiver.mLineIndex = index;
          transceiver.pendingLocalOfferCodecs = [
            ...description.media[index].rtp.codecs,
          ];
        }
        if (sctpAssignment && this.sctpTransport) {
          this.sctpTransport.mid = sctpAssignment.media.rtp.muxId;
          this.sctpTransport.mLineIndex = sctpAssignment.index;
        }
      }
      // Each transport takes the ICE generation the description carries.
      this.selectDescribedIceGenerations(description);
      this.negotiation.validate();
      this.negotiation.prepare();
      if (stagedOfferTopology) {
        this.topology.installLocalOffer(description, stagedOfferTopology);
      }
    } catch (error) {
      // Staged transports not yet owned by the transaction are stopped.
      await Promise.allSettled(
        (stagedOfferTopology ?? [])
          .filter(
            ({ transport, pendingOnly }) =>
              pendingOnly &&
              !this.negotiation.isPendingOnlyTransport(
                transport.iceTransport.id,
              ),
          )
          .map(({ transport }) => transport.stop()),
      );
      throw error;
    }

    // The applied answer (or pranswer) fixes the codecs: the transceiver
    // takes them from the description itself. Whatever was resolved since
    // createAnswer() (setCodecPreferences, addTrack, or a createOffer() that
    // was never applied) does not reach the sender / receiver; it is
    // resolved again for the next offer.
    const resolveAfterAnswer: RTCRtpTransceiver[] = [];
    if (description.type === "answer" || description.type === "pranswer") {
      for (const transceiver of this.transceiverManager.getTransceivers()) {
        if (!transceiver.mid || transceiver.stopping || transceiver.stopped) {
          continue;
        }
        const answered = description.media.find(
          (media) =>
            media.rtp.muxId === transceiver.mid &&
            media.kind === transceiver.kind &&
            media.port !== 0,
        );
        if (!answered || answered.rtp.codecs.length === 0) continue;
        const resolved = transceiver.codecs;
        const stale = transceiver.negotiatedCodecsStale;
        // An answer werift creates lists only offered codecs, so it sends
        // and receives with the same codecs (`[[SendCodecs]]` included).
        transceiver.codecs = [...answered.rtp.codecs];
        transceiver.sender.setNegotiatedSendCodecs(transceiver.sendCodecs);
        if (stale || !sameCodecList(resolved, transceiver.codecs)) {
          resolveAfterAnswer.push(transceiver);
        }
      }
    }

    if (
      description.type === "answer" &&
      this.sdpManager.currentRemoteDescription
    ) {
      this.topology.applyPending(description);
      await this.commitIceRestartIfAnyStaged();
      this.assertOpenAfterYield();
      await this.activation.activatePendingRemote();
      this.assertOpenAfterYield();
      for (const transceiver of this.transceiverManager.getTransceivers()) {
        if (transceiver.mid && transceiver.codecs.length > 0) {
          this.transceiverManager.prepareTransceiverSend(transceiver);
        }
      }
      this.commitAnsweredCodecs(description);
    }
    if (
      description.type === "pranswer" &&
      this.sdpManager.currentRemoteDescription
    ) {
      await this.activation.activatePendingRemote(true);
      this.assertOpenAfterYield();
      // Like a remote pranswer, a local one sends provisionally with the
      // codecs it answered, unless a final answer already committed the
      // send format (the committed session keeps it); the baseline restores
      // them on rollback.
      for (const transceiver of this.transceiverManager.getTransceivers()) {
        if (transceiver.mid && transceiver.codecs.length > 0) {
          transceiver.sender.preparePranswerSend(
            this.transceiverManager.getLocalRtpParams(transceiver),
            transceiver.headerExtensionAllowMixed,
          );
        }
      }
    }
    // A first negotiation has no current session to protect: its pranswer
    // already sends and receives with the codecs it answered (a rollback
    // returns to the baseline), and the final answer commits them.
    if (
      (description.type === "answer" || description.type === "pranswer") &&
      !this.sdpManager.currentRemoteDescription
    ) {
      this.commitAnsweredCodecs(description);
    }
    for (const transceiver of resolveAfterAnswer) {
      transceiver.codecPreferencesNeedResolution = true;
    }

    // # assign MID
    for (const [i, media] of enumerate(description.media)) {
      const mid = media.rtp.muxId!;
      this.sdpManager.registerMid(mid);
      if (["audio", "video"].includes(media.kind) && media.port !== 0) {
        // 停止済み、別 kind、別 MID の transceiver には割り当てない (MID の一意性を保つ)
        const transceiver = this.transceiverManager
          .getTransceivers()
          .find(
            (t) =>
              t.mLineIndex === i &&
              !t.stopped &&
              t.kind === media.kind &&
              (t.mid == null || t.mid === mid),
          );
        if (transceiver) {
          transceiver.mid = mid;
        }
      }
      // A rejected application m-line binds no SCTP transport: one the
      // application created stays unbound for the next offer.
      if (
        media.kind === "application" &&
        media.port !== 0 &&
        this.sctpTransport
      ) {
        this.sctpTransport.mid = mid;
      }
    }

    // setup ice,dtls role. Each transport takes the role of its own m-line:
    // a BUNDLE split owner is a new association whose role can differ from
    // the transport the first m-line keeps.
    const fallbackRole = description.media.find((media) => media.dtlsParams)
      ?.dtlsParams?.role;
    const roleByTransport = new Map<RTCDtlsTransport, DtlsRole>();
    for (const media of description.media) {
      const transport = this.topology.currentTransportForMid(
        media.rtp.muxId ?? "",
      );
      const role = media.dtlsParams?.role;
      if (transport && role && !roleByTransport.has(transport)) {
        roleByTransport.set(transport, role);
      }
    }

    this.secureManager.setLocalRole({
      type: description.type === "offer" ? "offer" : "answer",
      // A transport without an m-line of its own here only takes the
      // fallback while it has no role yet; an established association
      // (such as a BUNDLE split owner) keeps its role.
      role: (transport) =>
        roleByTransport.get(transport) ??
        (transport.role === "auto" ? fallbackRole : undefined),
    });

    // # configure direction
    if (["answer", "pranswer"].includes(description.type)) {
      // Only transceivers with an m-line in this answer are negotiated; one
      // the application added after the offer stays without a direction.
      const answeredMids = new Set(
        description.media.map((media) => media.rtp.muxId),
      );
      for (const t of this.transceiverManager.getTransceivers()) {
        if (!t.mid || !answeredMids.has(t.mid)) continue;
        if (t.stopped || t.pendingRejection) continue;
        // The direction the applied answer / pranswer carries (it is what
        // the peer was told), else the one the transceiver would answer.
        const answered = description.media.find(
          (media) => media.rtp.muxId === t.mid && media.port !== 0,
        )?.direction;
        const direction = t.stopping
          ? "inactive"
          : (answered ?? andDirection(t.direction, t.offerDirection));
        t.setCurrentDirection(direction);
      }
    }
    if (description.type === "answer") {
      // answer の確定で拒否予定の m-line を停止し、RTP pipeline を解放する
      this.transceiverManager.commitRemoteOffer();
      // port 0 で答えた m-line (mLineReuse: "aggressive" の inactive など) は offerer 側で拒否として
      // 停止が確定する。answerer 側も同じ位置を停止確定にし、offerer が新 MID で再利用できるようにする
      for (const media of description.media) {
        if (!["audio", "video"].includes(media.kind) || media.port !== 0) {
          continue;
        }
        const transceiver = this.transceiverManager
          .getTransceivers()
          .find((t) => t.mid === media.rtp.muxId && !t.stopped);
        transceiver?.commitStopped({ rejected: true });
      }
      // A local answer rejecting m=application (RFC 8841 section 10.4)
      // closes the association an earlier pranswer started, without
      // waiting for the remote ABORT. One the baseline negotiated keeps
      // running.
      if (
        !this.negotiation.baselineNegotiatedSctp &&
        description.media.some(
          (media) => media.kind === "application" && media.port === 0,
        )
      ) {
        await this.sctpManager.rejectApplication();
      }
    }

    if (description.type === "answer") {
      this.secureManager.installHpkeKeys(hpke?.commitLocalAnswer(description));
    }

    // for trickle ice
    this.sdpManager.setLocal(
      description,
      this.transceiverManager.getTransceivers(),
      this.sctpTransport,
      this.negotiation.transportByMid,
    );

    this.assignDataChannelIds(description);

    if (description.type === "offer") {
      this.secureManager.markStagedIceRestartApplied();
      this.negotiation.settle();
      // この offer は作成時点までの変更を含む。answer の適用で交渉済みにする
      this.negotiationNeed.noteAppliedOffer(this.createdOffer!.changeSeq);
      this.setSignalingState("have-local-offer");
    } else if (description.type === "answer") {
      this.setSignalingState("stable");
    } else if (description.type === "pranswer") {
      // The final answer reuses the restart credentials this pranswer
      // already signalled.
      this.secureManager.markStagedIceRestartApplied();
      this.negotiation.stopUnusedProposalChecks(
        this.topology.transportsOf(description),
      );
      this.negotiation.settle();
      this.setSignalingState("have-local-pranswer");
    }
    // The description decides which transports count (`isIdle`,
    // `isProposedLocally`).
    this.secureManager.updateIceConnectionState();
    // A signalingstatechange handler may close the connection.
    this.assertOpenAfterYield();
    // W3C: track events fire after signalingstatechange. An answer's commit
    // may still announce tracks (an m-line that gets its RIDs), so they are
    // released after it (below).
    if (description.type !== "answer") this.releaseTrackEvents();

    if (description.type === "offer") {
      this.secureManager.emitStagedIceCandidates();
    } else if (description.type === "answer") {
      this.secureManager.emitCommittedIceCandidates();
    }

    if (["offer", "answer", "pranswer"].includes(description.type)) {
      const prepared = this.negotiation.takePreparedCandidateTransports();
      const announced: typeof prepared = [];
      for (const transport of prepared) {
        const mediaIndex = description.media.findIndex(
          (media) =>
            this.negotiation.transportByMid.get(media.rtp.muxId ?? "") ===
            transport,
        );
        if (mediaIndex < 0) continue;
        announced.push(transport);
        for (const described of transport.iceTransport.localCandidates) {
          // Notify a copy: the transport's candidates also render the local
          // description, whose foundation must stay without "candidate:".
          const candidate = Object.assign(
            Object.create(Object.getPrototypeOf(described)),
            described,
            {
              sdpMid: description.media[mediaIndex].rtp.muxId,
              sdpMLineIndex: mediaIndex,
            },
          ) as typeof described;
          if (
            candidate.foundation &&
            !candidate.foundation.startsWith("candidate:")
          ) {
            candidate.foundation = `candidate:${candidate.foundation}`;
          }
          this.secureManager.onIceCandidate.execute(candidate);
        }
      }
      // テスト: tests/transport/iceGatheringCompletion.test.ts "a new BUNDLE owner transport trickles"
      const stillGathering = announced.filter(
        (transport) =>
          gatheringCompletion === "standard" &&
          transport.iceTransport.gatheringState === "gathering",
      );
      // テスト: tests/transport/iceGatheringCompletion.test.ts "%s: the events it had before its offer was applied are reported: %s"
      for (const transport of announced) {
        if (gatheringCompletion === "standard") {
          this.negotiation.markTrickling(transport);
        }
        const held = this.negotiation.takeHeldGatheringEvents(
          transport.iceTransport.id,
        );
        if (gatheringCompletion === "standard") {
          this.announceHeldGatheringEvents(held);
        }
      }
      if (prepared.length > 0 && stillGathering.length === 0) {
        this.endOfCandidates(gatheringCompletion);
      }
    }

    if (description.type === "answer") {
      await this.negotiation.commit();
      this.assertOpenAfterYield();
      this.completeEndedCurrentGenerations();
      this.releaseTrackEvents();
    }

    // The description is in place: a queued addIceCandidate need not wait
    // for the gathering below.
    this.markDescriptionApplied();
    this.localGatheringCompletion = gatheringCompletion;
    // テスト: iceGatheringError.test.ts「of a mocked agent: setLocalDescription succeeds」
    // テスト: tests/transport/iceGatheringCompletion.test.ts "the next operations do not wait for the gathering that trickles"
    await this.gatherCandidates(
      gatheringCompletion === "standard" ? "start" : "complete",
    ).catch((e) => {
      log("gatherCandidates failed", e);
    });
    this.assertOpenAfterYield();
    if (description.type === "answer") {
      await this.replaceEndedHpkeTransport();
      this.assertOpenAfterYield();
    }

    // connect transports
    if (description.type === "answer" || description.type === "pranswer") {
      if (description.type === "pranswer") {
        this.activation
          .connectPending()
          .catch((err) => log("pending connect failed", err));
      }
      this.connect().catch((err) => {
        log("connect failed", err);
        this.secureManager.setConnectionState("failed");
      });
    }

    this.sdpManager.setLocal(
      description,
      this.transceiverManager.getTransceivers(),
      this.sctpTransport,
      this.negotiation.transportByMid,
    );

    if (description.type === "answer")
      this.iceRestartRequest.settle(this.sdpManager.currentLocalDescription);
    // answerer の stop() は次の自分の offer で交渉する
    const hasUnnegotiatedStop =
      description.type === "answer" && this.settleStoppingTransceivers();
    // W3C "check if negotiation is needed": under "standard" pairing a remote
    // offer leaves an addTransceiver() transceiver unassociated (JSEP
    // 5.10), so returning to stable fires negotiationneeded for it.
    const hasUnassociatedTransceiver =
      description.type === "answer" &&
      this.config.transceiverPairing === "standard" &&
      this.transceiverManager
        .getTransceivers()
        .some((t) => t.mid == null && !t.stopping && !t.stopped);
    if (
      this.negotiationNeed.recheck ||
      hasUnnegotiatedStop ||
      hasUnassociatedTransceiver
    ) {
      this.negotiationNeed.schedule();
    }

    this.invalidateLastCreatedDescriptions();
    return description;
  }

  private async gatherCandidates(until: GatherUntil = "complete") {
    await this.secureManager.gatherCandidates(until);
  }

  /**
   * The local answer commits the codecs it answered for every live media
   * m-line of the remote offer: the sender, the receive codec / RTX tables, the
   * remote track codec and TWCC switch now, whatever changed them (a codec
   * preference, the remote offer or the payload types it uses). Pending
   * descriptions only added receive keys; the commit replaces the tables.
   */
  private commitAnsweredCodecs(answer: SessionDescription) {
    for (const transceiver of this.transceiverManager.getTransceivers()) {
      if (
        !transceiver.mid ||
        transceiver.codecs.length === 0 ||
        transceiver.stopping ||
        transceiver.stopped ||
        transceiver.pendingRejection
      ) {
        continue;
      }
      const remoteMedia = this.sdpManager.pendingRemoteDescription?.media.find(
        (media) => media.rtp.muxId === transceiver.mid && media.port !== 0,
      );
      if (remoteMedia && ["audio", "video"].includes(remoteMedia.kind)) {
        this.transceiverManager.commitAnswerCodecs(
          transceiver,
          remoteMedia,
          answer.media.find((media) => media.rtp.muxId === transceiver.mid)
            ?.direction,
        );
      }
    }
  }

  /** Always called on answer; see commitIceRestartIfAnyStaged on secureManager for why this is unconditional. */
  private async commitIceRestartIfAnyStaged() {
    this.negotiation.pinReplacedAssociations();
    this.applyingIceRestart = true;
    try {
      await this.secureManager.commitIceRestartIfAnyStaged();
    } finally {
      this.applyingIceRestart = false;
    }
  }

  async addIceCandidate(
    candidateMessage: RTCIceCandidate | RTCIceCandidateInit | null = {},
  ) {
    return this.enqueueDescriptionOperation(
      async () => {
        if (this.isClosed) {
          throw createWebRtcDomException("InvalidStateError", "is closed");
        }

        candidateMessage = normalizeEmptyCandidateMid(
          normalizeCandidateUfrag(candidateMessage),
        );
        if (!this.remoteDescription || !this.sdpManager._remoteDescription) {
          const ufrag = candidateMessage?.usernameFragment;
          if (this.negotiation.isRetiredRemoteUfrag(ufrag)) {
            throw createWebRtcDomException(
              "OperationError",
              "ICE generation was rolled back or replaced",
            );
          }
          this.remoteCandidates.queued.push(candidateMessage);
          return;
        }
        await this.remoteCandidates.apply(candidateMessage);
      },
      { afterApplied: true },
    );
  }

  /**
   * Request an ICE restart (W3C `restartIce`): the next `createOffer()`
   * carries new ICE credentials and fires `negotiationneeded`.
   *
   * The restarted generation gathers with the current configuration, so
   * `setConfiguration({ iceServers })` followed by `restartIce()` rotates
   * STUN/TURN servers or credentials: the new TURN allocation authenticates
   * with the new credentials and the old allocation is released. Media keeps
   * flowing on the current pair until the restart is committed by the answer.
   */
  restartIce() {
    this.iceRestartRequest.request(
      this.sdpManager.currentLocalDescription,
      this.sdpManager.pendingLocalDescription,
    );
    this.needNegotiation();
  }

  async setRemoteDescription(sessionDescription: RTCSessionDescriptionInit) {
    return this.holdEarlyMessagesUntilSettled(
      this.enqueueSetRemoteDescription(sessionDescription),
    );
  }

  private enqueueSetRemoteDescription(
    sessionDescription: RTCSessionDescriptionInit,
  ) {
    return this.enqueueDescriptionOperation(() =>
      this.holdTrackEvents(async () => {
        if (sessionDescription instanceof SessionDescription) {
          sessionDescription = sessionDescription.toSdp();
        }

        await this.waitForPendingDescriptionTask();

        if (sessionDescription.type === "rollback") {
          this.negotiation.retireRemoteGeneration(
            this.sdpManager.pendingRemoteDescription,
          );
          this.sdpManager.setRemoteDescription(
            sessionDescription,
            this.signalingState,
          );
          this.secureManager.rollbackStagedIceRestart();
          await this.rollbackNegotiation();
          this.assertOpenAfterYield();
          this.setSignalingState("stable");
          this.negotiationNeed.discardPendingOffer();
          if (this.negotiationNeed.recheck || this.needRestart) {
            this.negotiationNeed.schedule();
          }
          this.invalidateLastCreatedDescriptions();
          return;
        }

        if (!sessionDescription.type || !sessionDescription.sdp) {
          throw createWebRtcDomException(
            "OperationError",
            "Invalid remote description",
          );
        }
        const previousPending = this.sdpManager.pendingRemoteDescription;
        if (
          previousPending?.type === sessionDescription.type &&
          previousPending.toJSON().sdp === sessionDescription.sdp
        ) {
          return;
        }

        // Validate the whole proposal before implicit rollback, publication or any
        // media/transport mutation. A rejected proposal leaves the old transaction.
        const remoteSdp = this.sdpManager.parseSdp({
          sdp: sessionDescription.sdp,
          isLocal: false,
          signalingState: this.signalingState,
          type: sessionDescription.type,
        });
        const { hpke } = this.secureManager;
        if (!hpke) remoteSdp.hpke = [];
        else if (remoteSdp.type === "pranswer") throw hpkePranswerError();
        else if (remoteSdp.type === "offer") hpke.assertRemoteOffer(remoteSdp);
        // An answer / pranswer has its codecs judged during validation; the
        // plan validation judged is the plan applied.
        const { newAssociations, answerCodecPlan } =
          this.validator.validateRemote(remoteSdp, this.signalingState, () =>
            this.remoteMedia.planCodecs(remoteSdp),
          );

        const needsImplicitLocalRollback =
          sessionDescription.type === "offer" &&
          ["have-local-offer", "have-local-pranswer"].includes(
            this.signalingState,
          );
        // Resolve codec compatibility before implicit rollback or any transaction
        // mutation, then pass the same plan into the staged m-line application.
        // The plan pairs m-lines with the transceivers as the application will
        // see them after the implicit rollback / replacement / revert, so both
        // pair every m-line with the same transceiver.
        const codecPlan =
          answerCodecPlan ??
          this.remoteMedia.planCodecs(
            remoteSdp,
            remoteSdp.type === "offer"
              ? this.negotiation.pairingViewForRemoteOffer(
                  remoteSdp,
                  needsImplicitLocalRollback
                    ? "rollback"
                    : this.signalingState === "have-remote-offer"
                      ? "replace"
                      : undefined,
                )
              : undefined,
          );

        // Queued candidates are placed against the parsed proposal before any
        // state changes or application events (track, transceiver) fire.
        // Only a non-empty queue awaits, so ordinary offers keep their timing.
        if (this.remoteCandidates.queued.length > 0) {
          await this.remoteCandidates.validateQueued(remoteSdp);
          this.assertOpenAfterYield();
        }

        // The last check: opening the encapsulated secret uses up the key
        if (remoteSdp.type === "answer") hpke?.openRemoteAnswer(remoteSdp);

        if (needsImplicitLocalRollback) {
          this.negotiation.retireRemoteGeneration(
            this.sdpManager.pendingRemoteDescription,
          );
          this.sdpManager.rollbackLocalDescription(this.signalingState);
          this.secureManager.rollbackStagedIceRestart();
          await this.rollbackNegotiation();
          this.assertOpenAfterYield();
          this.negotiationNeed.discardPendingOffer();
          this.negotiationNeed.recheck = true;
          this.setSignalingState("stable");
          // The implicit rollback's "stable" is observable on its own: yield a
          // task so handlers run before the offer moves to have-remote-offer.
          await new Promise<void>((resolve) => setImmediate(resolve));
          this.assertOpenAfterYield();
        }
        if (
          remoteSdp.type === "offer" &&
          this.signalingState === "have-remote-offer"
        ) {
          // A replacement offer retires the old proposal before it can donate
          // transceivers, routes or candidates to the new revision.
          this.negotiation.retireRemoteGeneration(
            this.sdpManager.pendingRemoteDescription,
          );
          await this.negotiation.replace(remoteSdp);
          this.assertOpenAfterYield();
          this.secureManager.rollbackStagedIceRestart();
          this.sdpManager.pendingRemoteDescription = undefined;
        }
        if (
          remoteSdp.type === "offer" &&
          this.signalingState !== "have-remote-offer"
        ) {
          this.negotiation.begin();
        }
        this.negotiation.validate();
        this.negotiation.prepare();
        if (remoteSdp.type !== "pranswer") {
          this.negotiation.stageNewDtlsAssociations(newAssociations);
        }

        // Pre-validation rejects every known failure before this point. Should
        // applying still throw, undo this operation's own changes so no partial
        // application stays. An offer rolls its transaction back to stable (a
        // replacement offer has already released the previous proposal); an
        // answer or pranswer returns to the checkpoint of its pending offer.
        const openedHere = remoteSdp.type === "offer";
        const checkpoint = this.negotiation.checkpoint();
        try {
          if (remoteSdp.type === "answer" || remoteSdp.type === "pranswer") {
            this.negotiation.discardStagedRemoteAnswer();
          }
          if (remoteSdp.type === "answer") {
            this.topology.applyPending(remoteSdp);
          }

          const {
            preserveCurrentTransport,
            transportUpdates,
            endOfCandidates,
            provisionalIce,
            associated,
          } = this.remoteMedia.apply(remoteSdp, codecPlan);

          if (remoteSdp.type === "answer") {
            // Every answer reaches this point, but it only actually restarts
            // ICE on transports that staged a restart for the applied offer
            // (see commitIceRestartIfAnyStaged). Run after every fallible step
            // and before its remote ICE parameters apply, so only the
            // generation the applied offer carries is switched.
            this.secureManager.discardUnappliedIceRestart();
            await this.commitIceRestartIfAnyStaged();
            this.assertOpenAfterYield();
          }
          for (const update of transportUpdates) await update();
          this.sctpManager.applyDeferredRemoteSctp();
          for (const iceTransport of new Set(endOfCandidates)) {
            iceTransport.deliverRemoteCandidate(undefined);
          }
          if (preserveCurrentTransport) {
            await this.remoteCandidates.deliverSameGenerationDescription(
              remoteSdp,
            );
            this.assertOpenAfterYield();
          }
          // A description that repeats an ICE generation which already ended
          // on its transport records that end too, so it cannot become current
          // promising candidates the live transport no longer accepts.
          this.remoteCandidates.completeSharedTransportMedia(
            remoteSdp,
            remoteSdp.media.map((_, index) => index),
          );
          for (const [iceTransport, media] of provisionalIce) {
            await this.activation.applyProvisionalIce(iceTransport, media);
            this.assertOpenAfterYield();
          }

          if (remoteSdp.type === "answer") {
            // answer に含まれない既存 m-line は remote 起因の停止として確定する。
            // 適用していない createOffer が予約しただけの MID (answer する offer にも
            // current にも m-line がない) は m-line を持たないので停止せず、予約を
            // 外す (確定した session の後の remote offer がその MID を使える)。その
            // offer を後で適用するときは生成記録から MID を取り直す。
            const described = new Set(
              [
                this.sdpManager.pendingLocalDescription,
                this.sdpManager.currentLocalDescription,
              ].flatMap(
                (description) =>
                  description?.media.map((media) => media.rtp.muxId) ?? [],
              ),
            );
            for (const transceiver of this.transceiverManager.getTransceivers()) {
              if (
                associated.has(transceiver) ||
                transceiver.mid == undefined ||
                transceiver.stopped
              ) {
                continue;
              }
              if (described.has(transceiver.mid)) {
                transceiver.commitStopped({ rejected: true });
              } else {
                transceiver.mid = null;
                transceiver.mLineIndex = undefined;
              }
            }
            // SCTP の予約だけの MID も同じく外す。
            const sctp = this.sctpTransport;
            if (sctp?.mid != undefined && !described.has(sctp.mid)) {
              sctp.mid = undefined;
              sctp.mLineIndex = undefined;
            }
          }
        } catch (error) {
          // A failed description drops the sctp-port it deferred.
          // Test: tests/issue/927.test.ts "a deferred remote sctp-port of a failed handover answer does not reach the next description"
          this.sctpManager.discardDeferredRemoteSctp();
          // close() already released everything: recovery would only create
          // state (or transports) on a closed connection.
          if (this.isClosed) throw error;
          if (openedHere) {
            this.secureManager.rollbackStagedIceRestart();
            await this.rollbackNegotiation();
            if (this.isClosed) throw error;
            if (this.signalingState !== "stable")
              this.setSignalingState("stable");
          } else {
            await this.negotiation.restoreCheckpoint(checkpoint);
          }
          throw error;
        }

        this.assignDataChannelIds(remoteSdp);

        if (remoteSdp.type === "offer") {
          this.sdpManager.applyRemoteDescription(remoteSdp);
          this.negotiation.settle();
          this.setSignalingState("have-remote-offer");
        } else if (remoteSdp.type === "answer") {
          this.secureManager.installHpkeKeys(
            hpke?.commitRemoteAnswer(remoteSdp),
          );
          this.sdpManager.applyRemoteDescription(remoteSdp);
          await this.negotiation.commit();
          this.assertOpenAfterYield();
          await this.replaceEndedHpkeTransport();
          this.assertOpenAfterYield();
          this.completeEndedCurrentGenerations();
          this.setSignalingState("stable");
          // Candidates a committed ICE restart gathered with changed servers.
          this.secureManager.emitCommittedIceCandidates();
        } else if (remoteSdp.type === "pranswer") {
          this.sdpManager.applyRemoteDescription(remoteSdp);
          this.negotiation.stopUnusedProposalChecks(
            this.topology.transportsOf(remoteSdp),
          );
          this.negotiation.settle();
          this.setSignalingState("have-remote-pranswer");
        }
        // The answer decides which transports count (`isIdle`).
        if (remoteSdp.type !== "offer") {
          this.secureManager.updateIceConnectionState();
        }
        // A signalingstatechange handler may close the connection; otherwise
        // the description's track events fire now (W3C: after
        // signalingstatechange).
        this.assertOpenAfterYield();
        this.releaseTrackEvents();

        await this.remoteCandidates.flushQueued();
        this.assertOpenAfterYield();

        // connect transports
        if (remoteSdp.type === "answer" || remoteSdp.type === "pranswer") {
          log("caller start connect");
          if (remoteSdp.type === "pranswer") {
            this.activation
              .connectPending()
              .catch((err) => log("pending connect failed", err));
          }
          this.connect().catch((err) => {
            log("connect failed", err);
            this.secureManager.setConnectionState("failed");
          });
        }

        this.negotiationneeded = false;
        if (remoteSdp.type === "answer") {
          // 確定した local offer が反映していた変更は交渉済みになる
          this.negotiationNeed.commitPendingOffer();
        }
        if (remoteSdp.type === "answer")
          this.iceRestartRequest.settle(
            this.sdpManager.currentLocalDescription,
          );
        const hasUnnegotiatedStop =
          remoteSdp.type === "answer" && this.settleStoppingTransceivers();
        if (this.negotiationNeed.recheck || hasUnnegotiatedStop) {
          this.negotiationNeed.schedule();
        }
        this.invalidateLastCreatedDescriptions();
      }),
    );
  }

  /**
   * An applied answer left no m-line, which ends the SDP HPKE transport on both
   * sides. Transceivers and the SCTP transport the application added meanwhile
   * still share it here; they move to a new one that the next exchange keys.
   * @see tests/pbt/sdpHpkeRenegotiation/sdpHpkeRenegotiationProperty.test.ts "media added while the last m-line is stopped gets a new exchange"
   */
  private async replaceEndedHpkeTransport() {
    const ended = this.secureManager.endedHpkeTransport;
    if (!ended) return;
    // The new transport has not gathered: `iceGatheringState` leaves `complete`
    await this.secureManager.holdIceGatheringState(async () => {
      const replacement = this.findOrCreateTransport(true);
      for (const transceiver of this.transceiverManager.getTransceivers()) {
        if (transceiver.dtlsTransport === ended && !transceiver.stopped) {
          transceiver.setDtlsTransport(replacement);
        }
      }
      if (this.sctpTransport?.dtlsTransport === ended) {
        this.sctpTransport.setDtlsTransport(replacement);
      }
      await ended.stop();
    });
  }

  /**
   * The committed remote description now lies on the committed transports.
   * A generation that already ended on one of them is ended for every
   * m-line it carries there too, also one the proposal had split off but
   * that the answer kept on the same transport.
   */
  private completeEndedCurrentGenerations() {
    const current = this.sdpManager.currentRemoteDescription;
    if (!current) return;
    this.remoteCandidates.completeSharedTransportMedia(
      current,
      current.media.map((_, index) => index),
    );
  }

  /**
   * remote description の transport 所有で使う独立 transport (別 ICE credentials) を作る。
   * rollback で使われなくなれば transaction が閉じる。
   */
  private createOwnerTransport() {
    const transport = this.findOrCreateTransport(true);
    this.negotiation.rememberOwnerTransport(transport);
    return transport;
  }

  addTransceiver(
    trackOrKind: Kind | MediaStreamTrack,
    options: Partial<TransceiverOptions> = {},
  ) {
    const dtlsTransport = this.findOrCreateTransport();
    const transceiver = this.transceiverManager.addTransceiver(
      trackOrKind,
      dtlsTransport,
      options,
    );

    this.secureManager.updateIceConnectionState();
    this.needNegotiation();

    return transceiver;
  }

  // todo fix
  addTrack(track: MediaStreamTrack, ...streams: MediaStream[]): RTCRtpSender {
    if (this.isClosed) {
      throw createWebRtcDomException("InvalidStateError", "is closed");
    }
    const transceiver = this.transceiverManager.addTrack(track, streams, () =>
      this.findOrCreateTransport(),
    );
    if (!transceiver.dtlsTransport) {
      const dtlsTransport = this.findOrCreateTransport();
      transceiver.setDtlsTransport(dtlsTransport);
    }
    this.needNegotiation();
    return transceiver.sender;
  }

  /** W3C operations chain: createAnswer is ordered with SLD/SRD calls. */
  createAnswer() {
    return this.enqueueDescriptionOperation(() => this.createAnswerNow());
  }

  /** createAnswer body; call directly only from inside a queued operation. */
  private async createAnswerNow() {
    this.assertNotClosed();

    await this.secureManager.ensureCerts();

    const currentRemote = this.sdpManager.currentRemoteDescription;
    const pendingOffer = this.sdpManager.pendingRemoteDescription;
    if (currentRemote && pendingOffer?.type === "offer") {
      // An ICE restart keeps the DTLS association (RFC 8842): stage the new
      // generation on the existing ICE transport of each BUNDLE owner whose
      // credentials changed. A MID that moves to a new owner (BUNDLE split)
      // brings its credentials to its own pending transport instead, so the
      // transport it leaves is not restarted.
      const restarted = new Set<RTCIceTransport>();
      for (const [owner, plan] of this.topology.planPending(pendingOffer)
        .owners) {
        const live = plan.reuse?.iceTransport;
        const proposed = pendingOffer.media.find(
          (media) => media.rtp.muxId === owner,
        )?.iceParams?.usernameFragment;
        const committed = live?.getRemoteParameters()?.usernameFragment;
        if (live && proposed && committed && proposed !== committed) {
          restarted.add(live);
        }
      }
      this.secureManager.stageIceRestart(restarted, {
        answering: pendingOffer,
      });
    }

    await this.topology.preparePending();

    // setCodecPreferences() は negotiated codec と分けて保持される。
    // Answer SDP 用の候補だけを再解決し、送受信の live table は commit まで触らない。
    for (const transceiver of this.transceiverManager.getTransceivers()) {
      if (!transceiver.needsCodecResolution) continue;
      if (
        transceiver.pendingRejection ||
        transceiver.stopping ||
        transceiver.stopped
      ) {
        continue;
      }
      const remoteDescription = this.sdpManager.pendingRemoteDescription;
      const remoteMedia =
        remoteDescription?.media.find(
          (media) =>
            media.rtp.muxId != undefined &&
            media.rtp.muxId === transceiver.mid &&
            media.kind === transceiver.kind,
        ) ??
        (transceiver.mLineIndex != undefined
          ? remoteDescription?.media[transceiver.mLineIndex]
          : undefined);
      if (remoteMedia && ["audio", "video"].includes(remoteMedia.kind)) {
        // The live sender/receiver tables follow at the local answer commit
        // (commitAnswerCodecs), so pending RTP keeps the current codecs.
        this.transceiverManager.refreshAnswerCodecs(transceiver, remoteMedia);
      } else {
        this.transceiverManager.assignTransceiverCodecs(transceiver);
        // A negotiated m-line keeps the offer's header extensions, also when
        // none of them survived the remote range / config check (empty is a
        // result, not an unassigned transceiver). Only an m-line outside the
        // offer takes the configured extensions.
        this.transceiverManager.assignConfiguredHeaderExtensions(
          transceiver,
          this.sdpManager.sessionHeaderExtensions(
            this.transceiverManager.getTransceivers(),
          ),
        );
      }
    }

    const description = this.sdpManager.buildAnswerSdpForAssociation({
      transceivers: this.transceiverManager.getTransceivers(),
      sctpTransport: this.sctpTransport,
      signalingState: this.signalingState,
      transportByMid: this.negotiation.transportByMid,
      startsNewDtlsAssociation: (transport) =>
        this.negotiation.startsNewDtlsAssociation(transport),
    });
    const offer = this.sdpManager.pendingRemoteDescription;
    if (offer) this.secureManager.hpke?.describeAnswer(description, offer);
    const createdAnswer = description.toJSON();
    this.lastCreatedAnswer = createdAnswer;
    return createdAnswer;
  }

  /**
   * A description operation resumes after an await or after an event it
   * fired: when close() ran in the meantime (an event handler, a timer) it
   * stops before changing anything, and the operation fails with
   * InvalidStateError (W3C).
   */
  private assertOpenAfterYield() {
    this.assertNotClosed();
  }

  private assertNotClosed() {
    if (this.isClosed) {
      throw createWebRtcDomException(
        "InvalidStateError",
        "RTCPeerConnection is closed",
      );
    }
  }

  /**
   * W3C webrtc-pc "set the session description": the `track` events of a
   * description fire after the description and the signaling state are
   * updated and `signalingstatechange` fired, so a `track` handler already
   * sees the m-line of `transceiver.mid` in `remoteDescription` (browser
   * libraries read the codec from it there). The operation's track
   * notifications are held while it runs and released by
   * releaseTrackEvents() once its state is updated (or when it succeeds);
   * a failed operation fires none: its rollback restores the announced
   * tracks, and a notice still held when it fails (after a commit) is
   * forgotten, so the next commit announces the track
   * (TransceiverManager.discardTrackNotices).
   * @see tests/negotiation/cases/trackEventOrder.test.ts
   */
  private async holdTrackEvents<T>(operation: () => Promise<T>): Promise<T> {
    this.heldTrackEvents = [];
    try {
      const result = await operation();
      this.releaseTrackEvents();
      return result;
    } catch (error) {
      const held = this.heldTrackEvents;
      this.heldTrackEvents = undefined;
      if (held) this.transceiverManager.discardTrackNotices(held);
      throw error;
    } finally {
      this.heldTrackEvents = undefined;
    }
  }

  /** Fires the held `track` events; later ones of the operation fire at once. */
  private releaseTrackEvents() {
    const held = this.heldTrackEvents;
    this.heldTrackEvents = undefined;
    if (!held) return;
    for (const notice of held) {
      // A track handler may close the connection: the rest do not fire.
      if (this.isClosed) return;
      this.dispatchTrackEvent(notice);
    }
  }

  private dispatchTrackEvent({ track, streams, transceiver }: TrackNotice) {
    const event = new RTCTrackEvent({
      track,
      streams,
      transceiver,
      receiver: transceiver.receiver,
    });
    // Each listener is isolated, as for the other notifications: an
    // application handler that throws must not stop the other listeners,
    // the remaining track events, nor the rest of the description operation.
    // Test: tests/negotiation/cases/trackEventOrder.test.ts "a throwing track listener stops neither the other listeners, the other tracks nor the operation"
    const onError = (error: unknown) => log("track listener failed", error);
    this.onTrack.executeIsolated(onError, track);
    this.emitIsolated(onError, "track", event);
    notifySafely(log, "ontrack", () => this.ontrack?.(event));
  }

  private setSignalingState(state: RTCSignalingState) {
    // "closed" is final: an operation still finishing after close() must not
    // move the state back.
    if (this.signalingState === state || this.signalingState === "closed") {
      return;
    }
    log("signalingStateChange", state);
    this.signalingState = state;
    this.signalingStateChange.execute(state);
    if (this.onsignalingstatechange) {
      this.onsignalingstatechange(new globalThis.Event("signalingstatechange"));
    }
    this.emit("signalingstatechange");
  }

  private createPeerConnectionStats(timestamp: number): RTCPeerConnectionStats {
    return {
      type: "peer-connection",
      id: generateStatsId("peer-connection", this.id),
      timestamp,
      dataChannelsOpened: this.sctpManager.dataChannelsOpened,
      dataChannelsClosed: this.sctpManager.dataChannelsClosed,
    };
  }

  async getStats(selector?: MediaStreamTrack | null): Promise<RTCStatsReport> {
    const timestamp = getStatsTimestamp();
    const stats: RTCStats[] = [];

    if (!selector) {
      stats.push(this.createPeerConnectionStats(timestamp));
    }

    stats.push(...this.transceiverManager.collectStats(timestamp));

    const transportStats = await this.secureManager.getStats(timestamp);
    stats.push(...transportStats);

    if (!selector && this.sctpTransport) {
      const dataChannelStats = await this.sctpManager.getStats(timestamp);
      if (dataChannelStats) {
        stats.push(...dataChannelStats);
      }
    }

    if (!selector) {
      return buildStatsReport(stats);
    }

    return buildStatsReport(
      stats,
      this.transceiverManager.getStatsRootIds(selector),
    );
  }

  /**
   * `"closed"` is final: a description operation that close() overtook
   * rejects with InvalidStateError and changes nothing more, and every
   * transport only the negotiation holds (proposal, pending-only, prepared)
   * stops with the live ones.
   */
  async close() {
    if (this.isClosed) return;

    this.isClosed = true;
    this.remoteCandidates.queued.length = 0;
    this.setSignalingState("closed");

    this.transceiverManager.close();

    // W3C close(): SCTP / DTLS / connectionState は同期に closed（statechange なし）。
    // 送信（SCTP ABORT → close_notify → ICE 停止）はこの後の非同期部分で行う。
    this.sctpManager.markClosed();
    this.secureManager.markClosed();

    // SCTP ABORT は DTLS/ICE が生きている間に送る（close は abrupt であり SHUTDOWN ではない）
    await this.sctpManager.close();
    await this.negotiation.dispose();
    await this.secureManager.close();

    // 公開 Event を完了させ、購読者・クロージャが PeerConnection を保持し続けないようにする
    this.completePeerEvents();

    log("peerConnection closed");
  }

  private completePeerEvents() {
    const events = [
      this.onDataChannel,
      this.iceGatheringStateChange,
      this.iceConnectionStateChange,
      this.signalingStateChange,
      this.connectionStateChange,
      this.onTransceiverAdded,
      this.onRemoteTransceiverAdded,
      this.onIceCandidate,
      this.onIceCandidateError,
      this.onIceGatheringError,
      this.onNegotiationneeded,
    ] as const;
    for (const event of events) {
      if (!event.ended) {
        event.complete();
      }
    }
  }
}

export interface RTCLocalSessionDescriptionInit
  extends RTCSessionDescriptionInit {
  type?: Exclude<RTCSessionDescriptionInit["type"], "rollback"> | "rollback";
}

/** Same payload types with the same codec, in the same order. */
function sameCodecList(
  a: readonly RTCRtpCodecParameters[],
  b: readonly RTCRtpCodecParameters[],
) {
  return (
    a.length === b.length &&
    a.every(
      (codec, index) =>
        codec.payloadType === b[index].payloadType &&
        codec.mimeType.toLowerCase() === b[index].mimeType.toLowerCase() &&
        (codec.parameters ?? "") === (b[index].parameters ?? ""),
    )
  );
}

const hpkePranswerError = () =>
  createWebRtcDomException(
    "NotSupportedError",
    "pranswer is unsupported with dtls.experimentalPeerAuthentication sdp-hpke-*",
  );
