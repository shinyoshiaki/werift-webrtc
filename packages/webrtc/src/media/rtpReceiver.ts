import { randomUUID } from "crypto";
import { setTimeout } from "timers/promises";
import type { PeerConfig } from "../api/peerConfig";
import { Event, int } from "../imports/common";
import {
  debug,
  type Extensions,
  isPaddingOnlyRtpPacket,
  PictureLossIndication,
  Red,
  RedHandler,
  RTP_EXTENSION_URI,
  type RtcpPacket,
  RtcpPayloadSpecificFeedback,
  RtcpReceiverInfo,
  RtcpRrPacket,
  RtcpSrPacket,
  type RtpPacket,
  type SrtpSession,
  type TransportWideCCPayload,
  unwrapRtx,
} from "../imports/rtp";
import type { ReceiverNegotiationState } from "../negotiation/internalState";
import { codecParametersFromString } from "../sdp";
import type { RTCDtlsTransport } from "../transport/dtls";
import type { Kind } from "../types/domain";
import { compactNtp, ntpTimeToEpochMs } from "../utils";
import { deliveredTrackCodec, primaryTrackCodec } from "./codecCompatibility";
import { usePLI, useTWCC } from "./extension/rtcpFeedback";
import type {
  RTCRtpCodecParameters,
  RTCRtpReceiveParameters,
  RTCRtpSimulcastParameters,
} from "./parameters";
import { NackHandler } from "./receiver/nack";
import {
  acquireTransportReceiverTWCC,
  type ReceiverTWCC,
  releaseTransportReceiverTWCC,
} from "./receiver/receiverTwcc";
import { StreamStatistics } from "./receiver/statistics";
import {
  buildStatsReport,
  generateCodecStatsId,
  generateStatsId,
  getStatsTimestamp,
  type RTCCodecStats,
  type RTCInboundRtpStreamStats,
  type RTCRemoteOutboundRtpStreamStats,
  type RTCStats,
  type RTCStatsReport,
} from "./stats";
import {
  MediaStreamTrack,
  type RtpReceiveInfo,
  RtpReceivePacketType,
} from "./track";

/**
 * RTX SSRCs bound to one RID. A RID has one RTX stream at a time (RFC 8852);
 * the bound only takes RTX SSRCs of replaced media that arrive late.
 * Eviction takes RTX SSRCs that never repaired the RID's current media SSRC
 * first, so the RTX stream in use is kept.
 */
const MAX_RTX_SSRCS_PER_RID = 8;
/**
 * SSRCs a media SSRC change of a RID retired (the old media SSRC and the RTX
 * SSRCs that repaired it). Their late packets are dropped instead of being
 * taken for another change. A retired SSRC evicted from this bound that
 * reappears counts as a new change of the RID, a reset again.
 */
const MAX_RETIRED_SSRCS_PER_RID = 8;
/** Timestamp slack, in seconds of the media clock, of a hole (see `NackHandler.canRepair`). */
const RTX_TIMESTAMP_SLACK_SECONDS = 1;

/** The report count of an RTCP header is 5 bits (RFC 3550 §6.4.2). */
const MAX_REPORT_BLOCKS = 31;

const log = debug("werift:packages/webrtc/src/media/rtpReceiver.ts");

/**
 * SSRCs a receiver of a remote m-line without `a=ssrc` and RIDs keeps
 * learned (RFC 9143 section 9.2), oldest evicted first: like the per-RID
 * bound, a late packet of a replaced SSRC still maps to the same track.
 */
const MAX_FALLBACK_SSRCS = 8;

/**
 * What packets taught about one learned SSRC of a remote m-line without
 * `a=ssrc` and RIDs (see `RTCRtpReceiver.fallbackSsrcs`).
 * @internal
 */
export type FallbackStream = {
  codec?: RTCRtpCodecParameters;
  /** Payload type of the packet that taught the SSRC (RED / media, as received). */
  payloadType: number;
  /** Highest extended sequence number seen with the current SRTP keys. */
  highestExt?: number;
  /**
   * Extended sequence number of the packet whose MID last set the mapping
   * (RFC 9143 section 9.2: an older packet's MID does not change it).
   */
  midUpdateExt?: number;
  /** RID the stream last carried while the m-line had none (a pending description's). */
  rid?: string;
};

/**
 * The remote description a pending transaction applies to an m-line without
 * SSRC and RID at its commit.
 * @internal
 */
export type DeferredRemoteRtp = {
  params: RTCRtpReceiveParameters;
  simulcast: RTCRtpSimulcastParameters[];
};

export class RTCRtpReceiver {
  readonly config: PeerConfig;
  public kind: Kind;
  public rtcpSsrc: number;

  private readonly codecs: { [pt: number]: RTCRtpCodecParameters } = {};
  private readonly defaultTrack: MediaStreamTrack;
  /**
   * SSRCs learned for this m-line while its remote description has neither
   * `a=ssrc` nor RIDs, in learning order (newest last, bounded by
   * {@link MAX_FALLBACK_SSRCS}). All map to the default track, the one
   * `ontrack` announced; its `ssrc` is the newest. Packet-driven: commit and
   * rollback keep it while the m-line stays without SSRC and RID.
   */
  private readonly fallbackStreams = new Map<number, FallbackStream>();
  /**
   * Internal (TransceiverManager): what a pending remote description gives
   * this m-line, whose current session is without SSRC and RID. It applies
   * at the commit; until then the receiver keeps the current session's
   * tracks, routes and learning. Part of the negotiation snapshot.
   * @internal
   */
  deferredRemote?: DeferredRemoteRtp;
  private get codecArray() {
    return Object.values(this.codecs).sort(
      (a, b) => a.payloadType - b.payloadType,
    );
  }
  private readonly ssrcByRtx: { [rtxSsrc: number]: number } = {};
  /**
   * RTX SSRC → media SSRC of the committed FID pairs of a RID m-line, read
   * per packet by {@link mediaSsrcOfRtx}
   * (tests/media/firefoxSimulcastSsrc.test.ts "再 offer が 2 レイヤーの FID の RTX SSRC を交換して確定したら、repaired RID がなくても RTX は新しい対応先のレイヤーで復元される").
   */
  private readonly ridFidMediaByRtx: { [rtxSsrc: number]: number } = {};
  private readonly stagedCodecs: { [pt: number]: RTCRtpCodecParameters } = {};
  private readonly stagedSsrcByRtx: { [rtxSsrc: number]: number } = {};
  /**
   * The latest pending description's whole FID table; the commit replaces
   * {@link ridFidMediaByRtx} with it
   * (tests/media/firefoxSimulcastSsrc.test.ts "pranswer を 2 回適用してから answer で確定しても、FID 表は最後の answer の組だけになり、repaired RID のない RTX はその組で復元される").
   */
  private stagedRidFidTable?: { [rtxSsrc: number]: number };
  /** SSRCs of `trackBySSRC` learned from RID packets rather than SDP. */
  readonly learnedTrackSsrcs = new Set<number>();
  /**
   * Simulcast RTX without `a=ssrc-group:FID` (RFC 8852). A RID has one media
   * SSRC at a time ({@link mediaSsrcByRid}, learned from `rtp-stream-id`); a
   * media SSRC change without renegotiation is a reset of the RID's stream
   * (see `switchRidMedia`). An RTX SSRC is bound to the RID it repairs
   * ({@link ridByRtxSsrc}, learned from `repaired-rtp-stream-id`) and its
   * packet is restored to the RID's current media SSRC only when it fills a
   * hole NACK detected there (`NackHandler.canRepair`).
   * Packet-driven live state like {@link learnedTrackSsrcs}: a negotiation
   * (commit, rollback, `resyncCodecs`) keeps it, a later packet updates it.
   */
  readonly mediaSsrcByRid: { [rid: string]: number } = {};
  readonly ridByRtxSsrc: { [rtxSsrc: number]: string } = {};
  /** RTX SSRCs of {@link ridByRtxSsrc} per RID, oldest bound first. */
  readonly rtxSsrcsByRid: { [rid: string]: number[] } = {};
  /** Media SSRC each RTX SSRC last repaired (decides retirement and eviction). */
  readonly repairedMediaByRtx: { [rtxSsrc: number]: number } = {};
  /** SSRCs retired by a media SSRC change, per RID, oldest first. */
  readonly retiredSsrcsByRid: { [rid: string]: number[] } = {};
  private readonly forgottenSsrcs: number[] = [];
  /** FID RTX SSRCs a commit removed ({@link takeDroppedFidRtxSsrcs}). */
  private readonly droppedFidRtxSsrcs: number[] = [];
  private readonly rejectedSsrcs: number[] = [];
  private readonly nack = new NackHandler(this);
  private audioRedHandler = new RedHandler();

  readonly type = "receiver";
  readonly uuid = randomUUID().toString();
  readonly tracks: MediaStreamTrack[] = [];
  readonly trackBySSRC: { [ssrc: string]: MediaStreamTrack } = {};
  readonly trackByRID: { [rid: string]: MediaStreamTrack } = {};
  /**
   * Tracks whose SSRC a later pranswer / answer of the same offer replaced.
   * The next SSRC a description gives this receiver takes one over, so the
   * application keeps receiving on the same track object.
   */
  private unboundTracks: MediaStreamTrack[] = [];
  /**last sender Report Timestamp
   * compactNtp
   */
  readonly lastSRtimestamp: { [ssrc: number]: number } = {};
  /** Epoch seconds of the monotonic clock ({@link getStatsTimestamp}). */
  readonly receiveLastSRTimestamp: { [ssrc: number]: number } = {};
  readonly onPacketLost = this.nack.onPacketLost;
  readonly onRtcp = new Event<[RtcpPacket]>();

  dtlsTransport!: RTCDtlsTransport;
  sdesMid?: string;
  latestRid?: string;
  latestRepairedRid?: string;

  receiverTWCC?: ReceiverTWCC;
  /** DTLS transport {@link receiverTWCC} was acquired from (release key). */
  private receiverTWCCTransport?: RTCDtlsTransport;
  stopped = false;
  remoteStreamId?: string;
  remoteStreamIds: string[] = [];
  remoteTrackId?: string;

