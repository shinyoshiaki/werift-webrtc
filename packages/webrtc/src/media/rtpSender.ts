/**
   [10 Nov 1995 11:33:25.125 UTC]       [10 Nov 1995 11:33:36.5 UTC]
   n                 SR(n)              A=b710:8000 (46864.500 s)
   ---------------------------------------------------------------->
                      v                 ^
   ntp_sec =0xb44db705 v               ^ dlsr=0x0005:4000 (    5.250s)
   ntp_frac=0x20000000  v             ^  lsr =0xb705:2000 (46853.125s)
     (3024992005.125 s)  v           ^
   r                      v         ^ RR(n)
   ---------------------------------------------------------------->
                          |<-DLSR->|
                           (5.250 s)
        
   A     0xb710:8000 (46864.500 s)
   DLSR -0x0005:4000 (    5.250 s)
   LSR  -0xb705:2000 (46853.125 s)
   -------------------------------
   delay 0x0006:2000 (    6.125 s)
        
Figure 2: Example for round-trip time computation
 */

import { randomBytes, randomUUID } from "crypto";
import { setTimeout } from "timers/promises";
import { codecParametersFromString } from "..";
import { createWebRtcDomException } from "../errors";
import { Event, random16, uint16Add } from "../imports/common";
import {
  appendRfc3550Padding,
  buildSendHeaderExtensions,
  createRtxPaddingPacket,
  debug,
  type ExtensionProfile,
  ExtensionProfiles,
  FullIntraRequest,
  fitsOneByteExtensionForm,
  fitsTwoByteExtensionForm,
  GenericNack,
  isPaddingOnlyRtpPacket,
  isTwoByteExtensionProfile,
  mapForwardedHeaderExtensions,
  PictureLossIndication,
  ReceiverEstimatedMaxBitrate,
  RedEncoder,
  RTP_EXTENSION_URI,
  type RtcpPacket,
  RtcpPayloadSpecificFeedback,
  RtcpRrPacket,
  RtcpSourceDescriptionPacket,
  RtcpSrPacket,
  RtcpTransportLayerFeedback,
  RtpContinuity,
  type RtpHeader,
  RtpPacket,
  SourceDescriptionChunk,
  SourceDescriptionItem,
  selectSendExtensionProfile,
  sendStreamNeedsTwoByteForm,
  stampHopByHopExtensions,
  TransportWideCC,
  wrapRtx,
} from "../imports/rtp";
import type { RTCDtlsTransport } from "../transport/dtls";
import type { Kind } from "../types/domain";
import { milliTime, ntpTime } from "../utils";
import { isCodecCompatible } from "./codecCompatibility";
import type {
  RTCRtpCodecDictionary,
  RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
  RTCRtpSendParameters,
} from "./parameters";
import {
  assertRtpHeaderExtensionMode,
  type DroppedHeaderExtensionStats,
  type RtpHeaderExtensionMode,
} from "./rtpHeaderExtensionMode";
import {
  type BandwidthEstimator,
  type CongestionEventsCompatibility,
  isProbePacingController,
  needsPacedSendPath,
  type ProbeClusterConfig,
} from "./sender/bandwidthEstimator";
import { EstimatorBinding } from "./sender/estimatorBinding";
import { MediaSourceRegistry } from "./sender/mediaSourceRegistry";
import {
  type OutgoingMeta,
  OutgoingQueue,
  type SendQueueOptions,
  type SendQueueOverflow,
  type SendQueueStats,
} from "./sender/outgoingQueue";
import { PaddingInjector } from "./sender/padding";
import {
  type PendingRtpOptions,
  PendingRtpQueue,
  resolvePendingRtpOptions,
} from "./sender/pendingRtp";
import {
  RetransmissionBudget,
  type RetransmissionBudgetOptions,
  type RetransmissionBudgetStats,
} from "./sender/retransmissionBudget";
import {
  RetransmissionHistory,
  type RetransmissionHistoryOptions,
  type RetransmissionHistoryStats,
} from "./sender/retransmissionHistory";
import { estimateOutgoingBytes, sendDtlsRtp } from "./sender/rtpWire";
import {
  LightweightBandwidthEstimator,
  type SentInfo,
} from "./sender/senderBWE";
import { SenderStatistics, senderStatsIds } from "./sender/senderStats";
import { MediaPacer, waitForProbeSendTime } from "./sender/sendPacer";
import { SendQueueTarget } from "./sender/sendQueueTarget";
import { WrittenRtpTimeline } from "./sender/writtenTimeline";
import {
  buildStatsReport,
  getStatsTimestamp,
  type RTCStats,
  type RTCStatsReport,
} from "./stats";
import {
  captureTrackSourceCodecs,
  getTrackSourceCodecs,
  type MediaStream,
  type MediaStreamTrack,
} from "./track";

export type {
  SendQueueOptions,
  SendQueueOverflow,
  SendQueueStats,
} from "./sender/outgoingQueue";
export type { PendingRtpOptions } from "./sender/pendingRtp";
export type {
  RetransmissionBudgetOptions,
  RetransmissionBudgetStats,
} from "./sender/retransmissionBudget";
export type {
  RetransmissionHistoryOptions,
  RetransmissionHistoryStats,
} from "./sender/retransmissionHistory";

const log = debug("werift:packages/webrtc/src/media/rtpSender.ts");
const redPacketLog = debug("packages/rtp/src/rtp/red/packet.ts");

/** Options of {@link RTCRtpSender.sendRtp} (werift extension). */
export type SendRtpOptions = {
  /**
   * The ID → URI list of the m-line the packet was received on, normally
   * `info.headerExtensions` of {@link MediaStreamTrack.onReceiveRtp}. Its
   * header extensions are then sent under the IDs this sender negotiated for
   * the same URIs. When omitted, the packet's IDs are read as this sender's.
   * `replaceTrack(receivedTrack)` does this without the option.
   * @see tests/media/headerExtensionForwarding.test.ts
   */
  sourceHeaderExtensions?: readonly { id: number; uri: string }[];
};

/** How {@link RTCRtpSender} sends one packet (internal). */
type SendRtpInternalOptions = {
  injectProbePadding?: boolean;
  forceProbeTag?: boolean;
  /**
   * Padding-only packet on the RTX SSRC. Takes the next RTX sequence at
   * send time and never touches the media sequence / timestamp mapping.
   */
  isProbePadding?: boolean;
  /**
   * RTX / same-SSRC retransmission. Keep wrapRtx identity (ssrc / PT /
   * RTX sequence). Still allocate a **new** transport-wide seq.
   */
  isRetransmission?: boolean;
  /** Source epoch at sendRtp acceptance; stale media is dropped. */
  sourceEpoch?: number;
  /** See {@link SendRtpOptions.sourceHeaderExtensions}. */
  sourceHeaderExtensions?: SendRtpOptions["sourceHeaderExtensions"];
  /** Called once the packet was written to the DTLS transport. */
  onWritten?: () => void;
  /**
   * Retransmission only: the send format epoch it was taken from the
   * history under; dropped when a negotiation changed it meanwhile.
   */
  sendFormatEpoch?: number;
  /**
   * Retransmission only: true once it must not be sent (too old, or its
   * budget was revoked). Checked when it leaves the queue, while it waits
   * for pacing and before the write.
   */
  isCancelled?: () => boolean;
  /** Called after the last check, right before the DTLS write. */
  onWriteStart?: () => void;
};

/** One packet on its way through the send path. */
type OutgoingRtp = {
  readonly rtp: RtpPacket;
  readonly opts: SendRtpInternalOptions;
  readonly sendClockRate: number;
  /** BWE generation and estimator at the send start. */
  readonly generation: number;
  readonly estimator: BandwidthEstimator;
  readonly twccOn: boolean;
  readonly paced: boolean;
  /** Of the packet as given, before the rewrite. */
  readonly inputSequenceNumber: number;
  readonly inputTimestamp: number;
  reservedClusterId: number | undefined;
  /** The payload type and the RED decision belong to this epoch. */
  sendFormatEpoch: number;
  useRed: boolean;
  passesGenericBlock: boolean;
  constructedBytes: number;
  packetWideSeq: number | undefined;
};

export type RTCRtpSenderOptions = {
  /**
   * Initial send-side bandwidth estimator. When omitted, the default is
   * {@link LightweightBandwidthEstimator}. {@link RTCPeerConnection} passes the
   * instance created from {@link PeerConfig.bandwidthEstimator}.
   */
  bandwidthEstimator?: BandwidthEstimator;
  /** Pending RTP cache. Disabled by default. Pass `true` or `{ maxLength }` to enable. */
  pendingRtp?: boolean | PendingRtpOptions;
  /**
   * Bounds of the NACK retransmission history (werift extension). Default:
   * the last 128 media packets, no age limit.
   * @see tests/media/retransmissionHistory.test.ts
   */
  retransmissionHistory?: RetransmissionHistoryOptions;
  /**
   * Bitrate and age limits of NACK retransmissions (werift extension).
   * Default: no limit, retransmissions and media are sent in order.
   * @see tests/media/retransmissionBudget.test.ts
   */
  retransmissionBudget?: RetransmissionBudgetOptions;
  /**
   * Limits of the paced (GCC) send queue (werift extension).
   * @see tests/media/sendQueue.test.ts
   */
  sendQueue?: SendQueueOptions;
  /**
   * How the header extensions of given packets are sent. Default
   * `"standard"`. See {@link RtpHeaderExtensionMode}.
   * @see tests/media/rtpSender.test.ts "passthrough モードでは extmap-allow-mixed 未交渉でも one-byte に収まらない転送要素を残し、そのパケットだけ two-byte にする"
   */
  rtpHeaderExtensionMode?: RtpHeaderExtensionMode;
  /**
   * The `media-source` stats of the connection this sender belongs to. When
   * omitted, the sender keeps its own for its track.
   * @internal
   */
  mediaSources?: MediaSourceRegistry;
};

/** A retransmission from its NACK until it is handed to the transport. */
type WaitingRetransmission = {
  /** True once it must not be written: finished, expired or revoked. */
  isCancelled: () => boolean;
  /** Settle it once: count why it was not written and return its budget. */
  finish: () => void;
};

// RTCRtpSender sends one media stream: negotiation parameters, track binding,
// the RTP send path, RTCP feedback and stats. Parts with their own state live
// in ./sender/ (internal, not exported):
//
// - estimatorBinding.ts: the bandwidth estimator, its generation and process timer
// - outgoingQueue.ts / sendPacer.ts: the GCC send FIFO and pacing
// - sendQueueTarget.ts: encoder bitrate from the estimate and the send FIFO
// - padding.ts: probe / loss padding drain on the RTX stream
// - pendingRtp.ts: RTP held until DTLS connects
// - retransmissionHistory.ts: sent media packets kept for NACK
// - retransmissionBudget.ts: bitrate / age limits of retransmissions
// - mediaSourceRegistry.ts: media-source stats IDs, shared by a connection's senders
// - senderStats.ts: counters, reception reports, Sender Reports, stats
// - rtpWire.ts: send FIFO size estimate and the DTLS write
// Generic RTP pieces (RtpContinuity, header extension rebuild / hop-by-hop
// stamping, RTX padding packets, RED size estimate) live in werift-rtp.
export class RTCRtpSender {
  public trackOrKind: Kind | MediaStreamTrack;

