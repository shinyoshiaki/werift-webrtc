// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import {
  hasTwccReceiveTiming,
  type TransportWideCC,
  TransportWideSeqUnwrapper,
  TWCC_REFERENCE_TIME_MOD,
  TWCC_REFERENCE_TIME_UNIT_MS,
  TwccReferenceTimeUnwrapper,
} from "../../../imports/rtpSansIo";
import type { SentInfo } from "../bandwidthEstimator";

/**
 * History span limit in extended transport-wide sequence numbers.
 *
 * Every key kept in history lies in `(latestSent - span, latestSent]`. With a
 * span below half of the 16-bit space, a 16-bit feedback number maps onto at
 * most one history entry, and the nearest-generation unwrap cannot pick the
 * wrong one.
 */
export const kTwccFeedbackHistoryMaxSeqSpan = 0x8000;

/** One sent packet matched against a TWCC feedback. */
export interface TwccPacketFeedback {
  /** Extended (unwrapped) transport-wide sequence number. */
  extSeq: number;
  /** Observation recorded when the packet was sent. */
  sent: SentInfo;
  /** False when this feedback reports the packet as not received. */
  received: boolean;
  /**
   * Receive time in ms on a continuous timeline (24-bit reference_time
   * unwrapped). `undefined` when lost or reported without a receive delta.
   */
  recvMs?: number;
  /** True when an earlier feedback already reported up to or past this packet. */
  late: boolean;
  /**
   * True when this entry repeats or corrects an earlier report of the packet:
   * it was reported as not received, or it is {@link late} in a feedback that
   * was not itself reordered (then the earlier report did not arrive).
   */
  correction: boolean;
}

/**
 * How the last feedback continues the previous ones. Covers every feedback of
 * the transport, also one without packets of this sender.
 *
 * A receiver reports contiguous ranges and corrects a late arrival in a
 * feedback of its own. When the report of the loss does not arrive, the
 * correction looks like the next regular feedback, until the next one: that
 * skips packets although no feedback is missing in between.
 * @internal
 */
export interface TwccFeedbackOrder {
  /** Reports packets past every earlier feedback. */
  forward: boolean;
  /** Forward, but reports before it are missing. */
  gap: boolean;
  /** Packets of this sender that the missing reports cover, in send order. */
  missing: readonly SentInfo[];
  /**
   * Forward after missing reports, so it may be a correction. The next forward
   * feedback tells ({@link previous}).
   */
  unconfirmed: boolean;
  /**
   * What this feedback tells about the previous forward one if that was
   * unconfirmed: a regular one (this one continues it), a correction, or
   * unknown (reports are missing in between again).
   */
  previous: "regular" | "correction" | "unknown";
}

const kNotForward: TwccFeedbackOrder = {
  forward: false,
  gap: false,
  missing: [],
  unconfirmed: false,
  previous: "unknown",
};

/**
 * Normalizes TWCC feedback before any estimator sees it
 * (pin `TransportFeedbackAdapter`).
 *
 * - Sent packets are kept by extended transport-wide sequence, in send order.
 * - Feedback numbers are unwrapped against the previous feedback (seeded by the
 *   latest sent number), never by searching generations.
 * - A packet reported as received is removed from history, so every sent
 *   packet is reported as received **at most once**. Later re-reports
 *   (duplicate or corrective feedback) are ignored.
 * - A packet reported as not received stays in history; a later feedback may
 *   still report it as received. Such an entry is marked
 *   {@link TwccPacketFeedback.correction}.
 *
 * Time contract. Three times are involved, all on the caller's clock (ms):
 * - `SentInfo.sendingAtMs`: right before the packet is handed to ICE.
 * - `SentInfo.sentAtMs`: when the send completed ({@link onSent} is called
 *   at or after this time).
 * - `nowMs` of {@link onFeedback} / {@link prune}: when the feedback arrived
 *   or the caller ticks.
 *
 * The adapter keeps a monotonic clock: the largest `sentAtMs` / `nowMs` seen.
 * A packet's age is `clock - sendingAtMs`. A packet is in range while its age
 * is at most `maxAgeMs` and it lies less than
 * {@link kTwccFeedbackHistoryMaxSeqSpan} behind the latest sent sequence.
 * {@link onFeedback} checks every matched packet against this range at match
 * time, so it never returns an out-of-range packet regardless of call order.
 * Pruning only bounds memory.
 *
 * Shared by every {@link BandwidthEstimator} that consumes TWCC (lightweight, GCC).
 */