  rtcpRunning = false;
  private rtcpCancel = new AbortController();
  private remoteStreams: { [ssrc: number]: StreamStatistics } = {};
  /** SRTP session the receive state belongs to; another one means new keys. */
  private srtpSession?: SrtpSession;
  private senderReportsReceivedBySsrc: { [ssrc: number]: number } = {};
  private remoteTimestampsBySsrc: { [ssrc: number]: number } = {};
  private remotePacketCountBySsrc: { [ssrc: number]: number } = {};
  private remoteOctetCountBySsrc: { [ssrc: number]: number } = {};
  private nackCountBySsrc: { [ssrc: number]: number } = {};
  private pliCountBySsrc: { [ssrc: number]: number } = {};
  /**
   * Per-SSRC compaction of {@link MediaStreamTrack.onReceiveRtp} sequence
   * numbers when probe padding is filtered. Uses extended sequence numbers so
   * late padding cannot rewrite packets already delivered past that seq.
   */
  private probePaddingCompactBySsrc: {
    [ssrc: number]: ProbePaddingCompactState;
  } = {};
  /** Media payload type last received on each SSRC (RTX resolved to its media SSRC). */
  private payloadTypeBySsrc: { [ssrc: number]: number } = {};

  private readonly headerExtensionsOf?: (
    packet: RtpPacket,
  ) => RtpReceiveInfo["headerExtensions"];

  /**
   * @param headerExtensionsOf Internal: the ID → URI list a packet of this
   * m-line is read with, delivered with it (`RtpReceiveInfo.headerExtensions`).
   */
  constructor(
    config: PeerConfig,
    kind: Kind,
    rtcpSsrc: number,
    headerExtensionsOf?: (
      packet: RtpPacket,
    ) => RtpReceiveInfo["headerExtensions"],
  ) {
    this.headerExtensionsOf = headerExtensionsOf;
    this.config = config;
    this.kind = kind;
    this.rtcpSsrc = rtcpSsrc;
    this.defaultTrack = new MediaStreamTrack({ kind, remote: true });
    this.onPacketLost.subscribe((nack) => {
      this.nackCountBySsrc[nack.mediaSourceSsrc] =
        (this.nackCountBySsrc[nack.mediaSourceSsrc] ?? 0) + 1;
    });
  }

  get transport() {
    return this.dtlsTransport ?? null;
  }

  setDtlsTransport(dtls: RTCDtlsTransport) {
    if (this.receiverTWCCTransport && this.receiverTWCCTransport !== dtls) {
      this.releaseReceiverTWCC();
    }
    // The peer continues its streams on another transport.
    if (this.dtlsTransport !== dtls) this.srtpSession = undefined;
    this.dtlsTransport = dtls;
  }

  /**
   * After an SRTP re-key (the peer restarted DTLS) the peer may continue every
   * SSRC from any sequence number, and its clock may differ: whatever compares
   * packets with earlier ones starts from the next packet, like in a new
   * receiver. The totals of the statistics continue. `retiredSsrcsByRid`
   * stays, too: a peer that restarted picks new SSRCs, and one that did not
   * still needs the RID of a replaced FID media SSRC. Every entry point that
   * receives, learns or reports runs it first. `ReceiverTWCC` does the same
   * for its own.
   * @internal
   */
  followSrtpRekey() {
    const srtp = this.dtlsTransport?.srtp;
    if (srtp === this.srtpSession) return;
    const rekeyed = this.srtpSession !== undefined;
    this.srtpSession = srtp;
    if (!rekeyed) return;
    for (const stream of Object.values(this.remoteStreams)) stream.restart();
    for (const ssrc of this.nack.ssrcs) this.nack.forget(ssrc);
    this.audioRedHandler = new RedHandler();
    clearTable(this.probePaddingCompactBySsrc);
    clearTable(this.lastSRtimestamp);
    clearTable(this.receiveLastSRTimestamp);
    for (const stream of this.fallbackStreams.values()) {
      stream.highestExt = undefined;
      stream.midUpdateExt = undefined;
    }
  }

  /** Drop this receiver's reference to the transport-shared TWCC generator. */
  private releaseReceiverTWCC() {
    if (this.receiverTWCC && this.receiverTWCCTransport) {
      releaseTransportReceiverTWCC(
        this.receiverTWCCTransport,
        this.receiverTWCC,
      );
    }
    this.receiverTWCC = undefined;
    this.receiverTWCCTransport = undefined;
  }

  // todo fix
  get track() {
    return this.tracks[0] ?? this.defaultTrack;
  }

  /**
   * Internal (router): the newest SSRC learned from a packet for a remote
   * m-line without `a=ssrc` and without RIDs (RFC 9143 section 9.2); see
   * {@link fallbackStreams}.
   */
  get fallbackSsrc(): number | undefined {
    let newest: number | undefined;
    for (const ssrc of this.fallbackStreams.keys()) newest = ssrc;
    return newest;
  }

  /** Internal (router): every learned fallback SSRC, oldest first. */
  get fallbackSsrcs() {
    return [...this.fallbackStreams.keys()];
  }

  /**
   * Internal (router): a route to this receiver for `ssrc` is still in use:
   * a track has it (media SSRC from a description or packets), or a RID's
   * RTX learned it (`ridByRtxSsrc`, no track entry of its own).
   */
  knowsSsrc(ssrc: number) {
    return !!this.trackBySSRC[ssrc] || ssrc in this.ridByRtxSsrc;
  }

  /** Internal (router): `ssrc` is one of {@link fallbackSsrcs}. */
  hasFallbackSsrc(ssrc: number) {
    return this.fallbackStreams.has(ssrc);
  }

  /**
   * Internal (router): whether an RTP stream whose SSRC no description names
   * may be learned for this receiver: the remote description gave it neither
   * an SSRC nor a RID (no track besides the default one), and it is running.
   */
  get acceptsUnknownSsrc() {
    return !this.stopped && this.tracks.length === 0;
  }

  /**
   * Internal (router): the payload type is a negotiated media codec of this
   * receiver. RTX is not: without `ssrc-group:FID` nothing pairs an RTX SSRC
   * with the media SSRC.
   */
  receivesMediaPayloadType(payloadType: number) {
    const codec = this.codecs[payloadType];
    return !!codec && !isRtxCodec(codec);
  }

  /**
   * Internal (router): {@link receivesMediaPayloadType}, and the payload is
   * one this receiver can use ({@link parseMediaPayload}). A packet that is
   * not must not teach or move routing state: the router neither learns its
   * SSRC nor advances a fallback SSRC's mapping with it.
   *
   * @internal
   */
  receivesMediaPacket(packet: RtpPacket) {
    const codec = this.codecs[packet.header.payloadType];
    return (
      this.receivesMediaPayloadType(packet.header.payloadType) &&
      !("invalid" in this.parseMediaPayload(packet, codec))
    );
  }

  /**
   * Internal (router): a packet the router chose this receiver for but drops
   * before handing it over, because {@link receivesMediaPacket} refused its
   * payload. Only transport-wide CC observes it: its number is of the
   * transport, so leaving it out would report a received packet as lost. No
   * stream or route state changes, and nothing is queued for the router.
   *
   * @internal
   */
  observeDroppedPacket(packet: RtpPacket, extensions: Extensions) {
    const codec = this.codecs[packet.header.payloadType];
    this.observeTransportCc(packet, extensions, codec);
  }

  /** Internal (router): the payload type is a negotiated RTX codec of this receiver. */
  receivesRtxPayloadType(payloadType: number) {
    return isRtxCodec(this.codecs[payloadType]);
  }

  /**
   * Internal (router): learn `ssrc` for the default track (see
   * {@link fallbackStreams}). Earlier SSRCs stay mapped to the same track (a
   * late packet of a replaced stream is delivered, nothing is reset); the
   * oldest beyond the bound is forgotten and handed to the router through
   * {@link takeForgottenSsrcs}. `from` carries the stream state when a MID
   * moves the SSRC here from another m-line.
   * @internal
   */
  bindFallbackSsrc(
    ssrc: number,
    payloadType: number,
    from: { sequenceNumber: number; mid: boolean } | FallbackStream,
  ) {
    this.followSrtpRekey();
    const codec = deliveredTrackCodec(
      this.kind,
      this.codecs[payloadType],
      this.codecArray,
    );
    const stream: FallbackStream =
      "payloadType" in from
        ? { ...from, codec, payloadType }
        : {
            codec,
            payloadType,
            highestExt: extendRtpSequence(from.sequenceNumber, undefined),
            midUpdateExt: from.mid
              ? extendRtpSequence(from.sequenceNumber, undefined)
              : undefined,
          };
    this.fallbackStreams.delete(ssrc);
    this.fallbackStreams.set(ssrc, stream);
    const track = this.defaultTrack;
    track.ssrc = ssrc;
    track.codec = codec;
    this.trackBySSRC[ssrc] = track;
    this.learnedTrackSsrcs.add(ssrc);
    while (this.fallbackStreams.size > MAX_FALLBACK_SSRCS) {
      const [oldest] = this.fallbackStreams.keys();
      this.releaseFallbackSsrc(oldest);
    }
  }

  /**
   * Internal (router): where a packet of the learned fallback SSRC `ssrc`
   * stands, without changing anything: its extended sequence number and
   * whether its MID may update the mapping (RFC 9143 section 9.2: only a
   * packet newer than the last update does). The router applies it with
   * {@link acceptFallbackPacket} only once the packet is valid for the
   * receiver that takes it, so an invalid packet moves nothing.
   */
  observeFallbackPacket(ssrc: number, sequenceNumber: number) {
    this.followSrtpRekey();
    const stream = this.fallbackStreams.get(ssrc);
    if (!stream) return undefined;
    const ext = extendRtpSequence(sequenceNumber, stream.highestExt);
    const midMayUpdate =
      stream.midUpdateExt === undefined || ext > stream.midUpdateExt;
    return {
      ext,
      midMayUpdate,
      stream: {
        ...stream,
        highestExt: Math.max(stream.highestExt ?? ext, ext),
      },
    };
  }