  readonly type = "sender";
  readonly kind: Kind;
  readonly ssrc = randomBytes(4).readUInt32BE(0);
  readonly rtxSsrc = randomBytes(4).readUInt32BE(0);
  /**
   * The track ID of this sender in SDP (`a=msid:<stream id> <trackId>`) and in
   * the IDs of its RTP stats. It stays the same when the track is replaced
   * (RFC 9429 §5.2.2) and is not the `id` of the attached track, which
   * attaching does not change ({@link MediaStreamTrack.id}).
   * @see tests/integrate/getStats.test.ts "replaceTrack keeps the a=msid of the offer"
   */
  readonly trackId = randomUUID().toString();
  readonly onReady = new Event();
  readonly onRtcp = new Event<[RtcpPacket]>();
  readonly onPictureLossIndication = new Event<[]>();
  readonly onGenericNack = new Event<[GenericNack]>();
  /**
   * Active send-side bandwidth estimator (TWCC-driven) with its generation
   * and process timer. Replaced only via {@link setBandwidthEstimator}.
   */
  private readonly bwe: EstimatorBinding;

  /**
   * Active send-side bandwidth estimator (TWCC-driven).
   *
   * Default is {@link LightweightBandwidthEstimator} (lightweight cumulative algorithm).
   * Replace only with {@link setBandwidthEstimator} (e.g. `new GccBandwidthEstimator()`).
   *
   * Prefer {@link onAvailableBitrate} on this sender for bitrate notifications that
   * survive estimator swaps. Algorithm-specific events remain on concrete instances.
   *
   * **TypeScript compatibility:** {@link CongestionEventsCompatibility} fields
   * (`onCongestion` / `onCongestionScore`) are present on every estimator so
   * existing `sender.senderBWE.onCongestion.subscribe(...)` still type-checks.
   * They fire only on {@link LightweightBandwidthEstimator}; GCC / disabled are no-ops.
   * Prefer `sender.senderBWE as LightweightBandwidthEstimator` (or
   * {@link isLightweightBandwidthEstimator}) for lightweight-only APIs.
   */
  get senderBWE(): BandwidthEstimator & CongestionEventsCompatibility {
    return this.bwe.estimator as BandwidthEstimator &
      CongestionEventsCompatibility;
  }

  /**
   * Stable recommended send bitrate event (**bps**, change-only).
   * Bridged from the active {@link BandwidthEstimator}; subscriptions survive
   * {@link setBandwidthEstimator} without re-subscribing.
   *
   * Prefer this over `senderBWE.onAvailableBitrate` for application adaptation.
   * It is the capacity of the path (e.g. to choose a simulcast layer); set the
   * bitrate of an encoder from {@link onTargetBitrate}.
   */
  readonly onAvailableBitrate = new Event<[number]>();

  /**
   * Werift extension: the bitrate (**bps**, change-only) an encoder should
   * produce now. It equals the estimate ({@link onAvailableBitrate}) unless
   * packets pile up in the paced (GCC) send queue: when the queue needs more
   * than 300 ms, the target falls at once, to as low as half of the estimate,
   * before the sender has to exceed the estimate to keep the delay bounded.
   * Not fired while there is no estimate. A throwing listener is logged.
   * @see tests/media/sendQueue.test.ts
   */
  readonly onTargetBitrate = new Event<[number]>({
    onListenerError: (error) => log("onTargetBitrate listener failed", error),
  });

  /**
   * Werift extension: the paced (GCC) send queue reached its memory guard and
   * everything waiting was dropped (writing stalled, or far more is sent than
   * the path carries). Lower the bitrate and send a key frame: the dropped
   * packets cannot be retransmitted. A throwing listener is logged.
   * @see tests/media/sendQueue.test.ts
   */
  readonly onSendQueueOverflow = new Event<[SendQueueOverflow]>({
    onListenerError: (error) =>
      log("onSendQueueOverflow listener failed", error),
  });

  /**
   * Probe cluster configs (target bps / min packets). Bridged from the active
   * {@link BandwidthEstimator}; GCC fires this, lightweight / disabled never do.
   */
  readonly onProbeClusterConfig = new Event<[ProbeClusterConfig]>();

  /**
   * @internal Sim / test only. When false, skip the **media** token-bucket
   * (pin GetPacingRates). Probe `next_probe_time` waits stay enabled so
   * BitrateProber timing is not disabled by accident.
   *
   * Peer/Chrome sims turn this off during the congestion phase so the
   * synthetic generate rate hits the bottleneck, then turn it back on
   * when the app follows {@link onAvailableBitrate}.
   */
  mediaPacingEnabled = true;
  /** Token-bucket pacer for **media** (not probe) rate enforcement. */
  private readonly pacer = new MediaPacer();
  /**
   * pin `pending_untracked_size_` — bytes sent without TWCC tracking,
   * attached to the next tracked packet as `priorUnackedBytes`.
   */
  private pendingUntrackedBytes = 0;
  /**
   * GCC send FIFO: reservation → pacing wait → seq / TSN assignment → DTLS write.
   * Probe padding may call {@link sendRtpInternal} on this stack only after
   * the current packet's DTLS write ({@link nestOutgoingPadding}); timer /
   * cluster events always enqueue so they cannot share a DTLS write.
   */
  private readonly outgoing: OutgoingQueue;
  private readonly queueTarget = new SendQueueTarget();
  /** The last value {@link onTargetBitrate} fired; 0 again without an estimate. */
  private notifiedTargetBps = 0;
  /** When the write of the packet that left {@link outgoing} began; undefined = none runs. */
  private writeStartedAtMs?: number;
  /** A refresh of {@link queueTarget} is due at the end of this turn. */
  private queueTargetScheduled = false;
  /**
   * Set only around post-DTLS {@link maybeInjectProbePadding} so padding can
   * drain on the same FIFO task without deadlock. Must stay false during
   * probe/pacing wait, or a cluster event would send in parallel.
   */
  private nestOutgoingPadding = false;
  private readonly padding: PaddingInjector;
  /** Fires for a FIR addressed to this sender with a new sequence number (RFC 5104 4.3.1). */
  readonly onFullIntraRequest = new Event<[FullIntraRequest]>();
  /**
   * Fires for every key frame request addressed to this sender: each PLI, and each FIR
   * that is not a retransmission. Fires in addition to onPictureLossIndication / onFullIntraRequest.
   */
  readonly onKeyFrameRequest = new Event<["pli" | "fir"]>();

  private cname?: string;
  private mid?: string;
  private rtpStreamId?: string;
  private repairedRtpStreamId?: string;
  private rtxPayloadType?: number;
  private rtxSequenceNumber = random16();
  redRedundantPayloadType?: number;
  private _redDistance = 2;
  redEncoder = new RedEncoder(this._redDistance);
  private headerExtensions: RTCRtpHeaderExtensionParameters[] = [];
  /**
   * Whether the negotiated session allows both RFC 8285 forms in one stream
   * (`a=extmap-allow-mixed`, RFC 8285 §6). Without it the stream keeps one
   * form for every packet, and forwarded elements that do not fit that form
   * are omitted instead of switching the whole stream.
   */
  private headerExtensionAllowMixed = true;
  private rtpHeaderExtensionModeValue: RtpHeaderExtensionMode = "standard";
  private readonly droppedHeaderExtensions: DroppedHeaderExtensionStats = {
    notNegotiated: 0,
    idCollision: 0,
    unsupportedForm: 0,
    genericProfile: 0,
  };
  /**
   * How the header extensions of given packets are sent (see
   * {@link RtpHeaderExtensionMode}). Applies from the next `sendRtp()`. Any
   * other value throws a `TypeError` and keeps the current mode.
   * @see tests/media/rtpSender.test.ts "passthrough モードでは extmap-allow-mixed 未交渉でも one-byte に収まらない転送要素を残し、そのパケットだけ two-byte にする"
   * @see tests/media/rtpSender.test.ts "rtpHeaderExtensionMode の不正値は PeerConfig・sender options・setter のどこでも同じ TypeError になり、値は変わらない"
   */
  get rtpHeaderExtensionMode(): RtpHeaderExtensionMode {
    return this.rtpHeaderExtensionModeValue;
  }
  set rtpHeaderExtensionMode(mode: RtpHeaderExtensionMode) {
    assertRtpHeaderExtensionMode(mode);
    this.rtpHeaderExtensionModeValue = mode;
  }
  /** @internal Set by the negotiation from the transceiver. */
  setHeaderExtensionAllowMixed(allowMixed: boolean) {
    this.headerExtensionAllowMixed = allowMixed;
  }
  private disposeTrack?: () => void;
  private sendEncodings: Array<Record<string, unknown>> = [{}];

  // # stats
  private readonly stats = new SenderStatistics();
  private readonly mediaSources: MediaSourceRegistry;
  /**
   * Last FIR sequence number per (FIR sender SSRC, FCI target SSRC): RFC 5104
   * 4.3.1.1 keeps one sequence number space per pair.
   */
  private lastFirSequenceNumbers = new Map<string, number>();
  receiverEstimatedMaxBitrate = 0n;

  // rtp
  private readonly continuity = new RtpContinuity();
  /** Output timestamps of written (not only sent) media. */
  private readonly writtenTimeline = new WrittenRtpTimeline();
  /** @internal sent media packets for NACK; cleared on source switch and stop. */
  readonly retransmissionHistory: RetransmissionHistory;
  private readonly retransmissionBudget: RetransmissionBudget;
  /** Retransmissions in the send queue or waiting for pacing. */
  private readonly waitingRetransmissions = new Set<WaitingRetransmission>();
  private readonly pendingRtp: PendingRtpQueue<SendRtpOptions>;
  /**
   * Bumped on replaceTrack / detachTrack / onSourceChanged. Media accepted
   * under an older epoch is dropped before it can allocate seq/timestamp, so
   * it neither consumes the new source's continuity offset nor leaks out
   * after `replaceTrack(null)`.
   */
  private sourceEpoch = 0;
  /** Aborted on every source epoch bump to wake probe / pacing waits. */
  private sourceEpochCancel = new AbortController();
  /**
   * Bumped when a negotiation changes what the sent bits mean (send codec,
   * primary codec, RED, header extension IDs). Every history entry and every
   * queued retransmission belongs to the current one; see
   * {@link refreshSendFormat}.
   */
  private sendFormatEpoch = 0;
  /**
   * Highest send format epoch ever assigned. A rollback restores the
   * baseline's `sendFormatEpoch` together with its format key (ticket §5);
   * the next format change takes a fresh epoch from this monotonic mark, so
   * an epoch number is never reused for another format (a queued
   * retransmission of the earlier format cannot match it).
   */
  private sendFormatEpochHighWater = 0;
  private sendFormatKey = "";
  /**
   * A final answer has committed the send format. Once it has, a pranswer
   * only proposes a send format (`proposeSend`): the committed session keeps
   * its codec, send format epoch and retransmission history until the final
   * answer, and a rollback has nothing to give back. Before that (the first
   * negotiation) a pranswer sends provisionally.
   */
  private sendFormatCommitted = false;
  private readonly pendingRtpEnabled: boolean;
  codec?: RTCRtpCodecParameters;
  private negotiatedCodecs: RTCRtpCodecParameters[] = [];
  /**
   * W3C webrtc-pc `[[SendCodecs]]`: the codecs the applied answer / pranswer
   * negotiated for sending, in its order, that this endpoint can send
   * (`RTCRtpTransceiver.sendCodecs`). Empty until a local or remote answer /
   * pranswer is applied: an offer (local or remote) and `createAnswer()` do
   * not set it. `getParameters().codecs` returns them.
   */
  private sendCodecsParameter: RTCRtpCodecParameters[] = [];
  private sendPrimaryCodec?: RTCRtpCodecParameters;
  /**
   * Primary codec a pending remote offer's answer would switch this sender to.
   * `replaceTrack()` must fit it too, since the commit sends the track with it.
   */
  private proposedPrimaryCodec?: RTCRtpCodecParameters;
  public dtlsTransport!: RTCDtlsTransport;
  private dtlsDisposer: (() => void)[] = [];

