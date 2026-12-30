// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { int as Int } from "../../imports/rtpSansIo";

/** A longer time between two packets ends a burst (a video frame). */
const BURST_GAP_MS = 5;
/** Sending without such a time in between is measured in units of this length. */
const UNIT_MS = 100;
/**
 * A longer time between two packets is a pause of the source
 * (`replaceTrack(null)`, a still screen share). Next to a gap it does not count.
 */
const PAUSE_MS = 500;

/** Reports of packets sent longer ago do not matter. */
const SENT_MAX_AGE_MS = 10_000;

/** Packets and the time they took. Never modified, so a copy is a reference. */
type Totals = {
  readonly packets: number;
  /** byte */
  readonly size: number;
  readonly sendMs: number;
  readonly receiveMs: number;
};

const NOTHING: Totals = { packets: 0, size: 0, sendMs: 0, receiveMs: 0 };

const add = (a: Totals, b: Totals): Totals => ({
  packets: a.packets + b.packets,
  size: a.size + b.size,
  sendMs: a.sendMs + b.sendMs,
  receiveMs: a.receiveMs + b.receiveMs,
});

/** State before the first segment. */
const START = {
  firstPacketSentAtMs: 0,
  addedPackets: 0,
  lastPacketSentAtMs: 0,
  complete: NOTHING,
  steady: NOTHING,
  steadyComplete: NOTHING,
};

/**
 * Bytes over the send / receive time they took (refer by mediasoup).
 *
 * Without missing reports, everything between the first and the last packet
 * counts. With them ({@link hasGap}) the packets form segments that were
 * reported without a gap, and the time between two segments does not count,
 * since the bytes sent in it are unknown. Bytes and time are then only read in
 * units that are complete:
 *
 * - A burst (a video frame) is complete when the next one starts. It counts
 *   from the end of the burst before it, so the first burst of a segment, whose
 *   start may be missing, only marks where the time starts. An unfinished burst
 *   counts neither its bytes nor its time.
 * - Sending without bursts is complete every {@link UNIT_MS}, also out of
 *   several segments. When bursts were sent within {@link PAUSE_MS}, it may as
 *   well be a part of a long one: it then takes two units. The end of a burst
 *   discards it, also one that the missing reports hide ({@link packetSent}).
 *
 * A pause of the source also separates two segments.
 */
export class CumulativeResult {
  /** Send time of the first packet, also when it does not count. */
  firstPacketSentAtMs = 0;
  /** Packets added, also those that do not count. */
  addedPackets = 0;
  /** Reports were missing before or within the measurement. */
  hasGap = false;
  /** A segment ended since the measurement started. */
  private segmentClosed = false;

  /** Every packet, while there is no gap. */
  private allPackets = 0;
  private allSize = 0;
  private firstPacketReceivedAtMs = 0;

  /** Highest times of the current segment (send time: also of the last one). */
  private lastPacketSentAtMs = 0;
  private lastPacketReceivedAtMs = 0;

  private segmentEmpty = true;
  /** The end of a burst was seen in the current segment. */
  private burstEnded = false;
  /** The unfinished unit: its packets after the origin, and when it started. */
  private openPackets = 0;
  private openSize = 0;
  private unitSentAtMs = 0;
  private originSentAtMs = 0;
  private originReceivedAtMs = 0;

  /** Complete units after the end of a burst. */
  private complete = NOTHING;
  /** Sending since the last end of a burst, out of the segments before. */
  private steady = NOTHING;
  /** The complete units of {@link steady} and the current segment. */
  private steadyComplete = NOTHING;

  /** When the bursts started that are not measured yet, or were lately. */
  private burstStartsAtMs: number[] = [];
  private lastSendAtMs?: number;

  /** State before the current segment, for {@link dropSegment}. */
  private before = START;

