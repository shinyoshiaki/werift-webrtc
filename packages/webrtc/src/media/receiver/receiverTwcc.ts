import { setTimeout } from "timers/promises";

import { uint8Add, uint24 } from "../../imports/commonSansIo";
import {
  debug,
  PacketStatus,
  RecvDelta,
  RtcpTransportLayerFeedback,
  RunLengthChunk,
  type SrtpSession,
  type StatusVectorChunk,
  TransportWideCC,
} from "../../imports/rtp";
import type { RTCDtlsTransport } from "../../transport/dtls";
import { microTime } from "../../utils";

const log = debug("werift:packages/webrtc/media/receiver/receiverTwcc");

const DELTA_TICK_US = 250;
/** A recv delta is an int16 number of ticks on the wire. */
const MIN_DELTA_TICKS = -0x8000;
const MAX_DELTA_TICKS = 0x7fff;
/** Wire reference_time counts 64ms units. */
const REFERENCE_TIME_UNIT_US = 64_000n;
const TWCC_SEQ_MOD = 0x10000;
/**
 * Retain only holes in the most recent 256 reported transport sequences. Like
 * libwebrtc, which also limits late arrivals by sequence number only, there is
 * no time limit: at a low packet rate a correction can be seconds late. A GCC
 * sender then computes a propagation RTT of that length from the correction and
 * may lower its target briefly, until the next regular feedback.
 */
const CORRECTION_WINDOW = 256;
/** Max packets in one feedback window (below half the sequence space). */
const MAX_FEEDBACK_SPAN = 0x7fff;
/** Wire RunLengthChunk.runLength is 13 bits → max 8191. */
const RUN_LENGTH_MAX = 8191;

type ExtensionInfo = {
  tsn: number;
  timestamp: bigint;
  /**
   * Extended TSN, unwrapped against the highest one received so far. Entries
   * set without it (tests) are unwrapped when the feedback is built.
   */
  ext?: number;
};

/**
 * One {@link ReceiverTWCC} per DTLS transport, held by the transport
 * (`RTCDtlsTransport.sharedReceiverTWCC`). BUNDLE multiplexes audio/video
 * onto a shared transport-wide sequence; per-receiver generators would treat
 * the other stream's TSNs as PacketNotReceived.
 */
export type SharedReceiverTWCC = {
  instance: ReceiverTWCC;
  refs: number;
};

/**
 * Return the transport-scoped TWCC generator, creating it on first use.
 * Each acquire must be matched by {@link releaseTransportReceiverTWCC}.
 */
export function acquireTransportReceiverTWCC(
  dtlsTransport: RTCDtlsTransport,
  rtcpSsrc: number,
  mediaSourceSsrc: number,
): ReceiverTWCC {
  const existing = dtlsTransport.sharedReceiverTWCC;
  if (existing) {
    existing.refs++;
    existing.instance.setMediaSourceSsrc(mediaSourceSsrc);
    return existing.instance;
  }
  const instance = new ReceiverTWCC(dtlsTransport, rtcpSsrc, mediaSourceSsrc);
  dtlsTransport.sharedReceiverTWCC = { instance, refs: 1 };
  return instance;
}

/**
 * Drop one holder of the transport-scoped generator. The periodic loop stops
 * when the last receiver on that DTLS transport releases.
 */
export function releaseTransportReceiverTWCC(
  dtlsTransport: RTCDtlsTransport,
  instance: ReceiverTWCC,
): void {
  const entry = dtlsTransport.sharedReceiverTWCC;
  if (!entry || entry.instance !== instance) {
    return;
  }
  entry.refs--;
  if (entry.refs > 0) {
    return;
  }
  instance.twccRunning = false;
  dtlsTransport.sharedReceiverTWCC = undefined;
}

/**
 * Receiver-side TWCC feedback generator.
 *
 * One instance is shared per DTLS transport (see {@link acquireTransportReceiverTWCC})
 * so BUNDLE streams share a single transport-wide feedback window.
 *
 * Feedback triggers: every 100ms (periodic) or when >10 packets are buffered.
 * Status chunks cover the full transport-sequence span (including gaps as
 * PacketNotReceived), including losses that straddle feedback boundaries via
 * {@link nextReportTsn}. Late arrivals can correct recent PacketNotReceived
 * reports once without moving the forward cursor or repeating receipts.
 *
 * TSNs are unwrapped against the highest one received (pin
 * `RemoteEstimatorProxy` SeqNumUnwrapper): a jump of up to half the 16-bit
 * space is forward, anything further back is late. Pending packets are
 * reported in windows of at most {@link MAX_FEEDBACK_SPAN} packets. When the
 * first new packet is that far or further past the cursor, the cursor jumps to
 * it (the gap is not reported), so feedback never stalls after a long loss.
 * A feedback also ends before a packet whose receive time an int16 delta cannot
 * reach (about 8.19s); the next one starts there with its own reference time,
 * as libwebrtc does.
 */