  /**
   * Internal (router): a packet of the fallback SSRC `ssrc` at `ext` this
   * receiver takes (a negotiated media payload type): it advances the
   * highest sequence number and, with `ownMid`, the last MID update.
   */
  acceptFallbackPacket(ssrc: number, ext: number, ownMid: boolean) {
    const stream = this.fallbackStreams.get(ssrc);
    if (!stream) return;
    stream.highestExt = Math.max(stream.highestExt ?? ext, ext);
    if (ownMid) stream.midUpdateExt = ext;
  }

  /**
   * Internal (router): the fallback SSRC `ssrc` arrived with a RID this
   * m-line has no track for (a pending description's RID). The commit that
   * gives the RID hands the SSRC over ({@link adoptFallbackSsrcForRid}).
   */
  noteFallbackRid(ssrc: number, rid: string) {
    const stream = this.fallbackStreams.get(ssrc);
    if (stream) stream.rid = rid;
  }

  /** Internal: RID → newest fallback SSRC that carried it. */
  fallbackSsrcsByRid() {
    const out = new Map<string, number>();
    for (const [ssrc, stream] of this.fallbackStreams) {
      if (stream.rid !== undefined) out.set(stream.rid, ssrc);
    }
    return out;
  }

  /**
   * Internal: at the commit that gives `rid`, the SSRC that already carried
   * it is that RID's media SSRC (learned, so later packets without
   * `rtp-stream-id` keep reaching the RID's track). False without the track.
   */
  adoptFallbackSsrcForRid(rid: string, ssrc: number) {
    const track = this.trackByRID[rid];
    if (!track) return false;
    this.mediaSsrcByRid[rid] = ssrc;
    this.trackBySSRC[ssrc] = track;
    this.learnedTrackSsrcs.add(ssrc);
    return true;
  }

  /**
   * Internal (router): forget one learned fallback SSRC (evicted, or moved
   * to the m-line a newer MID names): its track entry, NACK holes and
   * per-SSRC receive state go, and {@link takeForgottenSsrcs} hands it to the
   * router to drop its learned route. Returns its stream state.
   * @internal
   */
  releaseFallbackSsrc(ssrc: number) {
    const stream = this.fallbackStreams.get(ssrc);
    if (!stream) return undefined;
    this.fallbackStreams.delete(ssrc);
    if (this.defaultTrack.ssrc === ssrc) this.showNewestFallbackSsrc();
    this.nack.forget(ssrc);
    this.forgetLearnedSsrc(ssrc);
    return stream;
  }

  /**
   * Internal (router): forget whatever packets taught this receiver about
   * `ssrc` — a fallback SSRC, a RID's media SSRC or a RID's RTX SSRC — when
   * a local sender or another m-line's description in the same RTP session
   * takes it. {@link takeForgottenSsrcs} hands it to the router to drop the
   * learned route. A description's own SSRC stays.
   */
  releaseLearnedSsrc(ssrc: number) {
    if (this.releaseFallbackSsrc(ssrc)) return;
    let learned = this.learnedTrackSsrcs.has(ssrc);
    for (const [rid, media] of Object.entries(this.mediaSsrcByRid)) {
      if (media !== ssrc) continue;
      delete this.mediaSsrcByRid[rid];
      learned = true;
    }
    if (ssrc in this.ridByRtxSsrc) {
      this.unbindRtxSsrc(ssrc);
      learned = true;
    }
    if (!learned) return;
    this.nack.forget(ssrc);
    this.forgetLearnedSsrc(ssrc);
  }

  /** The default track shows the newest learned fallback SSRC and its codec. */
  private showNewestFallbackSsrc() {
    const newest = this.fallbackSsrc;
    this.defaultTrack.ssrc = newest;
    const codec =
      newest === undefined
        ? undefined
        : this.fallbackStreams.get(newest)?.codec;
    if (codec) this.defaultTrack.codec = codec;
  }

  /**
   * Internal: forget every learned fallback SSRC, when a description gives
   * this m-line an SSRC or a RID or the transceiver goes. Returns them.
   */
  releaseFallbackSsrcs() {
    const released = this.fallbackSsrcs;
    for (const ssrc of released) this.releaseFallbackSsrc(ssrc);
    return released;
  }

  /**
   * Internal (router): the track a description's first SSRC binds when this
   * m-line had neither an SSRC nor a RID and `ontrack` already announced the
   * default track: the application keeps receiving on the object it got,
   * and `ontrack` does not fire again for it.
   */
  adoptDefaultTrack(ssrc: number, codec?: RTCRtpCodecParameters) {
    this.defaultTrack.ssrc = ssrc;
    this.defaultTrack.codec = codec ?? this.defaultTrack.codec;
    return this.defaultTrack;
  }

  /** Tracks with an SSRC whose statistics are reported (the fallback one too). */
  private get reportedTracks() {
    return this.fallbackSsrc === undefined ||
      this.tracks.includes(this.defaultTrack)
      ? this.tracks
      : [...this.tracks, this.defaultTrack];
  }

  get nackEnabled() {
    return this.codecArray[0]?.rtcpFeedback.find((f) => f.type === "nack");
  }

  get twccEnabled() {
    return this.codecArray[0]?.rtcpFeedback.find(
      (f) => f.type === useTWCC().type,
    );
  }

  /** `a=rtcp-fb:<pt> nack pli` (RFC 4585): a generic `nack` alone does not allow PLI. */
  get pliEnabled() {
    const pli = usePLI();
    return this.codecArray[0]?.rtcpFeedback.find(
      (f) => f.type === pli.type && f.parameter === pli.parameter,
    );
  }

  /**
   * Receive tables are keyed by payload type and RTX SSRC. With
   * `deferConflicts` (a pending offer or pranswer), a new key applies at once
   * so provisional RTP decodes, but a key the current session already uses
   * with another value is staged: current RTP keeps its codec and RTX pairing
   * until the transaction commits, and rollback drops the staged value.
   */
  prepareReceive(
    params: RTCRtpReceiveParameters,
    { deferConflicts = false }: { deferConflicts?: boolean } = {},
  ) {
    params.codecs.forEach((c) => {
      const existing = this.codecs[c.payloadType];
      if (deferConflicts && existing && !sameCodec(existing, c)) {
        this.stagedCodecs[c.payloadType] = c;
      } else {
        // The latest description decides the key: an earlier staged value
        // must not overwrite it at the commit.
        delete this.stagedCodecs[c.payloadType];
        this.codecs[c.payloadType] = c;
      }
    });
    const pairs = [
      ...params.encodings.flatMap((e) =>
        e.rtx ? [{ ssrc: e.ssrc, rtxSsrc: e.rtx.ssrc }] : [],
      ),
    ];
    if (deferConflicts) {
      this.stagedRidFidTable = Object.fromEntries(
        (params.ridRtxPairs ?? []).map(({ ssrc, rtxSsrc }) => [rtxSsrc, ssrc]),
      );
    }
    params.ridRtxPairs?.forEach(({ ssrc, rtxSsrc }) => {
      const existing = this.ridFidMediaByRtx[rtxSsrc];
      const inUse = existing === undefined && rtxSsrc in this.ridByRtxSsrc;
      const changes = existing !== undefined && existing !== ssrc;
      // Staged until the commit
      // (tests/media/firefoxSimulcastSsrc.test.ts "保留中の offer が同じ RTX SSRC に別の FID 媒体 SSRC を割り当てても、現行セッションの RTX は復元され、rollback 後も元の対応に戻る";
      // tests/media/firefoxSimulcastSsrc.test.ts "現行通信が repaired RID で RID high に学習した RTX SSRC を、保留中の offer が RID low の FID に記載しても、確定まで high の RTX は復元され、rollback 後も復元される").
      if (deferConflicts && (changes || inUse)) return;
      if (changes) this.unbindRtxSsrc(rtxSsrc);
      this.ridFidMediaByRtx[rtxSsrc] = ssrc;
    });
    pairs.forEach(({ ssrc, rtxSsrc }) => {
      const existing = this.ssrcByRtx[rtxSsrc];
      if (deferConflicts && existing !== undefined && existing !== ssrc) {
        this.stagedSsrcByRtx[rtxSsrc] = ssrc;
      } else {
        delete this.stagedSsrcByRtx[rtxSsrc];
        this.ssrcByRtx[rtxSsrc] = ssrc;
      }
    });
  }

  /**
   * Internal: drop values staged by an earlier remote pranswer. A later
   * pranswer or the final answer replaces that proposal as a whole.
   */
  discardStagedReceive() {
    clearTable(this.stagedCodecs);
    clearTable(this.stagedSsrcByRtx);
    this.stagedRidFidTable = undefined;
  }

  /** Internal: the transaction committed, staged payload types and RTX pairs apply. */
  commitStagedReceive() {
    Object.assign(this.codecs, this.stagedCodecs);
    Object.assign(this.ssrcByRtx, this.stagedSsrcByRtx);
    const before = { ...this.ridFidMediaByRtx };
    if (this.stagedRidFidTable) {
      // (tests/media/firefoxSimulcastSsrc.test.ts "再 offer が FID の組を外して確定したら、repaired RID のない RTX はその組で復元されない")
      clearTable(this.ridFidMediaByRtx);
      Object.assign(this.ridFidMediaByRtx, this.stagedRidFidTable);
    }
    clearTable(this.stagedCodecs);
    clearTable(this.stagedSsrcByRtx);
    this.stagedRidFidTable = undefined;
    this.unbindChangedFidRtx(before);
  }

  /** Internal: capture the decode tables for a negotiation rollback baseline. */
  snapshotReceiveTables() {
    return {
      codecs: { ...this.codecs },
      ssrcByRtx: { ...this.ssrcByRtx },
      stagedCodecs: { ...this.stagedCodecs },
      stagedSsrcByRtx: { ...this.stagedSsrcByRtx },
      ridFidMediaByRtx: { ...this.ridFidMediaByRtx },
      stagedRidFidTable: this.stagedRidFidTable && {
        ...this.stagedRidFidTable,
      },
    };
  }