  /**
   * Note a packet when it is sent, before its report: only this tells where
   * bursts start when packets or reports are missing. Kept over {@link reset}.
   */
  packetSent(sentAtMs: number) {
    const lastSendAtMs = this.lastSendAtMs ?? sentAtMs;
    if (sentAtMs - lastSendAtMs > BURST_GAP_MS) {
      this.burstStartsAtMs.push(sentAtMs);
      this.forgetBurstStarts(sentAtMs - SENT_MAX_AGE_MS);
    }
    this.lastSendAtMs = Math.max(lastSendAtMs, sentAtMs);
  }

  private forgetBurstStarts(untilMs: number) {
    while (
      this.burstStartsAtMs.length > 0 &&
      this.burstStartsAtMs[0]! < untilMs
    ) {
      this.burstStartsAtMs.shift();
    }
  }

  /** A burst started after `fromMs`, up to `untilMs`. */
  private burstStartedWithin(fromMs: number, untilMs: number) {
    return this.burstStartsAtMs.some((ms) => ms > fromMs && ms <= untilMs);
  }

  /**
   *
   * @param size byte
   * @param sentAtMs
   * @param receivedAtMs
   */
  addPacket(size: number, sentAtMs: number, receivedAtMs: number) {
    if (this.addedPackets === 0) {
      this.firstPacketSentAtMs = sentAtMs;
      this.firstPacketReceivedAtMs = receivedAtMs;
    } else {
      this.completeUnits(sentAtMs);
    }
    this.addedPackets++;
    this.allPackets++;
    this.allSize += size;

    if (this.segmentEmpty) {
      this.segmentEmpty = false;
      this.unitSentAtMs = sentAtMs;
      this.lastPacketSentAtMs = sentAtMs;
      this.lastPacketReceivedAtMs =
        this.hasGap || this.addedPackets === 1
          ? receivedAtMs
          : Math.max(this.lastPacketReceivedAtMs, receivedAtMs);
      this.moveOrigin();
      return;
    }
    this.openPackets++;
    this.openSize += size;
    this.firstPacketSentAtMs = Math.min(this.firstPacketSentAtMs, sentAtMs);
    this.firstPacketReceivedAtMs = Math.min(
      this.firstPacketReceivedAtMs,
      receivedAtMs,
    );
    this.lastPacketSentAtMs = Math.max(this.lastPacketSentAtMs, sentAtMs);
    this.lastPacketReceivedAtMs = Math.max(
      this.lastPacketReceivedAtMs,
      receivedAtMs,
    );
    if (!this.burstEnded) this.completeSteady();
  }

  private completeSteady() {
    const steady = add(this.steady, this.openTotals());
    if (steady.sendMs < this.steadyComplete.sendMs + UNIT_MS) return;
    if (
      steady.sendMs < 2 * UNIT_MS &&
      this.burstStartedWithin(
        this.lastPacketSentAtMs - PAUSE_MS,
        this.lastPacketSentAtMs,
      )
    )
      return;
    this.steadyComplete = steady;
  }

  /** Complete what the packets before one sent at `sentAtMs` complete. */
  private completeUnits(sentAtMs: number) {
    // Not the time between two reported packets: one in between may be lost.
    const burstStarted = this.burstStartedWithin(
      this.lastPacketSentAtMs,
      sentAtMs,
    );
    if (this.segmentEmpty) {
      if (burstStarted) this.discardSteady();
      return;
    }
    if (burstStarted) {
      if (this.burstEnded) this.completeOpen();
      this.discardSteady();
      this.burstEnded = true;
      this.moveOrigin();
      this.unitSentAtMs = sentAtMs;
      if (sentAtMs - this.lastPacketSentAtMs > PAUSE_MS) {
        this.startEmptySegment();
      }
    } else if (this.burstEnded && sentAtMs - this.unitSentAtMs >= UNIT_MS) {
      this.completeOpen();
      this.moveOrigin();
      this.unitSentAtMs = sentAtMs;
    }
  }

  private openTotals(): Totals {
    return {
      packets: this.openPackets,
      size: this.openSize,
      sendMs: this.lastPacketSentAtMs - this.originSentAtMs,
      receiveMs: this.lastPacketReceivedAtMs - this.originReceivedAtMs,
    };
  }