export class ReceiverTWCC {
  private dtlsTransport: RTCDtlsTransport;
  private rtcpSsrc: number;
  private mediaSourceSsrc: number;

  /**
   * Packets waiting for a feedback by extended TSN: two far jumps within one
   * batch can bring the same 16-bit TSN twice.
   */
  extensionInfo: {
    [ext: number]: ExtensionInfo;
  } = {};
  private pendingCount = 0;
  /** Periodic 100ms loop runs while true (enabled in constructor). */
  twccRunning = true;
  /** uint8 */
  fbPktCount = 0;
  /** Extended form of {@link nextReportTsn}. */
  private nextReportExt?: number;
  /** Highest extended TSN received (unwrap reference). */
  private highestRecvExt?: number;
  /** Extended TSNs reported as not received that a late arrival may correct. */
  private readonly reportedMissing = new Set<number>();
  /** SRTP session the state belongs to; another one means new keys. */
  private srtpSession?: SrtpSession;

  /**
   * Next transport sequence that should appear in feedback (16-bit).
   * When set, a feedback that receives only TSN N reports any missing
   * sequences from this cursor through N as PacketNotReceived.
   */
  get nextReportTsn(): number | undefined {
    return this.nextReportExt === undefined
      ? undefined
      : this.nextReportExt & 0xffff;
  }
  set nextReportTsn(tsn: number | undefined) {
    this.reportedMissing.clear();
    this.nextReportExt = tsn === undefined ? undefined : this.unwrapTsn(tsn);
  }

  constructor(
    dtlsTransport: RTCDtlsTransport,
    rtcpSsrc: number,
    mediaSourceSsrc: number,
  ) {
    this.dtlsTransport = dtlsTransport;
    this.rtcpSsrc = rtcpSsrc;
    this.mediaSourceSsrc = mediaSourceSsrc;
    this.runTWCC();
  }

  /**
   * libwebrtc RemoteEstimatorProxy puts the latest RTP SSRC into
   * `media_ssrc`; it does not mean that SSRC owns the TSN range.
   */
  setMediaSourceSsrc(mediaSourceSsrc: number) {
    this.mediaSourceSsrc = mediaSourceSsrc;
  }

  /**
   * After an SRTP re-key (the peer restarted DTLS) the peer may count from any
   * TSN: start from its next packet, like a new receiver. Pending packets are
   * dropped, not reported: the feedback would be protected with the new keys,
   * and the peer would match the old numbers against packets it sent since.
   */
  private followSrtpRekey() {
    const { srtp } = this.dtlsTransport;
    if (srtp === this.srtpSession) return;
    const rekeyed = this.srtpSession !== undefined;
    this.srtpSession = srtp;
    if (!rekeyed) return;
    this.extensionInfo = {};
    this.pendingCount = 0;
    this.nextReportExt = undefined;
    this.highestRecvExt = undefined;
    this.reportedMissing.clear();
  }

  handleTWCC(transportSequenceNumber: number) {
    this.followSrtpRekey();
    const tsn = transportSequenceNumber & 0xffff;
    const ext = this.unwrapTsn(tsn);
    this.highestRecvExt = Math.max(this.highestRecvExt ?? ext, ext);
    const info: ExtensionInfo = {
      tsn,
      timestamp: microTime(),
      ext,
    };
    if (this.extensionInfo[ext] === undefined) this.pendingCount++;
    this.extensionInfo[ext] = info;

    if (this.pendingCount > 10) {
      this.sendTWCC();
    }
  }

  private async runTWCC() {
    while (this.twccRunning) {
      this.sendTWCC();
      await setTimeout(100);
    }
  }

  private sendTWCC() {
    this.followSrtpRekey();
    const entries = Object.values(this.extensionInfo);
    this.extensionInfo = {};
    this.pendingCount = 0;
    if (entries.length === 0) return;

    const byExt = new Map<number, ExtensionInfo>();
    for (const e of entries) {
      const ext = e.ext ?? this.unwrapTsn(e.tsn);
      // Behind the cursor, only a number reported as not received is reported
      // again, once; duplicates and older numbers are dropped.
      if (
        this.nextReportExt !== undefined &&
        ext < this.nextReportExt &&
        !this.reportedMissing.delete(ext)
      ) {
        continue;
      }
      byExt.set(ext, e);
    }
    const pending = [...byExt.keys()].sort((a, b) => a - b);

    let i = 0;
    while (i < pending.length) {
      const first = pending[i]!;
      const cursor = this.nextReportExt;
      const correction = cursor !== undefined && first < cursor;
      // Continue from the cursor unless the gap alone fills a window.
      const base =
        !correction &&
        cursor !== undefined &&
        first - cursor < MAX_FEEDBACK_SPAN
          ? cursor
          : first;
      // Wire reference_time is floor(ms / 64): the first delta is relative to
      // the same truncated clock.
      const referenceTimeUnits =
        byExt.get(first)!.timestamp / REFERENCE_TIME_UNIT_US;
      const referenceTimeUs = referenceTimeUnits * REFERENCE_TIME_UNIT_US;
      const deltaTicks = new Map<number, number>();
      let reconstructedTicks = 0;
      let last = first;
      while (i < pending.length && pending[i]! - base < MAX_FEEDBACK_SPAN) {
        const ext = pending[i]!;
        // Correct contiguous runs separately: spanning a packet reported
        // earlier would mark it as not received again.
        if (correction && (ext >= cursor || ext > last + 1)) break;
        // Measure from the time the peer reconstructs so rounding errors do
        // not accumulate.
        const arrivalUs = Number(byExt.get(ext)!.timestamp - referenceTimeUs);
        const ticks =
          Math.round(arrivalUs / DELTA_TICK_US) - reconstructedTicks;
        if (ticks < MIN_DELTA_TICKS || ticks > MAX_DELTA_TICKS) break;
        reconstructedTicks += ticks;
        deltaTicks.set(ext, ticks);
        last = ext;
        i++;
      }
      this.sendFeedbackWindow(
        base,
        last - base + 1,
        Number(referenceTimeUnits),
        deltaTicks,
      );
      if (correction) continue;
      this.nextReportExt = last + 1;
      this.rememberMissing(base, last, deltaTicks);
    }
  }