export class TwccFeedbackAdapter {
  private readonly maxAgeMs: number;
  /**
   * Send history by extended sequence. Entries confirmed in order are kept in
   * ascending sequence and send-time order (`RTCRtpSender` samples
   * `sendingAtMs` synchronously right after allocating the TSN), so pruning
   * can stop at the first entry still in range.
   */
  private readonly history = new Map<number, SentInfo>();
  /**
   * Keys confirmed after a larger sequence (concurrent sends completing out of
   * order). They break the insertion order above, so {@link prune} checks
   * each of them individually instead of relying on the early stop.
   */
  private readonly outOfOrderKeys = new Set<number>();
  /** Keys in history that a feedback has reported as not received. */
  private readonly reportedLostKeys = new Set<number>();
  private readonly sentUnwrapper = new TransportWideSeqUnwrapper();
  private readonly refTimeUnwrapper = new TwccReferenceTimeUnwrapper();
  private lastFeedbackSeq: number | undefined;
  /** Highest extended sequence any feedback reported on. */
  private highestReportedSeq: number | undefined;
  /** Latest `fbPktCount` (8 bit), ignoring reordered feedback. */
  private lastFeedbackCount: number | undefined;
  /** A feedback is missing since the last forward one. */
  private feedbackMissing = false;
  /** First sequence of the last forward feedback while it is unconfirmed. */
  private unconfirmedSeq: number | undefined;
  /** Highest reported number, without feedback that may be a correction. */
  private confirmedSeq: number | undefined;
  /**
   * The receiver does not report losses between two feedbacks (werift 0.26 and
   * older). It does not correct late arrivals either.
   */
  private skipsLosses = false;
  private lastOrder = kNotForward;
  /** Monotonic clock: largest `sentAtMs` / `nowMs` seen (see time contract). */
  private clockMs = Number.NEGATIVE_INFINITY;

  /**
   * @param maxAgeMs Max age (`clock - sendingAtMs`) of a packet that may
   *   still be matched.
   */
  constructor(maxAgeMs: number) {
    this.maxAgeMs = maxAgeMs;
  }

  /** Number of packets still waiting for a received report. */
  get size(): number {
    return this.history.size;
  }

  /**
   * Order of the last {@link onFeedback}.
   * @internal
   */
  get order(): TwccFeedbackOrder {
    return this.lastOrder;
  }

  /** Latest extended sequence recorded by {@link onSent}. */
  get latestSentSeq(): number | undefined {
    return this.sentUnwrapper.last;
  }

  /**
   * Record a sent packet. `info.wideSeq` is the extended transport-wide
   * sequence number and is kept exactly, even when confirmations arrive out
   * of order. Advances the clock to `info.sentAtMs`.
   * @returns extended sequence used as the history key
   */
  onSent(info: SentInfo): number {
    const previousLatest = this.sentUnwrapper.last;
    const extSeq = this.sentUnwrapper.advanceSent(info.wideSeq);
    this.advanceClock(info.sentAtMs);
    this.forget(extSeq);
    const outOfOrder = previousLatest !== undefined && extSeq <= previousLatest;
    // A late confirmation already outside the span / age window is not kept,
    // so the history span stays below half of the 16-bit space.
    if (!this.isOutOfRange(extSeq, info)) {
      this.history.set(extSeq, info);
      if (outOfOrder) this.outOfOrderKeys.add(extSeq);
    }
    this.pruneHistory();
    return extSeq;
  }

  /**
   * Advance the clock to `nowMs` and drop entries now out of range. Memory
   * bound only: {@link onFeedback} checks the range itself.
   */
  prune(nowMs: number): void {
    this.advanceClock(nowMs);
    this.pruneHistory();
  }

  private advanceClock(nowMs: number) {
    if (Number.isFinite(nowMs)) this.clockMs = Math.max(this.clockMs, nowMs);
  }