  /** Internal: replace the decode tables with a rollback baseline. */
  restoreReceiveTables(
    snapshot: ReturnType<RTCRtpReceiver["snapshotReceiveTables"]>,
  ) {
    for (const [table, saved] of [
      [this.codecs, snapshot.codecs],
      [this.ssrcByRtx, snapshot.ssrcByRtx],
      [this.stagedCodecs, snapshot.stagedCodecs],
      [this.stagedSsrcByRtx, snapshot.stagedSsrcByRtx],
      [this.ridFidMediaByRtx, snapshot.ridFidMediaByRtx],
    ] as [Record<number, unknown>, Record<number, unknown>][]) {
      clearTable(table);
      Object.assign(table, saved);
    }
    this.stagedRidFidTable = snapshot.stagedRidFidTable && {
      ...snapshot.stagedRidFidTable,
    };
    this.droppedFidRtxSsrcs.length = 0;
  }

  /**
   * Internal: everything a negotiation may change on this receiver, for a
   * rollback baseline. Packet-driven runtime (statistics, NACK, RTCP) is not
   * part of it.
   * @internal
   */
  snapshotNegotiationState() {
    return {
      receiverTWCC: this.receiverTWCC,
      remoteStreamIds: [...this.remoteStreamIds],
      remoteStreamId: this.remoteStreamId,
      remoteTrackId: this.remoteTrackId,
      tracks: [...this.tracks],
      deferredRemote: this.deferredRemote,
      trackBySSRC: { ...this.trackBySSRC },
      /** SSRCs of `trackBySSRC` that packets taught (not description state). */
      learnedTrackSsrcs: [...this.learnedTrackSsrcs],
      trackByRID: { ...this.trackByRID },
      unboundTracks: [...this.unboundTracks],
      receiveTables: this.snapshotReceiveTables(),
    };
  }

  /**
   * Internal: return to a negotiation baseline taken by `snapshotNegotiationState`.
   * @internal
   */
  restoreNegotiationState(state: ReceiverNegotiationState) {
    // Transport-cc feedback a pending description started for this receiver
    // stops; the current session's feedback (if any) remains.
    if (this.receiverTWCC !== state.receiverTWCC) {
      if (this.receiverTWCC) this.receiverTWCC.twccRunning = false;
      this.receiverTWCC = state.receiverTWCC;
    }
    this.deferredRemote = state.deferredRemote;
    this.remoteStreamIds = state.remoteStreamIds;
    this.remoteStreamId = state.remoteStreamId;
    this.remoteTrackId = state.remoteTrackId;
    this.tracks.splice(0, this.tracks.length, ...state.tracks);
    // SSRCs learned from RID packets are live state, not SDP: keep those
    // whose track survives the rollback.
    // The fallback SSRC of an m-line without `a=ssrc` lives on the default
    // track, which is never in `tracks`; it survives when the baseline has no
    // track either (the m-line is still without SSRC and RID).
    const learnedTracks = Object.entries(this.trackBySSRC).filter(
      ([ssrc, track]) =>
        this.learnedTrackSsrcs.has(Number(ssrc)) &&
        !(ssrc in state.trackBySSRC) &&
        (state.tracks.includes(track) ||
          (track === this.defaultTrack && state.tracks.length === 0)),
    );
    // Packets taught before the baseline and later dropped (an SSRC retired
    // by a media SSRC change of its RID, or evicted): the baseline does not
    // bring them back.
    const forgotten = state.learnedTrackSsrcs.filter(
      (ssrc) => !(ssrc in this.trackBySSRC),
    );
    // RIDs only the rolled-back description gave (staged tracks, or tracks
    // it added): what their packets taught goes with them.
    const droppedRids = Object.keys(this.trackByRID).filter(
      (rid) => !(rid in state.trackByRID),
    );
    replaceTable(this.trackBySSRC, state.trackBySSRC);
    for (const ssrc of forgotten) delete this.trackBySSRC[ssrc];
    for (const [ssrc, track] of learnedTracks) {
      this.trackBySSRC[ssrc] = track;
    }
    // A baseline entry packets taught stays learned, even if the rolled-back
    // description named the same SSRC (which cleared the mark).
    for (const ssrc of state.learnedTrackSsrcs) {
      if (ssrc in this.trackBySSRC) this.learnedTrackSsrcs.add(ssrc);
    }
    replaceTable(this.trackByRID, state.trackByRID);
    this.unboundTracks = [...state.unboundTracks];
    for (const rid of droppedRids) {
      for (const rtxSsrc of [...(this.rtxSsrcsByRid[rid] ?? [])]) {
        this.unbindRtxSsrc(rtxSsrc);
        this.forgetLearnedSsrc(rtxSsrc);
      }
      delete this.rtxSsrcsByRid[rid];
      delete this.retiredSsrcsByRid[rid];
      delete this.mediaSsrcByRid[rid];
    }
    // A learned SSRC whose track did not survive is forgotten here and, via
    // `takeForgottenSsrcs`, in the router (`RtpRouter.restoreRoutes`), so the
    // same SSRC can be learned anew (for example as the fallback SSRC).
    for (const ssrc of [...this.learnedTrackSsrcs]) {
      if (ssrc in this.trackBySSRC) continue;
      this.learnedTrackSsrcs.delete(ssrc);
      this.forgetLearnedSsrc(ssrc);
    }
    // A track the rolled-back description rebound gets its SSRC back.
    for (const [ssrc, track] of Object.entries(state.trackBySSRC)) {
      if (!track.rid && !forgotten.includes(Number(ssrc))) {
        track.ssrc = Number(ssrc);
      }
    }
    // Learned fallback SSRCs follow the tables: those still mapped to the
    // default track stay while the m-line is without SSRC and RID (a
    // pending description never touched it, see `deferredRemote`); the
    // others are forgotten. The default track's SSRC is the newest kept.
    for (const ssrc of this.fallbackSsrcs) {
      if (this.trackBySSRC[ssrc] !== this.defaultTrack) {
        this.fallbackStreams.delete(ssrc);
      }
    }
    if (this.tracks.length > 0) this.releaseFallbackSsrcs();
    // Codec/RTX tables added or changed by a pending description are
    // dropped; current RTP is decoded exactly as before the transaction.
    this.restoreReceiveTables(state.receiveTables);
    // A stream learned with a payload type only the rolled-back description
    // gave is not a stream of the current session: it is forgotten too.
    for (const [ssrc, stream] of [...this.fallbackStreams]) {
      if (!this.codecs[stream.payloadType]) this.releaseFallbackSsrc(ssrc);
    }
    if (!this.tracks.includes(this.defaultTrack)) {
      this.showNewestFallbackSsrc();
    }
  }

  /**
   * Replace receiver codec state after a negotiated codec preference change.
   * Use only when the transaction commits; pending descriptions stage through
   * prepareReceive() so the current decode path remains available.
   */
  resyncCodecs(params: RTCRtpReceiveParameters, mediaSourceSsrc?: number) {
    // The committed description replaces the tables as a whole: values a
    // pending description staged must not come back at the commit.
    this.discardStagedReceive();
    clearTable(this.codecs);
    clearTable(this.ssrcByRtx);
    const before = { ...this.ridFidMediaByRtx };
    clearTable(this.ridFidMediaByRtx);
    this.prepareReceive(params);
    this.unbindChangedFidRtx(before);
    const codec = primaryTrackCodec(this.kind, params.codecs);
    if (codec) {
      for (const track of this.reportedTracks) track.codec = codec;
    }
    // Re-acquire before releasing the previous reference so a still-enabled
    // receiver keeps the same transport-wide history instead of recreating it.
    const previous = this.receiverTWCC;
    const previousTransport = this.receiverTWCCTransport;
    this.receiverTWCC = undefined;
    this.receiverTWCCTransport = undefined;
    if (mediaSourceSsrc != undefined) {
      this.setupTWCC(mediaSourceSsrc);
    }
    if (previous && previousTransport) {
      releaseTransportReceiverTWCC(previousTransport, previous);
    }
  }

  /**
   * Attach this receiver to the DTLS-transport-scoped TWCC generator.
   * BUNDLE audio/video share one {@link ReceiverTWCC} so interleaved
   * transport-wide sequences are not reported as loss.
   */
  setupTWCC(mediaSourceSsrc: number, negotiated = !!this.twccEnabled) {
    if (!negotiated || !this.dtlsTransport) {
      return;
    }
    if (!this.receiverTWCC) {
      this.receiverTWCC = acquireTransportReceiverTWCC(
        this.dtlsTransport,
        this.rtcpSsrc,
        mediaSourceSsrc,
      );
      this.receiverTWCCTransport = this.dtlsTransport;
      return;
    }
    this.receiverTWCC.setMediaSourceSsrc(mediaSourceSsrc);
  }

  /**
   * Internal: tracks a replaced remote offer gave this receiver stay its
   * tracks; the SSRCs the replacing offer gives take them over.
   */
  keepUnboundTracks(tracks: MediaStreamTrack[]) {
    for (const track of tracks) {
      if (track.rid || this.tracks.includes(track)) continue;
      this.tracks.push(track);
      this.unboundTracks.push(track);
    }
  }

  /** Internal: a superseded pending description no longer routes `ssrc`. */
  releaseProvisionalSsrc(ssrc: number) {
    const track = this.trackBySSRC[ssrc];
    if (!track || track.rid) return;
    delete this.trackBySSRC[ssrc];
    this.unboundTracks.push(track);
  }