  track: MediaStreamTrack | null = null;
  streamIds: string[] = [];
  stopped = false;
  rtcpRunning = false;
  private rtcpCancel = new AbortController();

  constructor(
    trackOrKind: Kind | MediaStreamTrack,
    options: RTCRtpSenderOptions = {},
  ) {
    this.trackOrKind = trackOrKind;
    this.mediaSources =
      options.mediaSources ??
      new MediaSourceRegistry(() => (this.track ? [this.track] : []));
    const pendingRtp = resolvePendingRtpOptions(options.pendingRtp);
    this.pendingRtpEnabled = pendingRtp.enabled;
    this.pendingRtp = new PendingRtpQueue(pendingRtp.maxLength);
    this.retransmissionHistory = new RetransmissionHistory(
      options.retransmissionHistory,
    );
    this.retransmissionBudget = new RetransmissionBudget(
      options.retransmissionBudget,
    );
    if (options.rtpHeaderExtensionMode !== undefined) {
      // Same TypeError as PeerConfig.rtpHeaderExtensionMode.
      this.rtpHeaderExtensionMode = options.rtpHeaderExtensionMode;
    }
    this.kind =
      typeof this.trackOrKind === "string"
        ? this.trackOrKind
        : this.trackOrKind.kind;
    this.bwe = new EstimatorBinding(
      options?.bandwidthEstimator ?? new LightweightBandwidthEstimator(),
      {
        onAvailableBitrate: (bps) => {
          this.syncRetransmissionBudget();
          // リスナーが読む targetBitrate を先に新しくし、リスナーが例外を投げても通知する
          this.updateTargetBitrate();
          try {
            this.onAvailableBitrate.execute(bps);
          } finally {
            this.notifyTargetBitrate();
          }
        },
        onProbeClusterConfig: (cfg) => {
          this.onProbeClusterConfig.execute(cfg);
          // pin BitrateProber: no prepaid token-bucket credit. Probe packets
          // wait on next_probe_time = started_at + sent_bytes / send_bitrate.
          void this.maybeInjectProbePadding();
        },
        // pin GetPacingRates padding_rate while kIncreaseUsingPadding.
        onProcessTick: () => void this.maybeInjectLossPadding(),
        isStopped: () => this.stopped,
      },
    );
    this.outgoing = new OutgoingQueue(this.kind, {
      ...options.sendQueue,
      first: () =>
        this.retransmissionBudget.firstInQueue(
          this.bwe.estimator.availableBitrate,
        ),
      onChange: () => this.scheduleTargetBitrate(),
      onOverflow: (dropped) => this.onSendQueueOverflow.execute(dropped),
    });
    this.padding = this.createPaddingInjector();
    if (typeof trackOrKind !== "string") {
      this.registerTrack(trackOrKind);
    }
    this.bwe.syncProcessTimer();
  }

  get transport() {
    return this.dtlsTransport ?? null;
  }

  get streamId() {
    return this.streamIds[0];
  }

  set streamId(value: string | undefined) {
    this.streamIds = value ? [value] : [];
  }

  setDtlsTransport(dtlsTransport: RTCDtlsTransport) {
    const previous = this.dtlsTransport;
    if (previous) {
      this.dtlsDisposer.forEach((dispose) => dispose());
    }

    this.dtlsTransport = dtlsTransport;
    // A stopped sender (also one a rollback binds again) sends nothing and
    // does not subscribe to the transport, which may outlive it.
    if (this.stopped) {
      this.dtlsDisposer = [];
      return;
    }
    if (previous && previous !== dtlsTransport) {
      this.resetBweForNewTransport();
      this.stats.resetPathRoundTripTime();
    }
    this.dtlsDisposer = [
      this.dtlsTransport.onStateChange.subscribe((state) => {
        this.syncNetworkAvailability();
        if (state === "connected") {
          this.onReady.execute();
          void this.drainPendingRtp();
        } else if (dtlsTransport.isHpkeMediaReady) {
          void this.drainPendingRtp();
        }
      }).unSubscribe,
    ];
    this.syncNetworkAvailability();
  }

  /**
   * Replace the send-side bandwidth estimator used for TWCC-driven BWE.
   *
   * Default is the lightweight {@link LightweightBandwidthEstimator}. Pass e.g.
   * `new GccBandwidthEstimator()` to use Google Congestion Control.
   *
   * Behavior on swap:
   * 1. Bumps the estimator generation so in-flight sends discard
   *    `rtpPacketSent` delivery and in-flight {@link maybeInjectProbePadding}
   *    loops exit (cancelled — no packets to disposed / previous estimator).
   * 2. Stops delivering `rtpPacketSent` / `receiveTWCC` to the previous instance.
   * 3. Unbinds the stable {@link onAvailableBitrate} bridge, then `dispose()`/`reset()` the old instance.
   * 4. **Always** `reset()` the injected `impl` so a previously used instance
   *    starts clean (no implicit state merge), then rebinds the bridge.
   * 5. Clears {@link pendingUntrackedBytes} and pacing credit so the next
   *    estimator's first `SentInfo.priorUnackedBytes` is 0.
   *
   * Subscriptions to {@link onAvailableBitrate} on this sender are preserved.
   * Re-subscribe algorithm-specific events on the new concrete instance.
   */
  setBandwidthEstimator(impl: BandwidthEstimator): void {
    // Invalidate in-flight media/padding so they do not touch the next estimator
    // (or revive a disposed probe controller after dispose/reset).
    this.bwe.replace(impl);
    this.resetBweSendTransientState();
    this.syncNetworkAvailability();
    this.bwe.syncProcessTimer();
    // New generation may have missed onProbeClusterConfig while the previous
    // drain still held the same-generation re-entry lock.
    void this.maybeInjectProbePadding();
  }

  /**
   * A new DTLS transport has its own transport-wide sequence space and path:
   * drop the estimator's path state ({@link EstimatorBinding.resetForNewRoute},
   * which also bumps the generation so in-flight sends on the old transport
   * do not report their old TSN) and the pacing / unacked leftovers.
   */
  private resetBweForNewTransport(): void {
    this.bwe.resetForNewRoute();
    this.resetBweSendTransientState();
    this.bwe.syncProcessTimer();
  }

  /** Drop pacing leftover and unacked bytes that belonged to the previous BWE generation. */
  private resetBweSendTransientState(): void {
    this.pacer.reset();
    this.pendingUntrackedBytes = 0;
    this.syncRetransmissionBudget();
    this.refreshTargetBitrate();
  }

  /** Once per turn: the packets of one frame are usually queued in one. */
  private scheduleTargetBitrate(): void {
    if (this.queueTargetScheduled) return;
    this.queueTargetScheduled = true;
    queueMicrotask(() => {
      this.queueTargetScheduled = false;
      this.refreshTargetBitrate();
    });
  }

  private refreshTargetBitrate(): void {
    this.updateTargetBitrate();
    this.notifyTargetBitrate();
  }

  private updateTargetBitrate(): void {
    if (this.stopped) return;
    this.queueTarget.update(
      this.bwe.estimator.availableBitrate,
      this.outgoing.queuedBytes,
      this.pacingBitrateBps,
      this.writeStartedAtMs === undefined
        ? 0
        : performance.now() - this.writeStartedAtMs,
    );
    if (this.queueTarget.bitrateBps === 0) this.notifiedTargetBps = 0;
  }

  private notifyTargetBitrate(): void {
    const { bitrateBps } = this.queueTarget;
    if (this.stopped || bitrateBps === this.notifiedTargetBps) return;
    this.notifiedTargetBps = bitrateBps;
    this.onTargetBitrate.execute(bitrateBps);
  }

  /** Werift extension: the last value of {@link onTargetBitrate}; 0 without an estimate or after stop. */
  get targetBitrate(): number {
    return this.stopped ? 0 : this.queueTarget.bitrateBps;
  }

  /** Werift extension: state and counters of the paced (GCC) send queue. */
  getSendQueueStats(): SendQueueStats {
    return this.outgoing.getStats(this.pacingBitrateBps);
  }

  /**
   * The estimate changed (also by a swap or reset, which fire no event): the
   * budget refills at the old limit up to now. It uses the estimate itself,
   * not {@link pacingBitrateBps}, which includes probe targets and factors.
   */
  private syncRetransmissionBudget(): void {
    // 期限切れの分を先に返し、期限内の再送が代わりに取り消されないようにする
    this.dropCancelledRetransmissions();
    if (!this.retransmissionBudget.limitsBitrate) return;
    this.retransmissionBudget.update(
      this.bwe.estimator.availableBitrate,
      performance.now(),
    );
    this.dropCancelledRetransmissions();
  }

  /**
   * Take the retransmissions that will not be written (expired, revoked, or
   * of a replaced send format) out of the send queue. Their bytes return to
   * the budget here, not when the queue would reach them.
   */
  private dropCancelledRetransmissions(): void {
    let dropped = false;
    for (const waiting of this.waitingRetransmissions) {
      if (!waiting.isCancelled()) continue;
      waiting.finish();
      dropped = true;
    }
    if (dropped) this.outgoing.dropCancelled();
  }

  /** Initial probes wait until DTLS can send; also on a swap onto a connected sender. */
  private syncNetworkAvailability(): void {
    this.bwe.syncNetworkAvailability(this.dtlsTransport?.state === "connected");
  }

  /**
   * Effective send pacing rate (bps): estimator estimate, raised to the active
   * probe target while probing. 0 when unknown. Lightweight returns 0 from
   * {@link BandwidthEstimator.getPacingBitrateBps} so media is unpaced.
   */
  get pacingBitrateBps(): number {
    const estimator = this.bwe.estimator;
    const paced = estimator.getPacingBitrateBps();
    return paced > 0 ? paced : estimator.availableBitrate;
  }

  get redDistance() {
    return this._redDistance;
  }
  set redDistance(n: number) {
    this._redDistance = n;
    this.redEncoder.distance = n;
  }