  private pruneHistory() {
    for (const [extSeq, info] of this.history) {
      if (this.outOfOrderKeys.has(extSeq)) continue;
      if (!this.isOutOfRange(extSeq, info)) break;
      this.forget(extSeq);
    }
    for (const extSeq of this.outOfOrderKeys) {
      const info = this.history.get(extSeq);
      if (!info || this.isOutOfRange(extSeq, info)) {
        this.forget(extSeq);
      }
    }
  }

  private isOutOfRange(extSeq: number, info: SentInfo) {
    const latest = this.sentUnwrapper.last;
    const tooOld = this.clockMs - info.sendingAtMs > this.maxAgeMs;
    const tooFar =
      latest !== undefined && latest - extSeq >= kTwccFeedbackHistoryMaxSeqSpan;
    return tooOld || tooFar;
  }

  private forget(extSeq: number) {
    this.history.delete(extSeq);
    this.outOfOrderKeys.delete(extSeq);
    this.reportedLostKeys.delete(extSeq);
  }

  /**
   * Match one TWCC feedback against the send history.
   * Results are in extended-sequence (send) order. Packets this sender did not
   * send (other BUNDLE senders), already reported as received, or out of
   * range at match time (see time contract) are omitted.
   * @param nowMs Feedback arrival time; advances the clock.
   */
  onFeedback(feedback: TransportWideCC, nowMs: number): TwccPacketFeedback[] {
    this.advanceClock(nowMs);
    let results = feedback.packetResults;
    if (Number.isFinite(feedback.referenceTime)) {
      const wrappedBase =
        (feedback.referenceTime & (TWCC_REFERENCE_TIME_MOD - 1)) *
        TWCC_REFERENCE_TIME_UNIT_MS;
      const continuousBase = this.refTimeUnwrapper.unwrapBaseMs(
        feedback.referenceTime,
      );
      const shift = continuousBase - wrappedBase;
      if (shift !== 0) {
        results = results.map((result) => {
          if (!result.received || !Number.isFinite(result.receivedAtMs)) {
            return result;
          }
          result.receivedAtMs += shift;
          return result;
        });
      }
    }
    const out: TwccPacketFeedback[] = [];
    const highestBefore = this.highestReportedSeq;
    let reordered = this.isReorderedFeedback(feedback.fbPktCount);
    let first = Number.POSITIVE_INFINITY;
    let last = Number.NEGATIVE_INFINITY;
    for (const result of results) {
      const extSeq = this.unwrapFeedbackSeq(result.sequenceNumber);
      first = Math.min(first, extSeq);
      last = Math.max(last, extSeq);
      const sent = this.history.get(extSeq);
      if (!sent) continue;
      if (this.isOutOfRange(extSeq, sent)) {
        this.forget(extSeq);
        continue;
      }
      const late = highestBefore !== undefined && extSeq <= highestBefore;
      const correction =
        this.reportedLostKeys.has(extSeq) || (late && !reordered);
      if (!result.received) {
        this.reportedLostKeys.add(extSeq);
        out.push({ extSeq, sent, received: false, late, correction });
        continue;
      }
      this.forget(extSeq);
      out.push({
        extSeq,
        sent,
        received: true,
        recvMs: hasTwccReceiveTiming(result) ? result.receivedAtMs : undefined,
        late,
        correction,
      });
    }
    if (
      reordered &&
      highestBefore !== undefined &&
      first === highestBefore + 1
    ) {
      // Continues the reports with an older count: the receiver restarted it.
      this.lastFeedbackCount = (feedback.fbPktCount - 1) & 0xff;
      reordered = false;
    }
    this.lastOrder = this.advanceOrder(
      feedback.fbPktCount,
      reordered,
      first,
      last,
    );
    this.pruneHistory();
    // Real feedback is already ordered; keep synthetic input deterministic.
    return out.sort((a, b) => a.extSeq - b.extSeq);
  }

  /** `fbPktCount` is behind the latest one: sent earlier, arrived later. */
  private isReorderedFeedback(count: number) {
    return (
      this.lastFeedbackCount !== undefined &&
      ((count - this.lastFeedbackCount) & 0xff) >= 0x80
    );
  }