  addTrack(track: MediaStreamTrack) {
    // An SSRC is any 32-bit value, 0 included: test for a missing one only.
    if (
      track.ssrc !== undefined &&
      !track.rid &&
      !this.trackBySSRC[track.ssrc] &&
      this.unboundTracks.length > 0
    ) {
      const unbound =
        this.unboundTracks.find((t) => t.ssrc === track.ssrc) ??
        this.unboundTracks[0];
      this.unboundTracks = this.unboundTracks.filter((t) => t !== unbound);
      unbound.ssrc = track.ssrc;
      unbound.codec = track.codec ?? unbound.codec;
      this.trackBySSRC[track.ssrc] = unbound;
      this.learnedTrackSsrcs.delete(track.ssrc);
      return false;
    }
    const exist = this.tracks.find((t) => {
      if (this.unboundTracks.includes(t)) return false;
      if (t.rid) {
        return t.rid === track.rid;
      }
      if (t.ssrc !== undefined) {
        return t.ssrc === track.ssrc;
      }
    });
    if (exist) {
      return false;
    }
    this.tracks.push(track);
    if (track.ssrc !== undefined) {
      this.trackBySSRC[track.ssrc] = track;
      this.learnedTrackSsrcs.delete(track.ssrc);
    }
    if (track.rid) {
      this.trackByRID[track.rid] = track;
    }
    return true;
  }

  stop() {
    this.stopped = true;
    this.rtcpRunning = false;
    this.rtcpCancel.abort();

    this.releaseReceiverTWCC();
    this.nack.close();
    clearTable(this.mediaSsrcByRid);
    clearTable(this.ridByRtxSsrc);
    clearTable(this.ridFidMediaByRtx);
    this.stagedRidFidTable = undefined;
    clearTable(this.rtxSsrcsByRid);
    clearTable(this.repairedMediaByRtx);
    clearTable(this.retiredSsrcsByRid);
    this.forgottenSsrcs.length = 0;
    this.droppedFidRtxSsrcs.length = 0;
    this.rejectedSsrcs.length = 0;
  }

  /**transceiver の停止確定時に remote track を ended にする */
  endTracks() {
    for (const track of [...this.tracks, this.defaultTrack]) {
      track.stop();
    }
  }

  async runRtcp() {
    if (this.rtcpRunning || this.stopped) return;
    this.rtcpRunning = true;

    try {
      while (this.rtcpRunning) {
        await setTimeout(500 + Math.random() * 1000, undefined, {
          signal: this.rtcpCancel.signal,
        });

        const packets = this.buildReceiverReports();
        const dtls = this.dtlsTransport;
        const srtp = dtls?.srtp;

        try {
          if (this.config.debug.receiverReportDelay) {
            await setTimeout(this.config.debug.receiverReportDelay);
          }
          // One datagram each: many report blocks do not fit an MTU.
          for (const packet of packets) {
            // Re-keyed while waiting: the rest describes streams, and repeats
            // Sender Report times, of the old keys.
            if (this.dtlsTransport === dtls && dtls?.srtp !== srtp) break;
            await this.dtlsTransport.sendRtcp([packet]);
          }
        } catch (error) {
          log("sendRtcp failed", error);
          await setTimeout(500 + Math.random() * 1000);
        }
      }
    } catch (error) {}
  }

  /**
   * Receiver Reports covering every remote stream, at least one; starts their
   * next loss interval.
   */
  private buildReceiverReports() {
    this.followSrtpRekey();
    const reports = Object.entries(this.remoteStreams).map(([ssrc, stream]) => {
      let lastSRtimestamp = 0,
        delaySinceLastSR = 0;
      if (this.lastSRtimestamp[ssrc]) {
        lastSRtimestamp = this.lastSRtimestamp[ssrc];
        const delaySeconds =
          getStatsTimestamp() / 1000 - this.receiveLastSRTimestamp[ssrc];
        if (delaySeconds > 0 && delaySeconds < 65536) {
          delaySinceLastSR = int(delaySeconds * 65536);
        }
      }

      return new RtcpReceiverInfo({
        ssrc: Number(ssrc),
        ...stream.takeReceptionReport(),
        lsr: lastSRtimestamp,
        dlsr: delaySinceLastSR,
      });
    });
    const packets: RtcpRrPacket[] = [];
    do {
      packets.push(
        new RtcpRrPacket({
          ssrc: this.rtcpSsrc,
          reports: reports.splice(0, MAX_REPORT_BLOCKS),
        }),
      );
    } while (reports.length > 0);
    return packets;
  }

  private getInboundRtpStatsId(track: MediaStreamTrack) {
    return generateStatsId("inbound-rtp", track.id ?? track.uuid);
  }

  private getRemoteOutboundRtpStatsId(track: MediaStreamTrack) {
    return generateStatsId("remote-outbound-rtp", track.id ?? track.uuid);
  }

  getStatsRootIds(selector?: MediaStreamTrack) {
    return this.reportedTracks
      .filter((track) => (!selector ? true : track === selector))
      .filter((track) => track.ssrc !== undefined)
      .map((track) => this.getInboundRtpStatsId(track));
  }

  collectStats(timestamp: number): RTCStats[] {
    const stats: RTCStats[] = [];
    const transportId = this.dtlsTransport
      ? generateStatsId("transport", this.dtlsTransport.id)
      : undefined;
    const activeCodec = this.codecArray[0];
    const emittedCodecIds = new Set<string>();

    // Collect stats for each track
    for (const track of this.reportedTracks) {
      if (track.ssrc === undefined) continue;

      const streamStats = this.remoteStreams[track.ssrc];

      // Inbound RTP stats
      const hasRemoteTimestamp =
        this.remoteTimestampsBySsrc[track.ssrc] !== undefined;
      const remoteId =
        this.lastSRtimestamp[track.ssrc] !== undefined || hasRemoteTimestamp
          ? this.getRemoteOutboundRtpStatsId(track)
          : undefined;
      const codecId =
        activeCodec && transportId
          ? generateCodecStatsId(
              transportId,
              activeCodec.payloadType,
              track.id ?? track.uuid,
            )
          : undefined;

      if (
        activeCodec &&
        transportId &&
        codecId &&
        !emittedCodecIds.has(codecId)
      ) {
        emittedCodecIds.add(codecId);
        const codecStats: RTCCodecStats = {
          type: "codec",
          id: codecId,
          timestamp,
          payloadType: activeCodec.payloadType,
          transportId,
          mimeType: activeCodec.mimeType,
          clockRate: activeCodec.clockRate,
          channels: activeCodec.channels,
          sdpFmtpLine: activeCodec.parameters,
        };
        stats.push(codecStats);
      }

      const inboundRtpStats: RTCInboundRtpStreamStats = {
        type: "inbound-rtp",
        id: this.getInboundRtpStatsId(track),
        timestamp,
        ssrc: track.ssrc,
        kind: this.kind,
        transportId,
        codecId,
        mid: this.sdesMid,
        trackIdentifier: track.id ?? track.uuid,
        packetsReceived: streamStats?.packets_received ?? 0,
        bytesReceived: streamStats?.bytesReceived ?? 0,
        headerBytesReceived: streamStats?.headerBytesReceived ?? 0,
        packetsLost: streamStats?.packets_lost ?? 0,
        jitter: streamStats?.clockRate
          ? streamStats.jitter / streamStats.clockRate
          : undefined,
        lastPacketReceivedTimestamp: streamStats?.lastPacketReceivedTimestamp,
        remoteId,
        nackCount: this.nackCountBySsrc[track.ssrc] || undefined,
        pliCount: this.pliCountBySsrc[track.ssrc] || undefined,
      };
      stats.push(inboundRtpStats);

      // Remote outbound RTP stats (if we have SR info)
      if (remoteId) {
        const remoteOutboundStats: RTCRemoteOutboundRtpStreamStats = {
          type: "remote-outbound-rtp",
          id: this.getRemoteOutboundRtpStatsId(track),
          timestamp,
          ssrc: track.ssrc,
          kind: this.kind,
          transportId,
          codecId: inboundRtpStats.codecId,
          localId: inboundRtpStats.id,
          remoteTimestamp: this.remoteTimestampsBySsrc[track.ssrc],
          reportsSent: this.senderReportsReceivedBySsrc[track.ssrc] ?? 0,
          packetsSent: this.remotePacketCountBySsrc[track.ssrc],
          bytesSent: this.remoteOctetCountBySsrc[track.ssrc],
        };
        stats.push(remoteOutboundStats);
      }
    }

    return stats;
  }

  async getStats(): Promise<RTCStatsReport> {
    const timestamp = getStatsTimestamp();
    const stats = this.collectStats(timestamp);

    if (this.dtlsTransport) {
      stats.push(...(await this.dtlsTransport.getStats(timestamp)));
    }

    return buildStatsReport(stats, this.getStatsRootIds());
  }

  /**
   * Internal: whether PLI is negotiated for `mediaSsrc`, and the payload type
   * that decides it. PLI follows the negotiated receive codec of this SSRC:
   * the live codec table (current while a proposal is pending, switched at
   * commit and restored on rollback), not the codec its track was created with.
   */
  pliNegotiation(mediaSsrc: number) {
    const payloadType =
      this.payloadTypeBySsrc[mediaSsrc] ??
      this.trackBySSRC[mediaSsrc]?.codec?.payloadType;
    const codec =
      payloadType != undefined ? this.codecs[payloadType] : undefined;
    return {
      payloadType: codec ? payloadType : undefined,
      allowed: codec
        ? hasFeedback(codec, usePLI().type, usePLI().parameter)
        : !!this.pliEnabled,
    };
  }

  async sendRtcpPLI(mediaSsrc: number) {
    if (!this.pliNegotiation(mediaSsrc).allowed) {
      log("pli not supported", { mediaSsrc });
      return;
    }

    if (this.stopped) {
      return;
    }

    log("sendRtcpPLI", { mediaSsrc });

    const packet = new RtcpPayloadSpecificFeedback({
      feedback: new PictureLossIndication({
        senderSsrc: this.rtcpSsrc,
        mediaSsrc,
      }),
    });
    try {
      this.pliCountBySsrc[mediaSsrc] =
        (this.pliCountBySsrc[mediaSsrc] ?? 0) + 1;
      await this.dtlsTransport.sendRtcp([packet]);
    } catch (error) {
      log(error);
    }
  }