  /**
   * Internal: the negotiated send parameters, for a negotiation baseline.
   * @internal
   */
  snapshotSendParams() {
    return {
      cname: this.cname,
      mid: this.mid,
      headerExtensions: [...this.headerExtensions],
      headerExtensionAllowMixed: this.headerExtensionAllowMixed,
      rtpStreamId: this.rtpStreamId,
      repairedRtpStreamId: this.repairedRtpStreamId,
      codec: this.codec,
      negotiatedCodecs: [...this.negotiatedCodecs],
      sendCodecsParameter: [...this.sendCodecsParameter],
      sendPrimaryCodec: this.sendPrimaryCodec,
      proposedPrimaryCodec: this.proposedPrimaryCodec,
      sendFormatKey: this.sendFormatKey,
      sendFormatEpoch: this.sendFormatEpoch,
      sendFormatCommitted: this.sendFormatCommitted,
      track: this.track,
      trackCodec: this.track?.codec,
      rtxPayloadType: this.rtxPayloadType,
      redRedundantPayloadType: this.redRedundantPayloadType,
    };
  }

  /**
   * Internal: an applied answer / pranswer (local or remote) negotiated
   * `codecs` for sending: they become `[[SendCodecs]]`
   * (`getParameters().codecs`). A rollback restores the baseline's value.
   * @internal
   */
  setNegotiatedSendCodecs(codecs: readonly RTCRtpCodecParameters[]) {
    this.sendCodecsParameter = [...codecs];
  }

  /**
   * Internal: a pending remote offer proposes `codecs` for the answer while
   * the committed codec keeps sending until the final answer.
   */
  proposeSend(codecs: RTCRtpCodecParameters[]) {
    this.proposedPrimaryCodec = primarySendCodecOf(codecs);
  }

  /**
   * Internal: return to a negotiation baseline's send parameters.
   * @internal
   */
  restoreSendParams(snapshot: ReturnType<RTCRtpSender["snapshotSendParams"]>) {
    const formatChanged = this.sendFormatKey !== snapshot.sendFormatKey;
    this.cname = snapshot.cname;
    this.mid = snapshot.mid;
    this.headerExtensions = [...snapshot.headerExtensions];
    this.headerExtensionAllowMixed = snapshot.headerExtensionAllowMixed;
    this.rtpStreamId = snapshot.rtpStreamId;
    this.repairedRtpStreamId = snapshot.repairedRtpStreamId;
    this.codec = snapshot.codec;
    this.negotiatedCodecs = [...snapshot.negotiatedCodecs];
    this.sendCodecsParameter = [...snapshot.sendCodecsParameter];
    this.sendPrimaryCodec = snapshot.sendPrimaryCodec;
    this.proposedPrimaryCodec = snapshot.proposedPrimaryCodec;
    if (this.track) {
      // A track attached during the rolled-back negotiation sends with the
      // restored codec, not the one a pranswer applied.
      this.track.codec =
        this.track === snapshot.track ? snapshot.trackCodec : this.codec;
    }
    this.rtxPayloadType = snapshot.rtxPayloadType;
    this.redRedundantPayloadType = snapshot.redRedundantPayloadType;
    // The provisional format's history (and any packet queued under it) has
    // another payload type / extension meaning: compare the keys before
    // restoring, since after restoring the fields both keys are the
    // baseline's. The epoch value goes back to the baseline's with its format
    // key; new epochs come from the monotonic high-water mark, so no epoch
    // number is reused for a different format.
    this.sendFormatKey = snapshot.sendFormatKey;
    this.sendFormatEpoch = snapshot.sendFormatEpoch;
    this.sendFormatCommitted = snapshot.sendFormatCommitted;
    if (formatChanged) {
      this.retransmissionHistory.clear();
      this.dropCancelledRetransmissions();
    }
  }

  /**
   * A kept packet is retransmitted with the payload type it was sent with
   * (same SSRC) or inside RTX bound to its primary codec (apt), and with the
   * header extensions it was sent with. Both are only valid while those
   * payload types and extension IDs mean the same thing, so a negotiation
   * that changes the send / primary codec, RED or the extension map drops
   * the history and the retransmissions still waiting to be written. An RTX
   * payload type change alone keeps them: RTX is wrapped at retransmission
   * time.
   */
  private refreshSendFormat() {
    const key = this.currentSendFormatKey();
    if (key === this.sendFormatKey) return;
    this.sendFormatKey = key;
    this.sendFormatEpoch = ++this.sendFormatEpochHighWater;
    this.retransmissionHistory.clear();
    // 書かれない再送が、新しい形式のメディアと再送を待たせないようにする
    this.dropCancelledRetransmissions();
  }

  private currentSendFormatKey() {
    const codecKey = (codec: RTCRtpCodecParameters | undefined) =>
      codec
        ? [
            codec.payloadType,
            codec.mimeType.toLowerCase(),
            codec.clockRate,
            codec.channels ?? "",
            codec.parameters ?? "",
          ].join(":")
        : "-";
    return [
      codecKey(this.codec),
      codecKey(this.sendPrimaryCodec),
      this.redRedundantPayloadType ?? "-",
      this.headerExtensions
        .map(({ id, uri }) => `${id}=${uri}`)
        .sort()
        .join(","),
    ].join("|");
  }

  /**
   * Internal: a pranswer's send parameters. A sender whose send format a
   * final answer committed only proposes them (see `sendFormatCommitted`);
   * any other sender sends provisionally with them.
   * @internal
   */
  preparePranswerSend(params: RTCRtpSendParameters, allowMixed?: boolean) {
    if (this.sendFormatCommitted) this.proposeSend(params.codecs);
    else this.prepareProvisionalSend(params, allowMixed);
  }

  /**
   * Internal: send with the parameters of a description that is not a final
   * answer (a first negotiation's offer or pranswer): the send format is
   * not committed.
   * @internal
   */
  prepareProvisionalSend(params: RTCRtpSendParameters, allowMixed?: boolean) {
    if (allowMixed !== undefined) {
      this.setHeaderExtensionAllowMixed(allowMixed);
    }
    this.applySend(params, true);
  }

  prepareSend(params: RTCRtpSendParameters) {
    this.applySend(params, false);
  }

  private applySend(params: RTCRtpSendParameters, provisional: boolean) {
    if (!provisional) this.sendFormatCommitted = true;
    this.cname = params.rtcp?.cname;
    this.mid = params.muxId;
    this.headerExtensions = params.headerExtensions;
    // Keep a RID set via sendEncodings/setParameters when SDP carries none.
    this.rtpStreamId = params.rtpStreamId ?? this.rtpStreamId;
    this.repairedRtpStreamId = params.repairedRtpStreamId;

    this.negotiatedCodecs = [...params.codecs];
    this.proposedPrimaryCodec = undefined;
    this.codec = sendCodecOf(params.codecs);
    this.sendPrimaryCodec = primarySendCodecOf(params.codecs);
    if (this.track) {
      this.track.codec = this.codec;
    }

    // Derived from these codecs only: a description without RTX/RED turns
    // them off instead of keeping an earlier negotiation's payload type.
    this.rtxPayloadType = undefined;
    this.redRedundantPayloadType = undefined;
    params.codecs.forEach((codec) => {
      const codecParams = codecParametersFromString(codec.parameters ?? "");
      if (
        codec.name.toLowerCase() === "rtx" &&
        this.sendPrimaryCodec?.payloadType === codecParams["apt"]
      ) {
        this.rtxPayloadType = codec.payloadType;
      }
    });
    if (
      this.codec?.name.toLowerCase() === "red" &&
      this.sendPrimaryCodec != undefined
    ) {
      this.redRedundantPayloadType = this.sendPrimaryCodec.payloadType;
    }
    this.refreshSendFormat();
    void this.drainPendingRtp();
  }

  /**
   * The negotiated direction in effect (the answer's, or a pranswer's while
   * it is pending) does not include sending: RTP is dropped, not queued.
   * @internal
   */
  sendSuppressed = false;

  /** @internal Follow the transceiver's currentDirection. */
  setSendSuppressed(suppressed: boolean) {
    if (this.sendSuppressed === suppressed) return;
    this.sendSuppressed = suppressed;
    if (suppressed) {
      this.pendingRtp.discard();
      // Drop media already accepted into the send FIFO and release a packet
      // parked in a probe / pacing wait (same path as a source switch).
      this.invalidateQueuedSource();
    } else void this.drainPendingRtp();
  }

  private canSendRtp() {
    return (
      !this.stopped &&
      (this.dtlsTransport?.state === "connected" ||
        this.dtlsTransport?.isHpkeMediaReady === true ||
        this.dtlsTransport?.isEarlyServerWriteAllowed() === true) &&
      !!this.codec
    );
  }

  /**
   * Send queued RTP once DTLS is connected and a codec is set.
   * Drain uses {@link sendRtpInternal} so GCC pacing / TWCC stay on the send path.
   */
  private drainPendingRtp() {
    return this.pendingRtp.drain(
      () => this.canSendRtp(),
      (packet, sourceEpoch, options) =>
        this.dispatchMedia(packet, sourceEpoch, options),
    );
  }

  registerTrack(track: MediaStreamTrack) {
    if (track.stopped) throw new Error("track is ended");

    captureTrackSourceCodecs(track);

    if (this.disposeTrack) {
      this.disposeTrack();
    }

    const { unSubscribe: unSubscribeRtp } = track.onReceiveRtp.subscribe(
      (rtp, _extensions, info) =>
        this.sendRtp(rtp, {
          sourceHeaderExtensions: info?.headerExtensions,
        }),
    );
    const { unSubscribe: unSubscribeSourceChanged } =
      track.onSourceChanged.subscribe((header, options) => {
        if (options?.timestampStep === undefined) {
          this.replaceRTP(header);
        } else {
          this.switchSourceFromWritten(options.timestampStep);
        }
      });
    this.track = track;
    this.mediaSources.sync();
    this.disposeTrack = () => {
      unSubscribeRtp();
      unSubscribeSourceChanged();
    };

    if (this.codec) {
      track.codec = this.codec;
    }
  }

  setStreams(streams: MediaStream[] = []) {
    this.streamIds = [...new Set(streams.map((stream) => stream.id))];
  }

  setSendEncodings(encodings: Array<Record<string, unknown>> = []) {
    this.sendEncodings =
      encodings.length > 0
        ? encodings.map((encoding) => ({ ...encoding }))
        : [{}];
    const rid = this.sendEncodings.find(
      (encoding) => typeof encoding.rid === "string",
    )?.rid;
    if (typeof rid === "string") {
      this.rtpStreamId = rid;
    }
  }

  async replaceTrack(track: MediaStreamTrack | null) {
    if (track === null) {
      this.detachTrack();
      return;
    }

    if (track.stopped) throw new Error("track is ended");

    captureTrackSourceCodecs(track);
    const sourceCodecs = getTrackSourceCodecs(track);
    const incompatible = [
      this.sendPrimaryCodec,
      this.proposedPrimaryCodec,
    ].find(
      (primary) =>
        primary != undefined &&
        sourceCodecs != undefined &&
        !sourceCodecs.some((source) => isCodecCompatible(source, primary)),
    );
    if (incompatible) {
      throw createWebRtcDomException(
        "InvalidModificationError",
        `Track codec ${sourceCodecs!.map((codec) => codec.mimeType).join(", ")} is incompatible with negotiated codec ${incompatible.mimeType}`,
      );
    }

    if (this.continuity.sequenceNumber != undefined) {
      this.scheduleRtpContinuity();
    } else {
      this.invalidateQueuedSource();
    }

    this.registerTrack(track);
    log("replaceTrack", "ssrc", track.ssrc, "rid", track.rid);
  }