  /** Track the order over a feedback for the sequences `first`..`last`. */
  private advanceOrder(
    count: number,
    reordered: boolean,
    first: number,
    last: number,
  ): TwccFeedbackOrder {
    // A receiver counts from 0: starting at another count, reports are missing.
    const step =
      this.lastFeedbackCount === undefined
        ? (count & 0xff) + 1
        : (count - this.lastFeedbackCount) & 0xff;
    if (!reordered) {
      if (step > 1) this.feedbackMissing = true;
      this.lastFeedbackCount = count & 0xff;
    }
    const highest = this.highestReportedSeq;
    if (last === Number.NEGATIVE_INFINITY) return kNotForward;
    if (highest !== undefined && last <= highest) return kNotForward;
    this.highestReportedSeq = last;

    const skipped = highest !== undefined && first > highest + 1;
    const previousSeq = this.unconfirmedSeq;
    let previous: TwccFeedbackOrder["previous"] = "unknown";
    if (previousSeq === undefined) {
      previous = "regular";
    } else if (reordered) {
      // The missing report itself, which covers the corrected packet.
      if (first <= previousSeq) previous = "correction";
    } else if (!skipped) {
      previous = "regular";
    } else if (step === 1 && !this.feedbackMissing) {
      previous = this.skipsLosses ? "regular" : "correction";
    }
    if (skipped && step === 1 && !this.feedbackMissing) {
      // After a confirmed feedback, no report of these numbers can be missing.
      if (previousSeq === undefined) this.skipsLosses = true;
    }
    // Without a missing count every report arrived, and skipped numbers are not
    // a lost loss report: some receivers leave out losses between two feedbacks.
    const unconfirmed =
      !reordered &&
      (this.feedbackMissing || (skipped && previous === "correction"));
    this.unconfirmedSeq = unconfirmed ? first : undefined;
    const reportedSeq = previous === "correction" ? this.confirmedSeq : highest;
    this.confirmedSeq = unconfirmed ? reportedSeq : last;
    const gap = unconfirmed || reordered;
    if (!reordered) this.feedbackMissing = false;
    return {
      forward: true,
      gap,
      missing: gap ? this.sentBetween(reportedSeq, first) : [],
      unconfirmed,
      previous,
    };
  }

  /** Packets of the history with a number between `after` and `before`. */
  private sentBetween(after: number | undefined, before: number): SentInfo[] {
    const sent: SentInfo[] = [];
    for (let seq = (after ?? before) + 1; seq < before; seq++) {
      const info = this.history.get(seq);
      if (info) sent.push(info);
    }
    return sent;
  }

  reset(): void {
    this.history.clear();
    this.outOfOrderKeys.clear();
    this.reportedLostKeys.clear();
    this.sentUnwrapper.reset();
    this.refTimeUnwrapper.reset();
    this.lastFeedbackSeq = undefined;
    this.highestReportedSeq = undefined;
    this.lastFeedbackCount = undefined;
    this.feedbackMissing = false;
    this.unconfirmedSeq = undefined;
    this.confirmedSeq = undefined;
    this.skipsLosses = false;
    this.lastOrder = kNotForward;
    this.clockMs = Number.NEGATIVE_INFINITY;
  }

  /**
   * Unwrap to the extended value nearest the previous feedback number.
   * The anchor never moves backward and never falls behind the history
   * window, so a reordered or long-delayed feedback cannot pull later
   * numbers into an older generation.
   */
  private unwrapFeedbackSeq(seq: number): number {
    if (seq > 0xffff) {
      // Already extended (synthetic callers).
      this.lastFeedbackSeq = Math.max(this.lastFeedbackSeq ?? seq, seq);
      return seq;
    }
    const latestSent = this.sentUnwrapper.last;
    let anchor = this.lastFeedbackSeq ?? latestSent;
    if (anchor === undefined) {
      return seq & 0xffff;
    }
    if (latestSent !== undefined) {
      anchor = Math.max(anchor, latestSent - kTwccFeedbackHistoryMaxSeqSpan);
    }
    let delta = (seq & 0xffff) - (anchor & 0xffff);
    if (delta > 0x8000) delta -= 0x10000;
    else if (delta <= -0x8000) delta += 0x10000;
    const extSeq = anchor + delta;
    this.lastFeedbackSeq = Math.max(this.lastFeedbackSeq ?? extSeq, extSeq);
    return extSeq;
  }
}