  handleRtcpPacket(packet: RtcpPacket) {
    this.followSrtpRekey();
    switch (packet.type) {
      case RtcpSrPacket.type:
        {
          const sr = packet as RtcpSrPacket;
          this.lastSRtimestamp[sr.ssrc] = compactNtp(
            sr.senderInfo.ntpTimestamp,
          );
          this.receiveLastSRTimestamp[sr.ssrc] = getStatsTimestamp() / 1000;
          this.senderReportsReceivedBySsrc[sr.ssrc] =
            (this.senderReportsReceivedBySsrc[sr.ssrc] ?? 0) + 1;
          this.remoteTimestampsBySsrc[sr.ssrc] = ntpTimeToEpochMs(
            sr.senderInfo.ntpTimestamp,
          );
          this.remotePacketCountBySsrc[sr.ssrc] = sr.senderInfo.packetCount;
          this.remoteOctetCountBySsrc[sr.ssrc] = sr.senderInfo.octetCount;

          const track = this.trackBySSRC[packet.ssrc];
          if (track) {
            track.onReceiveRtcp.execute(packet);
          }
        }
        break;
    }
    this.onRtcp.execute(packet);
  }

  // The RTP entry points below check the SRTP keys before anything else: also a
  // packet that is dropped or delivered raw (an unnegotiated payload type)
  // may read or leave state of its keys
  // (tests/media/unknownPayloadRtp.test.ts "最初に届く未交渉 PT の番号を、前の鍵の padding の分だけ詰めない").
  handleRtpBySsrc = (packet: RtpPacket, extensions: Extensions) => {
    this.followSrtpRekey();
    const track = this.trackBySSRC[packet.header.ssrc];

    this.handleRTP(packet, extensions, track);
  };

  handleRtpByRid = (packet: RtpPacket, rid: string, extensions: Extensions) => {
    this.followSrtpRekey();
    const track = this.trackByRID[rid];
    const { ssrc } = packet.header;
    if (!track) {
      // TWCC は transport 全体の番号なので記録し、経路は学習させない。
      log("rid has no track", rid);
      this.rejectedSsrcs.push(ssrc);
      this.handleRTP(packet, extensions);
      return;
    }
    const codec = this.codecs[packet.header.payloadType];
    if (!codec) {
      // 未交渉の payload type は媒体として扱わない。既定では handleRTP も破棄し、
      // deliverUnknownPayloadRtp: true のときだけ解決済みの track へ生のまま渡す。
      // どちらも RID の媒体 SSRC の切り替えや経路・track の学習には使わない。
      log("rid packet with unknown payload type", {
        rid,
        ssrc,
        payloadType: packet.header.payloadType,
      });
      this.rejectedSsrcs.push(ssrc);
      this.deliverUnknownPayload(packet, extensions, track);
      return;
    }
    if (isRtxCodec(codec)) {
      // RTX that names its RID with rtp-stream-id instead of the repaired one.
      this.handleRtxByRid(packet, rid, extensions);
      return;
    }
    if (this.isRetired(rid, ssrc)) {
      this.dropRetired(packet, extensions);
      return;
    }
    // 壊れた payload は RID の媒体 SSRC の切り替えや track の学習より前に破棄する
    // (tests/media/router.test.ts "確立済みの RID に別 SSRC の不正な RED が届いても、媒体 SSRC は切り替わらず後続の正規パケットが届く (%s)")。
    const payload = this.parseMediaPayload(packet, codec);
    if ("invalid" in payload) {
      this.dropInvalidPayload(packet, extensions, codec, payload.invalid);
      return;
    }
    if (this.mediaSsrcByRid[rid] !== ssrc) this.switchRidMedia(rid, ssrc);
    if (!this.trackBySSRC[ssrc]) {
      this.trackBySSRC[ssrc] = track;
      this.learnedTrackSsrcs.add(ssrc);
    }

    this.handleRTP(packet, extensions, track, undefined, payload);
  };

  /**
   * Internal (router): a packet of `ssrc` routed here is handled by its
   * repaired RID `repairedRid`
   * (tests/media/firefoxSimulcastRepairedRidRoute.test.ts "simulcast (RID) RTX routed by SSRC with a repaired RID (readsRepairedRid)").
   */
  readsRepairedRid(ssrc: number, repairedRid: string) {
    if (!this.trackByRID[repairedRid]) return false;
    if (ssrc in this.ridFidMediaByRtx) return true;
    return (
      !(ssrc in this.ridByRtxSsrc) &&
      this.trackBySSRC[ssrc] === undefined &&
      this.ssrcByRtx[ssrc] === undefined
    );
  }

  /**
   * An RTX packet that names the RID it repairs (`repaired-rtp-stream-id`).
   * The RTX SSRC is bound to that RID; the packet is restored only when it
   * fills a hole of the RID's current media SSRC (see {@link mediaSsrcOfRtx}).
   */
  handleRtxByRid = (
    packet: RtpPacket,
    repairedRid: string,
    extensions: Extensions,
  ) => {
    this.followSrtpRekey();
    if (!this.trackByRID[repairedRid]) {
      log("repaired rid has no track", repairedRid);
      this.rejectedSsrcs.push(packet.header.ssrc);
      this.handleRTP(packet, extensions);
      return;
    }
    if (!isRtxCodec(this.codecs[packet.header.payloadType])) {
      // 交渉済みの RTX でないパケットは RTX SSRC として結び付けない。
      log("repaired rid packet is not rtx", packet.header.payloadType);
      this.rejectedSsrcs.push(packet.header.ssrc);
      this.handleRTP(packet, extensions);
      return;
    }
    if (this.isRetired(repairedRid, packet.header.ssrc)) {
      this.dropRetired(packet, extensions);
      return;
    }
    this.bindRtxSsrc(packet.header.ssrc, repairedRid);
    this.handleRTP(packet, extensions, undefined, repairedRid);
  };

  private isRetired(rid: string, ssrc: number) {
    return this.retiredSsrcsByRid[rid]?.includes(ssrc) ?? false;
  }

  /**
   * A late packet of a media or RTX SSRC a change of its RID replaced: only
   * transport-wide CC (a transport-level sequence) observes it; it is not
   * delivered, routed or counted.
   */
  private dropRetired(packet: RtpPacket, extensions: Extensions) {
    log("packet of a replaced ssrc dropped", packet.header.ssrc);
    this.forgottenSsrcs.push(packet.header.ssrc);
    const codec = this.codecs[packet.header.payloadType];
    if (codec) this.observeTransportCc(packet, extensions, this.aptOf(codec));
  }

  /**
   * The RID's media SSRC changed without renegotiation: a reset of its
   * stream. The old media SSRC's NACK requests and holes end together
   * (`NackHandler.forget`), its learned route / track / per-SSRC state are
   * released, and it is retired with the RTX SSRCs that repaired it, so
   * their late packets are dropped: once replaced, nothing tells an RTX
   * packet of the old stream from one of the new stream reliably enough.
   */
  private switchRidMedia(rid: string, ssrc: number) {
    const old = this.mediaSsrcByRid[rid];
    this.mediaSsrcByRid[rid] = ssrc;
    if (old === undefined) return;
    log("rid media ssrc changed", { rid, old, ssrc });
    this.nack.forget(old);
    this.retire(rid, old);
    for (const rtxSsrc of [...(this.rtxSsrcsByRid[rid] ?? [])]) {
      if (this.repairedMediaByRtx[rtxSsrc] === old) {
        if (rtxSsrc in this.ridFidMediaByRtx) {
          // A FID RTX SSRC stays the layer's
          // (tests/media/firefoxSimulcastSsrc.test.ts "repaired RID がなくても、旧媒体 SSRC を修復した FID の RTX SSRC は、媒体 SSRC の切り替え後に新しい媒体の欠落を復元する").
          delete this.repairedMediaByRtx[rtxSsrc];
        } else {
          this.unbindRtxSsrc(rtxSsrc);
          this.retire(rid, rtxSsrc);
        }
      }
    }
  }

  /**
   * The RID carrying `media`, or having carried it before a media SSRC change
   * (tests/media/firefoxSimulcastSsrc.test.ts "repaired RID がなく、切り替え前に RTX を受信していなくても、切り替え後に初めて届いた FID の RTX SSRC は新しい媒体の欠落を復元する").
   */
  private ridOfFidMedia(media: number) {
    for (const [rid, current] of Object.entries(this.mediaSsrcByRid)) {
      if (current === media) return rid;
    }
    for (const [rid, retired] of Object.entries(this.retiredSsrcsByRid)) {
      if (retired.includes(media)) return rid;
    }
    return undefined;
  }

  /**
   * An RTX SSRC whose FID pair the commit added, changed or removed forgets
   * its repaired-RID binding
   * (tests/media/firefoxSimulcastSsrc.test.ts "repaired RID で結合を学習した後に FID が加わり、さらに FID の媒体 SSRC が変わって確定しても、新しい媒体を学習するまでは旧媒体の欠落を復元しない").
   */
  private unbindChangedFidRtx(before: { [rtxSsrc: number]: number }) {
    for (const rtx of new Set([
      ...Object.keys(before),
      ...Object.keys(this.ridFidMediaByRtx),
    ])) {
      const rtxSsrc = Number(rtx);
      if (before[rtxSsrc] === this.ridFidMediaByRtx[rtxSsrc]) continue;
      if (rtxSsrc in this.ridByRtxSsrc) this.unbindRtxSsrc(rtxSsrc);
      if (!(rtxSsrc in this.ridFidMediaByRtx)) {
        this.droppedFidRtxSsrcs.push(rtxSsrc);
      }
    }
  }

  private retire(rid: string, ssrc: number) {
    const retired = (this.retiredSsrcsByRid[rid] ??= []);
    retired.push(ssrc);
    if (retired.length > MAX_RETIRED_SSRCS_PER_RID) retired.shift();
    this.forgetLearnedSsrc(ssrc);
  }