  /**
   * Detach the current track without stopping the sender (`removeTrack`).
   * The same sender can resume sending after `replaceTrack(track)`.
   */
  detachTrack() {
    this.continuity.cancel();
    this.writtenTimeline.reset();
    this.pendingRtp.discard();
    this.invalidateQueuedSource();
    // 切り離しもソース境界: 旧ソースの seq は再送しない。
    this.retransmissionHistory.clear();
    if (this.disposeTrack) {
      this.disposeTrack();
      this.disposeTrack = undefined;
    }
    this.track = null;
    this.mediaSources.sync();
  }

  stop({ keepTrack = false }: { keepTrack?: boolean } = {}) {
    this.stopped = true;
    // A stopped sender sends nothing: release its subscription on the
    // (possibly BUNDLE-shared) DTLS transport, which outlives it.
    for (const dispose of this.dtlsDisposer) dispose();
    this.dtlsDisposer = [];
    this.continuity.cancel();
    this.pendingRtp.discard();
    this.retransmissionHistory.clear();
    // Invalidate in-flight sendRtp / maybeInjectProbePadding before dispose
    // so they cannot emit padding or revive a disposed estimator.
    this.bwe.bumpGeneration();
    this.rtcpRunning = false;
    this.rtcpCancel.abort();
    this.stats.clearSenderReports();
    this.bwe.close();
    if (this.disposeTrack) {
      this.disposeTrack();
      this.disposeTrack = undefined;
    }
    if (!keepTrack) {
      this.track = null;
      this.mediaSources.sync();
    }
    this.dtlsDisposer.forEach((dispose) => dispose());
    this.dtlsDisposer = [];
  }

  async runRtcp() {
    if (this.rtcpRunning || this.stopped) return;
    this.rtcpRunning = true;

    try {
      while (this.rtcpRunning) {
        await setTimeout(500 + Math.random() * 1000, undefined, {
          signal: this.rtcpCancel.signal,
        });

        const packets: RtcpPacket[] = [this.buildSenderReport()];

        if (this.cname) {
          packets.push(
            new RtcpSourceDescriptionPacket({
              chunks: [
                new SourceDescriptionChunk({
                  source: this.ssrc,
                  items: [
                    new SourceDescriptionItem({ type: 1, text: this.cname }),
                  ],
                }),
              ],
            }),
          );
        }

        try {
          await this.dtlsTransport.sendRtcp(packets);
        } catch (error) {
          log("sendRtcp failed", error);
          await setTimeout(500 + Math.random() * 1000);
        }
      }
    } catch (error) {}
  }

  /** Sender Report for the instant `nowMonotonicMs` ({@link SenderStatistics.buildSenderReport}). */
  private buildSenderReport(nowMonotonicMs = performance.now()) {
    return this.stats.buildSenderReport(this.ssrc, nowMonotonicMs);
  }

  /**
   * Schedule RTP continuity rewrite for the next packet that is actually sent.
   * The header argument is kept for API compatibility and is not used to compute
   * offsets. `discontinuity` does not change sequence or timestamp mapping.
   * `timestampStep` (default 1) is the only way to choose the timestamp increment
   * at the source-switch boundary.
   *
   * Use this (or `MediaStreamTrack.notifySourceChanged`) when the RTP written
   * into this sender's track switches to another upstream source: the next
   * packet continues from the last sent one (`seq + 1`, `timestamp + step`)
   * and queued packets of the old source are dropped. Apps that send RTP
   * without `RTCRtpSender` (for example through `SrtpSession`) can use
   * `RtpTimelineRewriter` from werift-rtp instead.
   */
  replaceRTP(
    header: Pick<RtpHeader, "sequenceNumber" | "timestamp">,
    discontinuity = false,
    timestampStep = 1,
  ) {
    this.scheduleRtpContinuity(timestampStep);
    log(
      "replaceRTP",
      this.continuity.sequenceNumber,
      header.sequenceNumber,
      discontinuity,
      timestampStep,
    );
  }

  /**
   * Start a new source epoch and drop queued media of the previous source.
   * A packet already past sequence allocation (in its DTLS write) completes;
   * one still waiting on pacing/probe is dropped by {@link sendRtpInternal}.
   */
  private invalidateQueuedSource() {
    this.sourceEpoch++;
    // Release the running FIFO task if it is a stale packet parked in a
    // probe / pacing wait, so new-source media is not held behind it.
    this.sourceEpochCancel.abort();
    this.sourceEpochCancel = new AbortController();
    this.outgoing.dropStaleSource(this.sourceEpoch);
    this.pendingRtp.dropStaleSource(this.sourceEpoch);
  }

  private isStaleSource(sourceEpoch: number | undefined): boolean {
    return sourceEpoch !== undefined && sourceEpoch !== this.sourceEpoch;
  }

  /**
   * Abort signal for a send wait: sender stop, estimator swap, plus source
   * switch for media.
   */
  private sendWaitSignal(sourceEpoch: number | undefined): AbortSignal {
    const signals = [this.rtcpCancel.signal, this.bwe.generationSignal];
    if (sourceEpoch !== undefined) {
      signals.push(this.sourceEpochCancel.signal);
    }
    return AbortSignal.any(signals);
  }

  /** A waiting send may still go out: not stopped, same estimator, same source. */
  private isSendAlive(generation: number, sourceEpoch: number | undefined) {
    return (
      !this.stopped &&
      generation === this.bwe.generation &&
      !this.isStaleSource(sourceEpoch)
    );
  }

  private scheduleRtpContinuity(timestampStep = 1) {
    this.invalidateQueuedSource();
    this.continuity.schedule(timestampStep);
    this.writtenTimeline.reset();
    this.retransmissionHistory.clear();
  }

  /** `notifySourceChanged` with `timestampStep` (tests/media/rtpSender.test.ts "notifySourceChanged の timestampStep は、境界で捨てた送信キュー待ちのパケットも含めて最後に書き込んだパケットから数える"; tests/media/rtpSender.test.ts "replaceRTP の明示 timestampStep は従来どおり最後に送ったパケットから数える"). */
  private switchSourceFromWritten(timestampStep: number) {
    const from = this.writtenTimeline.lastOutput();
    const sequenceNumber = this.continuity.sequenceNumber;
    if (from === undefined || sequenceNumber === undefined) {
      this.scheduleRtpContinuity(timestampStep);
    } else {
      this.invalidateQueuedSource();
      this.continuity.schedule(timestampStep, {
        sequenceNumber,
        timestamp: from,
      });
      this.writtenTimeline.switchFrom(from, timestampStep);
      this.retransmissionHistory.clear();
    }
    log("notifySourceChanged", sequenceNumber, from, timestampStep);
  }

  private dispatchMedia(
    packet: RtpPacket,
    sourceEpoch: number,
    { sourceHeaderExtensions }: SendRtpOptions,
  ): Promise<void> {
    const options: SendRtpInternalOptions = {
      injectProbePadding: true,
      sourceEpoch,
      sourceHeaderExtensions,
    };
    if (this.writesDirectly()) return this.sendRtpInternal(packet, options);
    return this.outgoing.enqueue(() => this.sendRtpInternal(packet, options), {
      kind: "media",
      bytes: estimateOutgoingBytes(packet),
      sourceEpoch,
    });
  }

  /**
   * Lightweight / disabled estimators neither pace nor probe, so RTP is written
   * straight through as before the BWE abstraction: no FIFO,
   * and no wait before the DTLS write. Pacing estimators (GCC) go through
   * {@link outgoing}. A FIFO still draining after an estimator swap
   * keeps its order by queuing behind it.
   */
  private dispatchOutgoing(
    task: () => Promise<void>,
    meta: OutgoingMeta,
  ): Promise<void | undefined> {
    if (this.writesDirectly()) return task();
    return this.outgoing.enqueue(task, meta);
  }

  /** No FIFO now (see {@link dispatchOutgoing}). */
  private writesDirectly() {
    return !this.outgoing.running && !needsPacedSendPath(this.bwe.estimator);
  }