  /**
   * Keep the holes of the feedback `base`..`last` for a later correction, and
   * forget those that left the window.
   */
  private rememberMissing(
    base: number,
    last: number,
    received: Map<number, number>,
  ) {
    const oldest = last + 1 - CORRECTION_WINDOW;
    // Holes are inserted in sequence order, so only a prefix expires.
    for (const missing of this.reportedMissing) {
      if (missing >= oldest) break;
      this.reportedMissing.delete(missing);
    }
    for (let ext = Math.max(base, oldest); ext < last; ext++) {
      if (!received.has(ext)) this.reportedMissing.add(ext);
    }
  }

  /**
   * Send one feedback for `packetStatusCount` sequences from extended `base`.
   * `deltaTicks` holds the recv delta of each received one.
   */
  private sendFeedbackWindow(
    base: number,
    packetStatusCount: number,
    referenceTimeUnits: number,
    deltaTicks: Map<number, number>,
  ) {
    const baseSequenceNumber = base & 0xffff;
    const packetChunks: (RunLengthChunk | StatusVectorChunk)[] = [];
    const recvDeltas: RecvDelta[] = [];
    const statuses: PacketStatus[] = [];

    for (let offset = 0; offset < packetStatusCount; offset++) {
      const ticks = deltaTicks.get(base + offset);
      if (ticks === undefined) {
        statuses.push(PacketStatus.TypeTCCPacketNotReceived);
        continue;
      }
      const recvDelta = new RecvDelta({ delta: ticks * DELTA_TICK_US });
      recvDelta.parseDelta();
      recvDeltas.push(recvDelta);
      statuses.push(recvDelta.type!);
    }

    // Compress status series into RunLength chunks (split at 13-bit max).
    let runStatus = statuses[0];
    let runStart = 0;
    for (let i = 1; i <= statuses.length; i++) {
      const done = i === statuses.length;
      const status = done ? undefined : statuses[i];
      if (done || status !== runStatus) {
        pushRunLengthChunks(packetChunks, runStatus, i - runStart);
        if (!done) {
          runStatus = status!;
          runStart = i;
        }
      }
    }

    const packet = new RtcpTransportLayerFeedback({
      feedback: new TransportWideCC({
        senderSsrc: this.rtcpSsrc,
        mediaSourceSsrc: this.mediaSourceSsrc,
        baseSequenceNumber,
        packetStatusCount,
        referenceTime: uint24(referenceTimeUnits),
        fbPktCount: this.fbPktCount,
        recvDeltas,
        packetChunks,
      }),
    });

    this.dtlsTransport.sendRtcp([packet]).catch((err) => {
      log(err);
    });

    this.fbPktCount = uint8Add(this.fbPktCount, 1);
  }

  /**
   * Unwrap a 16-bit TSN to the extended value nearest the highest received
   * (exactly half the space counts as forward).
   */
  private unwrapTsn(tsn: number): number {
    const ref = this.highestRecvExt ?? this.nextReportExt;
    if (ref === undefined) return tsn & 0xffff;
    let delta = ((tsn & 0xffff) - (ref & 0xffff) + TWCC_SEQ_MOD) % TWCC_SEQ_MOD;
    if (delta > TWCC_SEQ_MOD / 2) delta -= TWCC_SEQ_MOD;
    return ref + delta;
  }
}

/** Split a run into one or more RunLengthChunk (max 8191 each). */
function pushRunLengthChunks(
  out: (RunLengthChunk | StatusVectorChunk)[],
  packetStatus: PacketStatus,
  runLength: number,
) {
  let remaining = runLength;
  while (remaining > 0) {
    const n = Math.min(remaining, RUN_LENGTH_MAX);
    out.push(
      new RunLengthChunk({
        packetStatus,
        runLength: n,
      }),
    );
    remaining -= n;
  }
}