  /** Bind `rtxSsrc` to `rid`, evicting beyond {@link MAX_RTX_SSRCS_PER_RID}. */
  private bindRtxSsrc(rtxSsrc: number, rid: string) {
    const previous = this.ridByRtxSsrc[rtxSsrc];
    if (previous === rid) return;
    if (previous !== undefined) this.unbindRtxSsrc(rtxSsrc);
    this.ridByRtxSsrc[rtxSsrc] = rid;
    const ssrcs = (this.rtxSsrcsByRid[rid] ??= []);
    ssrcs.push(rtxSsrc);
    if (ssrcs.length <= MAX_RTX_SSRCS_PER_RID) return;
    // 現在の媒体 SSRC を修復したことのない RTX SSRC を古い順に先に追い出す。
    const current = this.mediaSsrcByRid[rid];
    const evicted =
      ssrcs.find(
        (candidate) =>
          candidate !== rtxSsrc &&
          this.repairedMediaByRtx[candidate] !== current,
      ) ?? ssrcs[0];
    this.unbindRtxSsrc(evicted);
    this.forgetLearnedSsrc(evicted);
  }

  private unbindRtxSsrc(rtxSsrc: number) {
    const rid = this.ridByRtxSsrc[rtxSsrc];
    const list = rid === undefined ? undefined : this.rtxSsrcsByRid[rid];
    const index = list?.indexOf(rtxSsrc) ?? -1;
    if (index >= 0) list!.splice(index, 1);
    delete this.ridByRtxSsrc[rtxSsrc];
    delete this.repairedMediaByRtx[rtxSsrc];
  }

  /**
   * Drop what packets taught about an SSRC the per-RID bound evicted: its
   * learned track, its per-SSRC receive state (unless a description or a
   * track still names it) and, through {@link takeForgottenSsrcs}, its
   * learned route in the router.
   */
  private forgetLearnedSsrc(ssrc: number) {
    if (this.learnedTrackSsrcs.has(ssrc)) {
      delete this.trackBySSRC[ssrc];
      this.learnedTrackSsrcs.delete(ssrc);
    }
    const described =
      this.trackBySSRC[ssrc] !== undefined ||
      this.tracks.some((track) => track.ssrc === ssrc) ||
      [this.ssrcByRtx, this.ridFidMediaByRtx].some((table) =>
        Object.entries(table).some(
          ([rtx, media]) => Number(rtx) === ssrc || media === ssrc,
        ),
      );
    if (!described) {
      for (const table of [
        this.remoteStreams,
        this.senderReportsReceivedBySsrc,
        this.remoteTimestampsBySsrc,
        this.remotePacketCountBySsrc,
        this.remoteOctetCountBySsrc,
        this.nackCountBySsrc,
        this.pliCountBySsrc,
        this.probePaddingCompactBySsrc,
        this.payloadTypeBySsrc,
        this.lastSRtimestamp,
        this.receiveLastSRTimestamp,
      ]) {
        delete table[ssrc];
      }
    }
    this.forgottenSsrcs.push(ssrc);
  }

  /**
   * Internal (router): FID RTX SSRCs a commit removed that the description
   * no longer describes otherwise; their description routes go
   * (tests/media/firefoxSimulcastRepairedRidRoute.test.ts "確定で FID の組が外れた RTX SSRC を BUNDLE の別 m-line が MID と repaired RID 付きで使うと、その m-line の RID のトラックへ復元される";
   * tests/media/firefoxSimulcastRepairedRidRoute.test.ts "RID の m-line が FID の組を外して SSRC で送る記述に変わっても、a=ssrc の RTX として記述された RTX SSRC は経路を失わず復元される").
   */
  takeDroppedFidRtxSsrcs() {
    if (this.droppedFidRtxSsrcs.length === 0) return [];
    return [...new Set(this.droppedFidRtxSsrcs.splice(0))].filter(
      (ssrc) =>
        !(ssrc in this.ridFidMediaByRtx) &&
        this.trackBySSRC[ssrc] === undefined &&
        this.ssrcByRtx[ssrc] === undefined,
    );
  }

  /**
   * Internal (router): SSRCs whose packet-driven route is no longer wanted:
   * retired by a media SSRC change of their RID or evicted by a bound. The
   * router drops their learned routes after each packet.
   */
  takeForgottenSsrcs() {
    return this.forgottenSsrcs.length === 0
      ? []
      : this.forgottenSsrcs.splice(0);
  }

  /**
   * Internal (router): SSRCs of packets this receiver rejected as invalid
   * (an unnegotiated payload type, a non-RTX packet naming a repaired RID, a
   * RID without a track, a malformed RED payload). Such a packet must not
   * teach a route, but it says nothing against a route learned before it:
   * the router undoes only a route the rejected packet itself just added.
   */
  takeRejectedSsrcs() {
    return this.rejectedSsrcs.length === 0 ? [] : this.rejectedSsrcs.splice(0);
  }

  /**
   * Media SSRC an RTX packet repairs. SDP pairing (`ssrc-group:FID`) names
   * it. Otherwise only the current media SSRC of the RID the RTX SSRC is
   * bound to is a candidate, and the packet must fill a hole NACK detected
   * on it: its original number is in the hole ledger (requested by NACK, or
   * requested earlier and still kept) and its timestamp fits the packets
   * received around the gap (`NackHandler.canRepair`). Duplicates of
   * received packets, numbers NACK never asked for and packets of another
   * stream are dropped. Streams whose sequence numbers and timestamps start
   * at the same values (against RFC 3550 section 5.1) cannot be told apart.
   */
  private mediaSsrcOfRtx(
    rtx: RtpPacket,
    mediaCodec: RTCRtpCodecParameters,
    repairedRid?: string,
  ): number | undefined {
    const rtxSsrc = rtx.header.ssrc;
    const bySdp = this.ssrcByRtx[rtxSsrc];
    if (bySdp !== undefined) return bySdp;
    // The repaired RID, else the FID media SSRC's RID, else the bound RID
    // (tests/media/firefoxSimulcastSsrc.test.ts "FID の RTX SSRC から、すでに受信済みの番号の遅延 RTX が来ても重複して配送しない").
    const fidMedia = this.ridFidMediaByRtx[rtxSsrc];
    const rid =
      repairedRid ??
      (fidMedia !== undefined
        ? this.ridOfFidMedia(fidMedia)
        : this.ridByRtxSsrc[rtxSsrc]);
    // (tests/media/router.test.ts "同じ RID の媒体 SSRC が切り替わると旧 SSRC の欠落の要求と台帳は同時に消え、遅れて届いた旧 RTX は破棄される")
    if (rid !== undefined && this.isRetired(rid, rtxSsrc)) return undefined;
    const media = rid === undefined ? undefined : this.mediaSsrcByRid[rid];
    if (media === undefined) return undefined;
    const slack = Math.round(
      mediaCodec.clockRate * RTX_TIMESTAMP_SLACK_SECONDS,
    );
    if (
      !this.nack.canRepair(
        media,
        rtx.payload.readUInt16BE(0),
        rtx.header.timestamp,
        slack,
      )
    ) {
      return undefined;
    }
    if (this.ridByRtxSsrc[rtxSsrc] === rid) {
      this.repairedMediaByRtx[rtxSsrc] = media;
    }
    return media;
  }

  /**
   * The payload of a packet of the negotiated `codec`, checked before the
   * packet changes any state. Only RED (RFC 2198) is parsed here: a RED
   * payload that does not parse (empty, a truncated header, a block longer
   * than the packet) or whose primary (last) block names a payload type that
   * was not negotiated is `invalid`. Padding-only packets (no payload) and RTX
   * packets are not parsed. Only the parser's verdict on the received bytes
   * is caught: errors elsewhere still propagate.
   */
  private parseMediaPayload(
    packet: RtpPacket,
    codec: RTCRtpCodecParameters,
  ): { red?: Red } | { invalid: string } {
    if (!isCodecNamed(codec, "red") || isPaddingOnlyRtpPacket(packet)) {
      return {};
    }
    let red: Red;
    try {
      red = Red.deSerialize(packet.payload);
    } catch (error) {
      return { invalid: (error as Error).message };
    }
    // RFC 2198: redundant blocks (F=1) come first and the primary block's
    // header (F=0) ends the header list. An unnegotiated redundant block does
    // not invalidate the packet; delivery skips it.
    const primary = red.header.fields[red.header.fields.length - 1];
    if (!(primary.blockPT in this.codecs)) {
      return { invalid: `RED primary block payload type ${primary.blockPT}` };
    }
    return { red };
  }

  /**
   * A packet whose payload {@link parseMediaPayload} rejected, dropped where
   * it arrived like a packet of an unnegotiated payload type (dropped unless
   * {@link PeerConfig.deliverUnknownPayloadRtp}): it is not
   * delivered, counted in the receive statistics, used for NACK or RTCP, and
   * it teaches no route (`rejectedSsrcs`). Transport-wide CC still observes
   * it, as a late packet of a retired SSRC ({@link dropRetired}): its number
   * is of the transport, not of the stream.
   */
  private dropInvalidPayload(
    packet: RtpPacket,
    extensions: Extensions,
    codec: RTCRtpCodecParameters,
    reason: string,
  ) {
    log("malformed RED payload dropped", {
      ssrc: packet.header.ssrc,
      payloadType: packet.header.payloadType,
      reason,
    });
    this.rejectedSsrcs.push(packet.header.ssrc);
    this.observeTransportCc(packet, extensions, this.aptOf(codec));
  }

  /**
   * A packet of an unnegotiated payload type. Dropped by default. With
   * {@link PeerConfig.deliverUnknownPayloadRtp} it is handed to the track it
   * already resolved to (SSRC and RID routes alike) as
   * {@link RtpReceivePacketType.unknownPayload}, through {@link emitReceiveRtp}.
   * It is raw: not counted in the receive statistics, not used for NACK or
   * RTCP, and it neither unmutes the track nor replaces `track.header`.
   * Padding-only packets carry no media and are not delivered.
   */
  private deliverUnknownPayload(
    packet: RtpPacket,
    extensions: Extensions,
    track: MediaStreamTrack | undefined,
  ) {
    if (
      this.config.deliverUnknownPayloadRtp !== true ||
      !track ||
      isPaddingOnlyRtpPacket(packet)
    ) {
      return;
    }
    this.emitReceiveRtp(track, packet, extensions, {
      type: RtpReceivePacketType.unknownPayload,
    });
  }