  /**
   * Send immediately by default or queue until DTLS is ready when pending RTP
   * is enabled. Each call settles only after its own packet is sent or dropped.
   */
  sendRtp(
    rtp: Buffer | RtpPacket,
    options: SendRtpOptions = {},
  ): Promise<void> {
    // Not an async function: its frame would be allocated for every packet.
    try {
      return this.acceptRtp(rtp, options) ?? Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** {@link sendRtp}; undefined when the packet was dropped. */
  private acceptRtp(
    rtp: Buffer | RtpPacket,
    options: SendRtpOptions,
  ): Promise<void> | undefined {
    if (this.stopped) {
      return;
    }
    // tests/media/rtpSender.test.ts "送信しない方向の間に捨てた書き込みも、notifySourceChanged の timestampStep の基準に含める"
    if (!Buffer.isBuffer(rtp)) {
      this.writtenTimeline.written(rtp.header.timestamp);
    } else if (rtp.length >= 8) {
      this.writtenTimeline.written(rtp.readUInt32BE(4));
    }
    // Drop (do not queue) while the negotiated direction does not send, so
    // nothing is flushed in a burst when sending resumes.
    if (this.sendSuppressed) {
      return;
    }
    if (!this.pendingRtpEnabled) {
      if (!this.canSendRtp()) {
        return;
      }
      // Own the packet before any pacing wait: a track shared by several
      // senders hands every subscriber the same RtpPacket, and header
      // rewrites (SSRC/seq/extensions) must not leak across senders.
      const packet = Buffer.isBuffer(rtp)
        ? RtpPacket.deSerialize(rtp)
        : rtp.clone();
      return this.dispatchMedia(packet, this.sourceEpoch, options);
    }
    return new Promise<void>((resolve, reject) => {
      this.pendingRtp.enqueue(rtp, this.sourceEpoch, options, resolve, reject);
      void this.drainPendingRtp();
    });
  }

  /** True when the abs-send-time header extension is negotiated. */
  private sendsAbsSendTime(): boolean {
    return this.headerExtensions.some(
      (e) => e.uri === RTP_EXTENSION_URI.absSendTime,
    );
  }

  /** True when transport-wide CC header extension is negotiated. */
  private isTransportCcNegotiated(): boolean {
    return this.headerExtensions.some(
      (e) => e.uri === RTP_EXTENSION_URI.transportWideCC,
    );
  }

  /**
   * Padding needs an estimator that asks for it, TWCC so feedback can see it,
   * and a negotiated RTX stream to carry it. Without RTX no padding is sent
   * (see `GCC_KNOWN_DIFFERENCES`): media sequence numbers stay untouched.
   */
  private canSendPadding(): boolean {
    return (
      !this.sendSuppressed &&
      isProbePacingController(this.bwe.estimator) &&
      this.rtxPayloadType !== undefined &&
      this.isTransportCcNegotiated()
    );
  }

  /**
   * Inject RTP padding packets while a GCC probe cluster is active and media
   * alone has not yet filled min packets / min bitrate×duration.
   *
   * Responsibility split:
   * - Estimator (`ProbeController` / `pendingProbePaddingPackets`) decides need
   * - Sender generates padding-only RTP on the RTX SSRC with a TWCC seq +
   *   `isProbation` and paces them
   */
  async maybeInjectProbePadding(): Promise<number> {
    if (!this.canSendPadding()) {
      return 0;
    }
    if (this.nestOutgoingPadding) {
      return this.padding.drainProbe();
    }
    return (
      (await this.outgoing.enqueue(() => this.padding.drainProbe(), {
        kind: "padding",
        paddingFor: "probe",
        bytes: this.bwe.estimator.probePaddingPacketBytes,
      })) ?? 0
    );
  }

  /**
   * pin padding_rate while LossBased is `kIncreaseUsingPadding`.
   * Regular RTP padding (not probe/probation). Probe padding takes priority.
   */
  async maybeInjectLossPadding(): Promise<number> {
    if (!this.canSendPadding()) {
      return 0;
    }
    return (
      (await this.outgoing.enqueue(() => this.padding.drainLoss(), {
        kind: "padding",
        paddingFor: "loss",
        bytes: this.bwe.estimator.probePaddingPacketBytes,
      })) ?? 0
    );
  }

  private createPaddingInjector() {
    const sender = this;
    return new PaddingInjector({
      get estimator() {
        return sender.bwe.estimator;
      },
      get generation() {
        return sender.bwe.generation;
      },
      canDrain: () =>
        !sender.stopped &&
        sender.dtlsTransport?.state === "connected" &&
        !!sender.codec &&
        sender.canSendPadding(),
      isCancelled: (generation) =>
        sender.stopped ||
        sender.sendSuppressed ||
        generation !== sender.bwe.generation,
      hasQueuedRealtimeMedia: () => sender.outgoing.hasQueuedRealtimeMedia(),
      sendPadding: (packetBytes, probe) =>
        sender.sendRtpInternal(sender.createPaddingRtpPacket(packetBytes), {
          injectProbePadding: false,
          forceProbeTag: probe,
          isProbePadding: true,
        }),
    });
  }

  /** Padding-only RTP on the RTX SSRC / payload type ({@link createRtxPaddingPacket}). */
  private createPaddingRtpPacket(paddingSize: number): RtpPacket {
    return createRtxPaddingPacket({
      paddingSize,
      timestamp: this.continuity.timestamp ?? 0,
      payloadType: this.rtxPayloadType!,
      ssrc: this.rtxSsrc,
    });
  }

  /**
   * The send path of one packet. The steps are synchronous methods that share
   * an {@link OutgoingRtp}, and only this short function is async: the frame
   * of an async function, with all its variables, is allocated per packet.
   * A step that waits (GCC only) returns a promise; without one the packet is
   * written in the turn of the call.
   */
  private async sendRtpInternal(
    rtp: Buffer | RtpPacket,
    opts: SendRtpInternalOptions = {},
  ): Promise<void> {
    const out = this.beginSend(rtp, opts);
    if (!out) return;
    const probe = this.reserveProbe(out);
    if (probe !== true && !(await probe)) return;
    if (!this.rewriteHeader(out)) return;
    const budget = this.reservePacingBudget(out);
    if (budget !== true && !(await budget)) return;
    const writing = this.writeOutgoing(out);
    if (!writing) return;
    if (out.paced) this.writeStartedAtMs = performance.now();
    try {
      this.recordWritten(out, await writing);
    } finally {
      this.writeStartedAtMs = undefined;
    }

    if (
      opts.injectProbePadding &&
      out.twccOn &&
      isProbePacingController(out.estimator) &&
      out.generation === this.bwe.generation
    ) {
      this.nestOutgoingPadding = true;
      try {
        await this.maybeInjectProbePadding();
      } finally {
        this.nestOutgoingPadding = false;
      }
    }
  }

  /** The state of a packet at its send start; undefined drops it. */
  private beginSend(
    rtp: Buffer | RtpPacket,
    opts: SendRtpInternalOptions,
  ): OutgoingRtp | undefined {
    if (this.stopped) return undefined;
    // Not sending in the negotiated direction: drop media and padding.
    // NACK retransmissions keep develop's behavior.
    if (this.sendSuppressed && !opts.isRetransmission) return undefined;
    // Same gate as sendRtp: connected, or an early server write WARP allows.
    if (!this.canSendRtp() || !this.codec) {
      return undefined;
    }
    const sendClockRate = (this.sendPrimaryCodec ?? this.codec).clockRate;
    const packet = Buffer.isBuffer(rtp) ? RtpPacket.deSerialize(rtp) : rtp;

    // Capture BWE generation at send start. After await sendRtp, only deliver
    // SentInfo when the generation is unchanged — mid-send setBandwidthEstimator
    // must not pollute the new clean estimator with packets planned under the old one.
    const { generation, estimator } = this.bwe;

    // Stale source: drop before touching probe reservation or pacing budget.
    if (this.isStaleSource(opts.sourceEpoch)) {
      return undefined;
    }
    if (opts.isCancelled?.()) return undefined;

    return {
      rtp: packet,
      opts,
      sendClockRate,
      generation,
      estimator,
      twccOn: this.isTransportCcNegotiated(),
      // Lightweight / disabled: no probe reservation or pacing wait (direct path).
      paced: needsPacedSendPath(estimator),
      inputSequenceNumber: packet.header.sequenceNumber,
      inputTimestamp: packet.header.timestamp,
      reservedClusterId: undefined,
      sendFormatEpoch: this.sendFormatEpoch,
      useRed: false,
      passesGenericBlock: false,
      constructedBytes: 0,
      packetWideSeq: undefined,
    };
  }

  /** Reserve a probe cluster slot and wait for its send time; false drops the packet. */
  private reserveProbe(out: OutgoingRtp): boolean | Promise<boolean> {
    const { estimator, opts } = out;
    // pin CurrentCluster: reserve probe id **before** the async send so a
    // concurrent completion cannot re-attribute this packet to the next cluster.
    const wantsProbe =
      opts.forceProbeTag === true || estimator.shouldTagProbePacket();
    if (!out.paced || !out.twccOn || !wantsProbe) return true;
    const reservation = estimator.reserveOutgoingProbe(milliTime());
    // Cluster already filled / discarded — do not emit untagged padding.
    if (!reservation) return !opts.forceProbeTag;
    out.reservedClusterId = reservation.clusterId;
    return this.awaitProbeSendTime(
      reservation.nextSendTimeMs,
      out.generation,
      opts.sourceEpoch,
      opts.isCancelled,
    );
  }

  /** SSRC, payload type, timestamp and header extensions of this stream; false drops the packet. */
  private rewriteHeader(out: OutgoingRtp): boolean {
    const { codec } = this;
    if (!codec) return false;
    const { opts } = out;
    const { header, payload } = out.rtp;
    if (opts.isProbePadding) {
      // Padding is only ever sent on the negotiated RTX stream.
      if (this.rtxPayloadType === undefined) return false;
      header.ssrc = this.rtxSsrc;
      header.payloadType = this.rtxPayloadType;
    } else if (!opts.isRetransmission) {
      header.ssrc = this.ssrc;
      header.payloadType = codec.payloadType;
      header.timestamp = this.continuity.mapTimestamp(out.inputTimestamp);
    }
    // The payload type above (and the RED decision below) belong to this epoch.
    out.sendFormatEpoch = this.sendFormatEpoch;

    const streamIds = {
      mid: this.mid,
      rtpStreamId: this.rtpStreamId,
      repairedRtpStreamId: this.repairedRtpStreamId,
    };
    // Test: tests/media/rtpSender.test.ts "two-byte form の判定は交渉した extension や RID が変わると計算し直す"
    const streamUsesTwoByte = sendStreamNeedsTwoByteForm(
      this.headerExtensions,
      streamIds,
    );
    const inputProfileIsRfc8285 =
      header.extensionProfile === ExtensionProfiles.OneByte ||
      isTwoByteExtensionProfile(header.extensionProfile);
    // A retransmission starts from what the mode of the first send chose, so
    // it keeps all of it, whatever the mode is now, and counts nothing.
    // Test: tests/media/headerExtensionForwarding.test.ts "passthrough で送った後に standard へ変えても、NACK の再送は初回の拡張を保ち、落とした数は増えない ($name)"
    const passthrough =
      opts.isRetransmission || this.rtpHeaderExtensionMode === "passthrough";
    const countDropped = (
      reason: keyof DroppedHeaderExtensionStats,
      count: number,
    ) => {
      this.droppedHeaderExtensions[reason] += count;
    };
    // `extension` set with no block is a packet without extensions.
    const passesGenericBlock =
      passthrough && !inputProfileIsRfc8285 && header.extensions.length > 0;
    if (passesGenericBlock) {
      // "passthrough": a generic RFC 3550 profile block is sent unchanged. It
      // cannot share the header with RFC 8285 elements, so the extensions
      // werift writes (MID / RID / TWCC / abs-send-time) are not added to
      // this packet.
      // Test: tests/media/rtpSender.test.ts "passthrough モードでは汎用 profile の拡張ブロックをそのまま送り、werift の拡張は足さない"
    } else {
      // A generic RFC 3550 profile block is opaque, so it cannot be carried
      // next to RFC 8285 elements: rebuild the packet in the stream's RFC 8285
      // form so MID / TWCC / abs-send-time and other negotiated extensions are
      // stamped. Forwarded RFC 8285 elements are dropped when they cannot
      // fit the chosen form: without extmap-allow-mixed every packet of a
      // one-byte stream is one-byte (also an appbits two-byte input whose
      // elements fit). "passthrough" sends a packet that carries an element
      // one-byte cannot hold in two-byte instead of dropping the element.
      // Test: tests/media/rtpSender.test.ts "passthrough モードでも要素がすべて one-byte に収まるパケットは standard と同じバイト列で送る (appbits 付き two-byte 入力を含む)"
      // IDs are translated by URI: the source connection's IDs mean nothing
      // to the peer of this one.
      const mapped = mapForwardedHeaderExtensions(
        inputProfileIsRfc8285 ? header.extensions : [],
        this.headerExtensions,
        opts.sourceHeaderExtensions,
        passthrough,
      );
      countDropped("notNegotiated", mapped.notNegotiated);
      countDropped("idCollision", mapped.idCollision);
      const forwarded = mapped.extensions.filter(fitsTwoByteExtensionForm);
      if (!inputProfileIsRfc8285) {
        countDropped("genericProfile", header.extensions.length > 0 ? 1 : 0);
        header.extensionProfile = ExtensionProfiles.OneByte;
      }
      header.extensions = buildSendHeaderExtensions(
        forwarded,
        this.headerExtensions,
        streamIds,
      );
      // Judged on the built elements: a forwarded hop-by-hop element (TWCC /
      // abs-send-time) is replaced, so it never needs two-byte.
      const oneFormStream =
        !this.headerExtensionAllowMixed && !streamUsesTwoByte;
      const keepsOneForm =
        oneFormStream &&
        !(passthrough && !header.extensions.every(fitsOneByteExtensionForm));
      if (keepsOneForm && !forwarded.every(fitsOneByteExtensionForm)) {
        header.extensions = buildSendHeaderExtensions(
          forwarded.filter(fitsOneByteExtensionForm),
          this.headerExtensions,
          streamIds,
        );
      }
      // An element replaced by werift's own value is no drop: its ID is sent.
      countDropped(
        "unsupportedForm",
        mapped.extensions.filter(
          ({ id }) => !header.extensions.some((e) => e.id === id),
        ).length,
      );
      // RFC 8285: IDs above 14 (or long SDES values) need the two-byte form.
      // Test: tests/issue/googleMeetInterop.test.ts "ID 15 以上の extension を交渉した送信は two-byte header で送られ、受信側で URI どおりに解釈される"
      // `RtpHeader.extensionProfile` holds any received profile (appbits too).
      header.extensionProfile = selectSendExtensionProfile(
        header.extensionProfile,
        header.extensions,
        streamUsesTwoByte,
      ) as ExtensionProfile;
      if (keepsOneForm) {
        header.extensionProfile = ExtensionProfiles.OneByte;
      }
    }

    const useRed =
      !!this.redRedundantPayloadType &&
      !opts.isProbePadding &&
      !opts.isRetransmission;
    const estimatedPayloadLen = useRed
      ? this.redEncoder.serializedLengthWith(
          {
            block: payload,
            timestamp: header.timestamp,
            blockPT: this.redRedundantPayloadType!,
          },
          redPacketLog,
        )
      : payload.length;
    const rfcPaddingLen =
      header.padding && header.paddingSize > 0 ? header.paddingSize : 0;
    out.useRed = useRed;
    out.passesGenericBlock = passesGenericBlock;
    out.constructedBytes =
      header.serializeSize + estimatedPayloadLen + rfcPaddingLen;
    return true;
  }

  /** Wait for the media pacing budget; false drops the packet. */
  private reservePacingBudget(out: OutgoingRtp): boolean | Promise<boolean> {
    if (
      out.paced &&
      out.reservedClusterId === undefined &&
      this.mediaPacingEnabled &&
      out.twccOn &&
      out.estimator.getPacingBitrateBps() > 0
    ) {
      return this.awaitPacingBudget(
        out.constructedBytes,
        out.generation,
        out.opts.sourceEpoch,
        out.opts.isCancelled,
      );
    }
    return true;
  }

  /** Number, stamp, record and write the packet; undefined when it was dropped. */
  private writeOutgoing(out: OutgoingRtp) {
    const { rtp, opts, twccOn, useRed, passesGenericBlock, sendFormatEpoch } =
      out;
    const { inputSequenceNumber, inputTimestamp } = out;
    const { header, payload } = rtp;
    if (this.stopped || out.generation !== this.bwe.generation) {
      return undefined;
    }
    // Direction changed to not sending while this packet waited.
    if (this.sendSuppressed && !opts.isRetransmission) {
      return undefined;
    }
    // Accepted under a replaced/detached source: never send it, and never let
    // it consume the new source's continuity offset.
    if (this.isStaleSource(opts.sourceEpoch)) {
      return undefined;
    }
    // A retransmission prepared under other payload type / extension meanings.
    if (
      opts.sendFormatEpoch !== undefined &&
      opts.sendFormatEpoch !== this.sendFormatEpoch
    ) {
      return undefined;
    }
    if (opts.isCancelled?.()) return undefined;
    opts.onWriteStart?.();

    if (opts.isProbePadding) {
      // RTX owns its sequence space, so padding never shifts media numbers.
      header.sequenceNumber = this.rtxSequenceNumber;
      this.rtxSequenceNumber = uint16Add(this.rtxSequenceNumber, 1);
      header.timestamp = this.continuity.timestamp ?? header.timestamp;
    } else if (!opts.isRetransmission) {
      const rewrite = this.writtenTimeline.rewriteFor(inputTimestamp);
      if (rewrite && this.continuity.sequenceNumber !== undefined) {
        this.continuity.schedule(rewrite.step, {
          sequenceNumber: this.continuity.sequenceNumber,
          timestamp: rewrite.from,
        });
      }
      if (this.continuity.assign(header, inputSequenceNumber, inputTimestamp)) {
        // ソース境界を SR の RTP/NTP 基準にも反映する。
        this.stats.resetClockAnchor();
      }
      this.writtenTimeline.sent(inputTimestamp, header.timestamp);
    }

    let rtpPayload = payload;
    if (useRed) {
      this.redEncoder.push({
        block: rtpPayload,
        timestamp: header.timestamp,
        blockPT: this.redRedundantPayloadType!,
      });
      rtpPayload = this.redEncoder.build().serialize(redPacketLog);
    }
    const redPayload = rtpPayload;
    const payloadOctetsForSr = rtpPayload.length;
    if (header.padding && header.paddingSize > 0) {
      rtpPayload = appendRfc3550Padding(rtpPayload, header.paddingSize);
    }

    // A passed-through generic block is not werift's: its bytes are not
    // stamped and it takes no transport-wide sequence.
    // Test: tests/media/rtpSender.test.ts "passthrough モードの汎用 profile は交渉済み ID と同じ id のブロックでも書き換えず、TWCC 連番も消費しない"
    out.packetWideSeq = passesGenericBlock
      ? undefined
      : stampHopByHopExtensions(header, this.headerExtensions, {
          twccOn,
          allocateTransportWideSequence: () =>
            this.dtlsTransport.allocateTransportWideSequence(),
          ntpTimestamp: this.sendsAbsSendTime() ? ntpTime() : 0n,
        });

    if (opts.isProbePadding) {
      // RTX padding: not part of the media SSRC's SR packet / octet counts.
    } else if (opts.isRetransmission) {
      this.stats.recordRetransmissionSent(header.serializeSize, payload.length);
    } else {
      this.stats.recordMediaSent(header.serializeSize, payloadOctetsForSr);
      // A negotiation during the pacing wait cleared the history for other
      // payload type meanings: do not put this packet into the new one.
      if (
        !isPaddingOnlyRtpPacket(rtp) &&
        sendFormatEpoch === this.sendFormatEpoch
      ) {
        // Keep what went on the wire: a RED packet is retransmitted with its
        // RED payload (padding is re-appended from the header on resend).
        // RTX is associated with the primary codec (apt), so an RTX
        // retransmission carries the payload before RED encoding.
        this.retransmissionHistory.put(
          useRed ? new RtpPacket(header, redPayload) : rtp,
          performance.now(),
          useRed ? rtp : undefined,
        );
      }
    }

    return sendDtlsRtp(this.dtlsTransport, rtpPayload, header, milliTime());
  }

  /** Statistics and the bandwidth estimator, once the transport took the packet. */
  private recordWritten(
    out: OutgoingRtp,
    { size, sendingAtMs }: { size: number; sendingAtMs: number },
  ) {
    const { rtp, opts } = out;
    const { header } = rtp;
    const sentAtMs = milliTime();
    // size 0: the transport did not write (closed / failed) without rejecting.
    if (size > 0) opts.onWritten?.();

    if (
      !opts.isProbePadding &&
      !opts.isRetransmission &&
      !isPaddingOnlyRtpPacket(rtp)
    ) {
      this.stats.updateClockAnchor(header.timestamp, out.sendClockRate);
    }

    if (!this.rtcpRunning) this.runRtcp();
    // BWE / TWCC only when transport-cc is negotiated — otherwise wideSeq would
    // not advance and probe padding would be useless / harmful.
    // Generation match: estimator was not swapped (or reset) while this packet
    // was in flight. Mismatch → discard (do not feed disposed or new clean BWE).
    if (
      out.twccOn &&
      out.packetWideSeq !== undefined &&
      out.generation === this.bwe.generation
    ) {
      const priorUnacked = this.pendingUntrackedBytes;
      this.pendingUntrackedBytes = 0;
      const sentInfo: SentInfo = {
        wideSeq: out.packetWideSeq,
        size,
        sendingAtMs,
        sentAtMs,
        isProbation: out.reservedClusterId !== undefined,
        probeClusterId: out.reservedClusterId,
        priorUnackedBytes: priorUnacked,
        isRetransmission: opts.isRetransmission === true,
      };
      out.estimator.rtpPacketSent(sentInfo);
    } else if (out.twccOn && out.generation === this.bwe.generation) {
      // Same generation but no wideSeq (should be rare). Do not fold
      // previous-generation bytes into the next estimator.
      this.pendingUntrackedBytes += size;
    }
  }

  /** pin BitrateProber next_probe_time wait ({@link waitForProbeSendTime}). */
  private awaitProbeSendTime(
    nextSendTimeMs: number,
    generation: number,
    sourceEpoch?: number,
    isCancelled?: () => boolean,
  ): Promise<boolean> {
    return waitForProbeSendTime(
      nextSendTimeMs,
      () => this.isSendAlive(generation, sourceEpoch) && !isCancelled?.(),
      () => this.sendWaitSignal(sourceEpoch),
    );
  }

  /**
   * Token-bucket wait against {@link pacingBitrateBps} for **media**, or faster
   * when the queue behind it would wait too long ({@link OutgoingQueue.drainRateBps}).
   * Probe packets use {@link awaitProbeSendTime} instead.
   * Returns false if the sender is stopped, the estimator is swapped
   * (`generation` changes), the packet's source is replaced/detached or the
   * retransmission is cancelled while waiting (budget is not consumed then).
   */
  private awaitPacingBudget(
    packetBytes: number,
    generation: number,
    sourceEpoch?: number,
    isCancelled?: () => boolean,
  ): Promise<boolean> {
    return this.pacer.acquire(
      packetBytes,
      () => {
        const pacingBps = this.pacingBitrateBps;
        // 0 はペーシングなし。待たせない
        return pacingBps > 0
          ? Math.max(pacingBps, this.outgoing.drainRateBps())
          : 0;
      },
      () => this.isSendAlive(generation, sourceEpoch) && !isCancelled?.(),
      () => this.sendWaitSignal(sourceEpoch),
    );
  }

  /**
   * Werift extension: header extension data of given packets this sender did
   * not send, by reason (see {@link RtpHeaderExtensionMode}).
   * @see tests/media/headerExtensionForwarding.test.ts "落とした拡張は理由ごとに数え、再送では数えない"
   */
  getDroppedHeaderExtensionStats(): DroppedHeaderExtensionStats {
    return { ...this.droppedHeaderExtensions };
  }

  /** Werift extension: counters of the NACK retransmission history. */
  getRetransmissionHistoryStats(): RetransmissionHistoryStats {
    return this.retransmissionHistory.getStats();
  }

  /** Werift extension: counters and current limit of the retransmission budget. */
  getRetransmissionBudgetStats(): RetransmissionBudgetStats {
    return this.retransmissionBudget.getStats(
      this.bwe.estimator.availableBitrate,
    );
  }

  /** RTP header + payload bytes of the retransmission of `cached`. */
  private retransmissionBytes(cached: RtpPacket) {
    if (this.rtxPayloadType == undefined) return cached.serializeSize;
    const { header, payload } = this.retransmissionHistory.rtxSourceOf(cached);
    // RTX は元の seq (2 byte) を足し、RFC 3550 padding は運ばない
    return header.serializeSize + payload.length + 2;
  }

  /**
   * NACKed media packets from the history, through the normal send path
   * (RTX wrap when negotiated, new TWCC seq, pacing, BWE SentInfo).
   *
   * A packet too old or over the retransmission budget is dropped before it
   * takes an RTX sequence number; the next NACK for it is judged again.
   */
  private retransmit(lost: number[]) {
    const history = this.retransmissionHistory;
    const budget = this.retransmissionBudget;
    // 送られない再送の予約を返してから、新しい再送を判定する
    this.syncRetransmissionBudget();
    const waitsInQueue = !this.writesDirectly();
    for (const seqNum of lost) {
      const nowMs = performance.now();
      const cached = history.getForRetransmission(
        seqNum,
        nowMs,
        this.stats.pathRoundTripTimeMs,
        waitsInQueue,
      );
      if (!cached || isPaddingOnlyRtpPacket(cached)) continue;
      const firstSentAtMs = history.sentAtOf(cached) ?? nowMs;
      if (budget.isExpired(firstSentAtMs, nowMs)) {
        budget.recordExpired();
        history.cancelRetransmission(cached);
        continue;
      }
      const reservation = budget.limitsBitrate
        ? budget.reserve(
            this.retransmissionBytes(cached),
            this.bwe.estimator.availableBitrate,
            nowMs,
          )
        : undefined;
      if (budget.limitsBitrate && !reservation) {
        history.cancelRetransmission(cached);
        continue;
      }
      // The history entry stays as sent: the send path rewrites the header
      // extensions (TWCC seq, abs-send-time) of the packet it is given.
      let retransmission: RtpPacket;
      if (this.rtxPayloadType != undefined) {
        retransmission = wrapRtx(
          history.rtxSourceOf(cached),
          this.rtxPayloadType,
          this.rtxSequenceNumber,
          this.rtxSsrc,
        );
        this.rtxSequenceNumber = uint16Add(this.rtxSequenceNumber, 1);
      } else {
        retransmission = cached.clone();
      }
      // A retransmission belongs to the source and the payload type meanings
      // it was sent under: a source switch or codec renegotiation while it
      // waits (queue / pacing) drops it.
      const sourceEpoch = this.sourceEpoch;
      const sendFormatEpoch = this.sendFormatEpoch;
      let written = false;
      let expired = false;
      let finished = false;
      const waiting: WaitingRetransmission = {
        isCancelled: () => {
          if (
            finished ||
            reservation?.revoked ||
            sendFormatEpoch !== this.sendFormatEpoch
          ) {
            return true;
          }
          expired ||= budget.isExpired(firstSentAtMs, performance.now());
          return expired;
        },
        finish: () => {
          if (finished) return;
          finished = true;
          this.waitingRetransmissions.delete(waiting);
          // 送れなかった (失敗・破棄・キャンセル) 再送は抑制の起点にせず、予算を返す
          if (!written) {
            history.cancelRetransmission(cached);
            // 取り消された予約は、予算が droppedPackets に数えている
            if (!reservation?.revoked) {
              if (expired) budget.recordExpired();
              else budget.recordDiscarded();
            }
          }
          if (reservation) {
            budget.settle(reservation, written, performance.now());
          }
        },
      };
      this.waitingRetransmissions.add(waiting);
      this.dispatchOutgoing(
        () =>
          this.sendRtpInternal(retransmission, {
            injectProbePadding: false,
            isRetransmission: true,
            sourceEpoch,
            sendFormatEpoch,
            isCancelled: waiting.isCancelled,
            onWriteStart: () => {
              this.waitingRetransmissions.delete(waiting);
              if (reservation) budget.startWrite(reservation);
            },
            onWritten: () => {
              written = true;
              history.retransmissionWritten(cached, performance.now());
            },
          }),
        {
          kind: "rtx",
          bytes: estimateOutgoingBytes(retransmission),
          sourceEpoch,
          isCancelled: waiting.isCancelled,
        },
      )
        .catch((error) => log("retransmission failed", seqNum, error))
        .finally(waiting.finish);
    }
  }

  /**
   * @param firEntries Internal: the FCI entries of a FIR the router resolved to
   * this sender (see `KeyFrameRequestRouting`). Defaults to the entries for
   * the own SSRC.
   */
  handleRtcpPacket(
    rtcpPacket: RtcpPacket,
    firEntries?: FullIntraRequest["fir"],
  ) {
    switch (rtcpPacket.type) {
      case RtcpSrPacket.type:
      case RtcpRrPacket.type:
        {
          const packet = rtcpPacket as RtcpSrPacket | RtcpRrPacket;
          packet.reports
            .filter((report) => report.ssrc === this.ssrc)
            .forEach((report) => {
              const rawRttSeconds = this.stats.recordReceptionReport(report);
              // Only unsmoothed RTT goes to AIMD.
              if (rawRttSeconds !== undefined && rawRttSeconds > 0) {
                this.bwe.estimator.setRoundTripTime(rawRttSeconds * 1000);
              }
            });
        }
        break;
      case RtcpTransportLayerFeedback.type:
        {
          const packet = rtcpPacket as RtcpTransportLayerFeedback;
          switch (packet.feedback.count) {
            case TransportWideCC.count:
              {
                const feedback = packet.feedback as TransportWideCC;
                this.senderBWE.receiveTWCC(feedback);
              }
              break;
            case GenericNack.count:
              {
                const feedback = packet.feedback as GenericNack;
                this.stats.nackCount++;
                this.retransmit(feedback.lost);
                this.onGenericNack.execute(feedback);
              }
              break;
          }
        }
        break;
      case RtcpPayloadSpecificFeedback.type:
        {
          const packet = rtcpPacket as RtcpPayloadSpecificFeedback;
          switch (packet.feedback?.count) {
            case ReceiverEstimatedMaxBitrate.count:
              {
                const feedback = packet.feedback as ReceiverEstimatedMaxBitrate;
                this.receiverEstimatedMaxBitrate = feedback.bitrate;
              }
              break;
            case PictureLossIndication.count:
              {
                this.stats.pliCount++;
                this.onPictureLossIndication.execute();
                this.onKeyFrameRequest.execute("pli");
              }
              break;
            case FullIntraRequest.count:
              {
                const feedback = packet.feedback as FullIntraRequest;
                const entries =
                  firEntries ??
                  feedback.fir.filter(({ ssrc }) => ssrc === this.ssrc);
                if (entries.length === 0) break;

                // W3C webrtc-stats: firCount is the number of FIR packets received,
                // however many FCI entries of the packet resolve to this sender
                this.stats.firCount++;
                // an entry with the same sequence number as the last one for its
                // (sender, target) pair is a retransmission (RFC 5104 4.3.1.1)
                let isNew = false;
                for (const { ssrc, sequenceNumber } of entries) {
                  const key = `${feedback.senderSsrc}:${ssrc}`;
                  if (this.lastFirSequenceNumbers.get(key) !== sequenceNumber) {
                    isNew = true;
                  }
                  this.lastFirSequenceNumbers.set(key, sequenceNumber);
                }
                if (isNew) {
                  this.onFullIntraRequest.execute(feedback);
                  this.onKeyFrameRequest.execute("fir");
                }
              }
              break;
          }
        }
        break;
    }
    this.onRtcp.execute(rtcpPacket);
  }

  /**
   * The sender's current parameters (W3C webrtc-pc `getParameters()`), as a
   * new object on every call.
   *
   * - `encodings`: copies of the send encodings.
   * - `codecs`: `[[SendCodecs]]`, the codecs the applied answer / pranswer
   *   negotiated for sending, in that description's priority order (the
   *   remote answer's order on the offerer, the local answer's order on the
   *   answerer; RTX and RED included), as W3C `RTCRtpCodecParameters`
   *   dictionaries (`sdpFmtpLine` is the `a=fmtp` line). Empty before an
   *   answer or pranswer is applied (also after `createOffer()`, an applied
   *   offer and `createAnswer()`); a rollback restores the earlier value.
   *
   * `transactionId`, `headerExtensions` and `rtcp` are not returned yet.
   */
  getParameters(): RTCRtpSenderParameters {
    return {
      encodings: this.sendEncodings.map((encoding) => ({ ...encoding })),
      codecs: this.sendCodecsParameter.map(toCodecDictionary),
    };
  }

  // todo impl
  setParameters(params: { encodings?: Array<Record<string, unknown>> }) {
    if (params.encodings) {
      this.setSendEncodings(params.encodings);
    }
  }

  getStatsRootIds() {
    return [senderStatsIds(this.trackId).outboundRtp];
  }

  /** The media-source of the attached track. */
  private currentMediaSource() {
    if (!this.track) return;
    const statsId = this.mediaSources.statsIdOf(this.track);
    if (statsId === undefined) return;
    return { statsId, trackIdentifier: this.track.id };
  }

  collectStats(timestamp: number): RTCStats[] {
    return this.stats.collect(
      {
        trackId: this.trackId,
        ssrc: this.ssrc,
        kind: this.kind,
        mid: this.mid,
        dtlsTransport: this.dtlsTransport,
        codec: this.codec,
        rtxSsrc: this.rtxPayloadType ? this.rtxSsrc : undefined,
        mediaSource: this.currentMediaSource(),
      },
      timestamp,
    );
  }

  async getStats(): Promise<RTCStatsReport> {
    const timestamp = getStatsTimestamp();
    const stats = this.collectStats(timestamp);

    if (this.dtlsTransport) {
      stats.push(...(await this.dtlsTransport.getStats(timestamp)));
    }

    return buildStatsReport(stats, this.getStatsRootIds());
  }
}

/**
 * `RTCRtpSender.getParameters()` (W3C webrtc-pc `RTCRtpSendParameters`, the
 * members werift returns).
 */
export interface RTCRtpSenderParameters {
  /** Copies of the send encodings. */
  encodings: Array<Record<string, unknown>>;
  /** `[[SendCodecs]]`, see {@link RTCRtpSender.getParameters}. */
  codecs: RTCRtpCodecDictionary[];
}

function toCodecDictionary(
  codec: RTCRtpCodecParameters,
): RTCRtpCodecDictionary {
  return {
    payloadType: codec.payloadType,
    mimeType: codec.mimeType,
    clockRate: codec.clockRate,
    ...(codec.channels != undefined ? { channels: codec.channels } : {}),
    ...(codec.parameters != undefined ? { sdpFmtpLine: codec.parameters } : {}),
  };
}

/** The codec RTP is sent with: the first non-RTX codec. */
function sendCodecOf(codecs: RTCRtpCodecParameters[]) {
  return (
    codecs.find((codec) => codec.name.toLowerCase() !== "rtx") ?? codecs[0]
  );
}

/** The media codec RTP carries: RED's primary payload, else the send codec. */
function primarySendCodecOf(codecs: RTCRtpCodecParameters[]) {
  const codec = sendCodecOf(codecs);
  if (codec?.name.toLowerCase() !== "red") return codec;
  const primaryPayloadType = Number((codec.parameters ?? "").split("/")[0]);
  return codecs.find(
    (candidate) =>
      !["red", "rtx"].includes(candidate.name.toLowerCase()) &&
      candidate.payloadType === primaryPayloadType,
  );
}