  private completeOpen() {
    this.complete = add(this.complete, this.openTotals());
  }

  private discardSteady() {
    this.steady = NOTHING;
    this.steadyComplete = NOTHING;
  }

  /** The next unit counts from the last packet. */
  private moveOrigin() {
    this.originSentAtMs = this.lastPacketSentAtMs;
    this.originReceivedAtMs = this.lastPacketReceivedAtMs;
    this.openPackets = 0;
    this.openSize = 0;
  }

  /**
   * End the current segment without its unfinished burst; the next packet
   * starts another one, after the gap.
   */
  closeSegment() {
    this.hasGap = true;
    this.segmentClosed = true;
    if (!this.segmentEmpty && !this.burstEnded) {
      this.steady = add(this.steady, this.openTotals());
    }
    this.startEmptySegment();
    this.forgetBurstStarts(this.lastPacketSentAtMs - PAUSE_MS);
    this.before = {
      firstPacketSentAtMs: this.firstPacketSentAtMs,
      addedPackets: this.addedPackets,
      lastPacketSentAtMs: this.lastPacketSentAtMs,
      complete: this.complete,
      steady: this.steady,
      steadyComplete: this.steadyComplete,
    };
  }

  /** Forget the packets since the last {@link closeSegment}. */
  dropSegment() {
    this.firstPacketSentAtMs = this.before.firstPacketSentAtMs;
    this.addedPackets = this.before.addedPackets;
    this.lastPacketSentAtMs = this.before.lastPacketSentAtMs;
    this.complete = this.before.complete;
    this.steady = this.before.steady;
    this.steadyComplete = this.before.steadyComplete;
    this.startEmptySegment();
  }

  private startEmptySegment() {
    this.segmentEmpty = true;
    this.burstEnded = false;
    this.openPackets = 0;
    this.openSize = 0;
  }

  /**
   * Start the next measurement after this one gave a rate. After a gap it goes
   * on from the last complete unit, until one passes without missing reports.
   */
  next() {
    if (!this.hasGap || !this.segmentClosed) {
      this.reset();
      return;
    }
    this.segmentClosed = false;
    this.complete = NOTHING;
    this.discardSteady();
    this.addedPackets = 0;
    this.firstPacketSentAtMs = 0;
    if (this.segmentEmpty) return;
    if (!this.burstEnded) this.moveOrigin();
    this.addedPackets = this.openPackets + 1;
    this.firstPacketSentAtMs = this.originSentAtMs;
  }

  reset() {
    this.forgetBurstStarts(this.lastPacketSentAtMs - PAUSE_MS);
    this.hasGap = false;
    this.segmentClosed = false;
    this.firstPacketSentAtMs = 0;
    this.addedPackets = 0;
    this.lastPacketSentAtMs = 0;
    this.allPackets = 0;
    this.allSize = 0;
    this.complete = NOTHING;
    this.discardSteady();
    this.startEmptySegment();
    this.before = START;
  }

  /** What counts: with a gap, only complete units. */
  private get counted(): Totals {
    if (this.hasGap) return add(this.complete, this.steadyComplete);
    return {
      packets: this.allPackets,
      size: this.allSize,
      sendMs: this.lastPacketSentAtMs - this.firstPacketSentAtMs,
      receiveMs: this.lastPacketReceivedAtMs - this.firstPacketReceivedAtMs,
    };
  }

  get numPackets() {
    return this.counted.packets;
  }

  /** Send time the counted packets took. */
  get sendIntervalMs() {
    return this.counted.sendMs;
  }

  /** bps; `NaN` when the packets took no time. */
  get receiveBitrate() {
    const { size, receiveMs } = this.counted;
    return Int((size / receiveMs) * 8 * 1000);
  }

  /** bps; `NaN` when the packets took no time. */
  get sendBitrate() {
    const { size, sendMs } = this.counted;
    return Int((size / sendMs) * 8 * 1000);
  }
}