  /** The codec an RTX codec's `apt` names, or `codec` itself. */
  private aptOf(codec: RTCRtpCodecParameters) {
    if (!isRtxCodec(codec)) return codec;
    const { apt } = codecParametersFromString(codec.parameters ?? "");
    return this.codecs[apt];
  }

  private observeTransportCc(
    packet: RtpPacket,
    extensions: Extensions,
    mediaCodec: RTCRtpCodecParameters | undefined,
  ) {
    if (mediaCodec && hasFeedback(mediaCodec, useTWCC().type)) {
      this.setupTWCC(packet.header.ssrc, true);
    }
    if (this.receiverTWCC) {
      const transportSequenceNumber = extensions[
        RTP_EXTENSION_URI.transportWideCC
      ] as TransportWideCCPayload;

      if (transportSequenceNumber !== undefined) {
        this.receiverTWCC.setMediaSourceSsrc?.(packet.header.ssrc);
        this.receiverTWCC.handleTWCC(transportSequenceNumber);
      }
    }
  }

  private handleRTP(
    packet: RtpPacket,
    extensions: Extensions,
    track?: MediaStreamTrack,
    repairedRid?: string,
    parsed?: { red?: Red },
  ) {
    if (this.stopped) {
      return;
    }

    const codec = this.codecs[packet.header.payloadType];
    if (!codec) {
      // log("unknown codec " + packet.header.payloadType);
      this.deliverUnknownPayload(packet, extensions, track);
      return;
    }
    // 統計・TWCC・payloadTypeBySsrc を更新する前に、壊れた payload を破棄する。
    const payload = parsed ?? this.parseMediaPayload(packet, codec);
    if ("invalid" in payload) {
      this.dropInvalidPayload(packet, extensions, codec, payload.invalid);
      return;
    }

    let remoteStream = this.remoteStreams[packet.header.ssrc];
    if (!remoteStream) {
      remoteStream = new StreamStatistics(codec.clockRate);
      this.remoteStreams[packet.header.ssrc] = remoteStream;
    }
    remoteStream.add(packet);

    const paddingOnly = isPaddingOnlyRtpPacket(packet);
    let receiveType: RtpReceivePacketType = paddingOnly
      ? RtpReceivePacketType.padding
      : RtpReceivePacketType.media;
    let mediaCodec = codec;
    if (isRtxCodec(codec)) {
      const aptCodec = this.aptOf(codec);
      if (!aptCodec) {
        log("rtx apt codec not found", { parameters: codec.parameters });
        return;
      }
      mediaCodec = aptCodec;
    }

    this.observeTransportCc(packet, extensions, mediaCodec);

    // RTCP feedback follows the codec this packet was negotiated with, not
    // whichever payload type happens to sort first in the receive table.
    if (isRtxCodec(codec)) {
      // Padding-only RTX (probe / bandwidth padding) carries no original
      // packet: TWCC above already observed it, nothing is delivered.
      if (packet.payload.length < 2) return;
      const originalSsrc = this.mediaSsrcOfRtx(packet, mediaCodec, repairedRid);
      if (originalSsrc === undefined) {
        log("rtx media ssrc not resolved", { rtxSsrc: packet.header.ssrc });
        return;
      }

      packet = unwrapRtx(packet, mediaCodec.payloadType, originalSsrc);
      track = this.trackBySSRC[originalSsrc];
      receiveType = RtpReceivePacketType.retransmission;
    }

    const { red } = payload;

    this.payloadTypeBySsrc[packet.header.ssrc] = mediaCodec.payloadType;

    if (track?.kind === "video" && hasFeedback(mediaCodec, "nack")) {
      this.nack.addPacket(
        packet,
        receiveType === RtpReceivePacketType.retransmission,
      );
    }

    if (track) {
      const info: RtpReceiveInfo = { type: receiveType };
      if (red) {
        if (track.kind === "audio") {
          const payloads = this.audioRedHandler.push(
            red,
            packet,
            (payloadType) => payloadType in this.codecs,
          );
          for (const recovered of payloads) {
            this.emitReceiveRtp(track, recovered, extensions, {
              type: RtpReceivePacketType.media,
            });
          }
        } else {
        }
      } else {
        this.emitReceiveRtp(track, packet, extensions, info);
      }
    }

    if (!this.rtcpRunning) this.runRtcp();
  }

  /**
   * Deliver a packet on {@link MediaStreamTrack.onReceiveRtp}.
   * When {@link PeerConfig.filterProbePaddingOnReceiveRtp} is true (opt-in),
   * padding-only probes are omitted and media sequence numbers are compacted
   * by on-time padding strictly before that packet in extended seq space.
   * Late padding (arriving after media with a higher original seq) is ignored
   * so already-delivered mappings are not rewritten.
   * Default is false so `onReceiveRtp` matches the wire sequence.
   */
  private emitReceiveRtp(
    track: MediaStreamTrack,
    packet: RtpPacket,
    extensions: Extensions,
    info: RtpReceiveInfo,
  ) {
    const headerExtensions = this.headerExtensionsOf?.(packet);
    if (headerExtensions) info = { ...info, headerExtensions };
    if (this.config.filterProbePaddingOnReceiveRtp === true) {
      const compacted = this.compactProbePaddingSequence(packet, info);
      if (!compacted) {
        return;
      }
      track.onReceiveRtp.execute(compacted, extensions, info);
      return;
    }

    track.onReceiveRtp.execute(packet.clone(), extensions, info);
  }

  /**
   * Filter padding and compact media seq using extended sequence position.
   * Returns undefined when the packet is skipped padding.
   */
  private compactProbePaddingSequence(
    packet: RtpPacket,
    info: RtpReceiveInfo,
  ): RtpPacket | undefined {
    const ssrc = packet.header.ssrc;
    let state = this.probePaddingCompactBySsrc[ssrc];
    if (!state) {
      state = {
        onTimePaddingExt: new Set<number>(),
        prunedOnTimeCount: 0,
      };
      this.probePaddingCompactBySsrc[ssrc] = state;
    }

    const ext = extendRtpSequence(packet.header.sequenceNumber, state.lastExt);
    state.lastExt = ext;

    if (info.type === RtpReceivePacketType.padding) {
      const late =
        state.maxDeliveredMediaExt !== undefined &&
        ext <= state.maxDeliveredMediaExt;
      if (!late) {
        state.onTimePaddingExt.add(ext);
      }
      this.pruneProbePaddingCompact(state);
      return undefined;
    }

    let skip = state.prunedOnTimeCount;
    for (const paddingExt of state.onTimePaddingExt) {
      if (paddingExt < ext) {
        skip++;
      }
    }

    const delivered = packet.clone();
    delivered.header.sequenceNumber = (ext - skip) & 0xffff;
    state.maxDeliveredMediaExt =
      state.maxDeliveredMediaExt === undefined
        ? ext
        : Math.max(state.maxDeliveredMediaExt, ext);
    this.pruneProbePaddingCompact(state);
    return delivered;
  }

  private pruneProbePaddingCompact(state: ProbePaddingCompactState) {
    if (state.lastExt === undefined) {
      return;
    }
    const horizon = state.lastExt - 0x10000;
    if (horizon <= 0) {
      return;
    }
    for (const paddingExt of state.onTimePaddingExt) {
      if (paddingExt < horizon) {
        state.onTimePaddingExt.delete(paddingExt);
        state.prunedOnTimeCount++;
      }
    }
  }
}

type ProbePaddingCompactState = {
  lastExt?: number;
  maxDeliveredMediaExt?: number;
  onTimePaddingExt: Set<number>;
  prunedOnTimeCount: number;
};

/** RFC 3550-style 16-bit sequence extension from the previous packet. */
function extendRtpSequence(seq: number, lastExt: number | undefined): number {
  const seq16 = seq & 0xffff;
  if (lastExt === undefined) {
    return seq16;
  }
  const lastSeq = lastExt & 0xffff;
  let roc = (lastExt - lastSeq) / 0x10000;
  const delta = seq16 - lastSeq;
  if (delta < -0x8000) {
    roc += 1;
  } else if (delta > 0x8000) {
    roc -= 1;
  }
  return roc * 0x10000 + seq16;
}

function isRtxCodec(codec: RTCRtpCodecParameters | undefined) {
  return codec !== undefined && isCodecNamed(codec, "rtx");
}

/** `codec.name` is the lower case `name`; without splitting the MIME type per packet. */
function isCodecNamed({ mimeType }: RTCRtpCodecParameters, name: string) {
  const start = mimeType.indexOf("/") + 1;
  return (
    mimeType.length - start === name.length &&
    mimeType.slice(start).toLowerCase() === name
  );
}

function clearTable(table: Record<number, unknown>) {
  for (const key of Object.keys(table)) delete table[Number(key)];
}

/** Replace the entries of a string-keyed table in place (keys may be RIDs). */
function replaceTable<T>(table: Record<string, T>, source: Record<string, T>) {
  for (const key of Object.keys(table)) delete table[key];
  Object.assign(table, source);
}

const feedbackKey = (codec: RTCRtpCodecParameters) =>
  codec.rtcpFeedback
    .map((f) => `${f.type} ${f.parameter ?? ""}`)
    .sort()
    .join(",");

function sameCodec(a: RTCRtpCodecParameters, b: RTCRtpCodecParameters) {
  return (
    a.mimeType.toLowerCase() === b.mimeType.toLowerCase() &&
    a.clockRate === b.clockRate &&
    (a.channels ?? 1) === (b.channels ?? 1) &&
    (a.parameters ?? "") === (b.parameters ?? "") &&
    feedbackKey(a) === feedbackKey(b)
  );
}

function hasFeedback(
  codec: RTCRtpCodecParameters | undefined,
  type: string,
  parameter?: string,
) {
  return !!codec?.rtcpFeedback.some(
    (f) =>
      f.type === type && (parameter === undefined || f.parameter === parameter),
  );
}
