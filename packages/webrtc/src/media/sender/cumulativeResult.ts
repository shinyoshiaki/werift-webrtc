// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { int as Int } from "../../imports/rtpSansIo";

/** A longer time between two sent packets ends a burst (a video frame). */
const BURST_GAP_MS = 5;
/** Sending without such a time in between is measured in units of this length. */
const UNIT_MS = 100;
/**
 * A longer time between two bursts is a pause of the source
 * (`replaceTrack(null)`, a still screen share). With missing reports it does not
 * count, nor does a longer time without any report.
 */
const PAUSE_MS = 500;
/** With less than this share of the bytes reported, there is no rate. */
const MIN_REPORTED_SHARE = 0.2;
/** Reports of packets sent longer ago do not matter. */
const SENT_MAX_AGE_MS = 10_000;

/** Packets and the time they took. Never modified, so a copy is a reference. */
type Totals = {
  /** Received packets. */
  readonly packets: number;
  /** Bytes by what the reports say, or that their report is missing. */
  readonly size: number;
  readonly lostSize: number;
  readonly missingSize: number;
  readonly sendMs: number;
  readonly receiveMs: number;
};

const NOTHING: Totals = {
  packets: 0,
  size: 0,
  lostSize: 0,
  missingSize: 0,
  sendMs: 0,
  receiveMs: 0,
};

/** State of a new measurement. */
const START = {
  /** Send time of the first packet, also when it does not count. */
  firstPacketSentAtMs: 0,
  /** Packets added, also those that do not count. */
  addedPackets: 0,
  /** Measure complete units only: reports were missing before. */
  hasGap: false,
  /** Reports are missing since the measurement started. */
  reportsMissing: false,

  /** Every received packet, for a measurement without a gap. */
  allPackets: 0,
  allSize: 0,
  allSentAtMs: 0,
  firstReceivedAtMs: 0,

  /** No packet since the last pause. */
  empty: true,
  /** Highest times since then: of any packet, of the received ones. */
  lastSentAtMs: 0,
  lastReceivedAtMs: 0,
  /** The last packet was reported, so the time it was received is known. */
  lastReported: false,
  burstReceived: false,
  /** The end of a burst was seen since then. */
  burstEnded: false,

  /** The unfinished unit: what it has after the origin, and when it started. */
  openPackets: 0,
  openSize: 0,
  openLostSize: 0,
  openMissingSize: 0,
  unitSentAtMs: 0,
  originSentAtMs: 0,
  originReceivedAtMs: 0,

  /** Complete units after the end of a burst. */
  complete: NOTHING,
  /** Complete units of sending without bursts. */
  steady: NOTHING,
};

/**
 * Bytes over the send / receive time they took (refer by mediasoup).
 *
 * Without missing reports, everything between the first and the last packet
 * counts. With them ({@link hasGap}) a part of a video frame would pass for the
 * rate of the stream, so bytes and time are only read in complete units:
 *
 * - A burst (a video frame) counts from the end of the burst before it to its
 *   own end. Both ends have to be reported and not late; otherwise it is one
 *   unit with the next burst. Where bursts end is known from the send times.
 * - Sending without bursts is complete every {@link UNIT_MS}. When a burst
 *   started within {@link PAUSE_MS}, it may as well be a part of a long one: it
 *   then takes two units, and the end of the burst discards it.
 *
 * Packets whose report is missing count with their size, at the share of the
 * reported bytes that was received.
 */
export class CumulativeResult {
  private state = { ...START };
  /** State before an unconfirmed feedback. */
  private marked = this.state;

  /** When the bursts started that are not measured yet, or were lately. */
  private burstStartsAtMs: number[] = [];
  private lastSendAtMs?: number;

  get firstPacketSentAtMs() {
    return this.state.firstPacketSentAtMs;
  }

  get addedPackets() {
    return this.state.addedPackets;
  }

  /** Reports were missing before or within the measurement. */
  get hasGap() {
    return this.state.hasGap;
  }

  /**
   * Note a packet when it is sent, before its report: this tells where bursts
   * start. Kept over {@link reset}.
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
   * Add a received packet.
   * @param size byte
   * @param sentAtMs
   * @param receivedAtMs
   */
  addPacket(size: number, sentAtMs: number, receivedAtMs: number) {
    this.completeUnits(sentAtMs, receivedAtMs);
    const s = this.state;
    if (s.addedPackets === 0) {
      s.firstPacketSentAtMs = sentAtMs;
      s.firstReceivedAtMs = receivedAtMs;
      s.allSentAtMs = sentAtMs;
      s.lastReceivedAtMs = receivedAtMs;
    }
    s.addedPackets++;
    s.allPackets++;
    s.allSize += size;
    s.allSentAtMs = Math.max(s.allSentAtMs, sentAtMs);
    s.firstPacketSentAtMs = Math.min(s.firstPacketSentAtMs, sentAtMs);
    s.firstReceivedAtMs = Math.min(s.firstReceivedAtMs, receivedAtMs);
    s.lastReceivedAtMs = Math.max(s.lastReceivedAtMs, receivedAtMs);

    s.burstReceived = true;
    if (s.empty) {
      s.empty = false;
      s.lastSentAtMs = sentAtMs;
      s.lastReported = true;
      s.unitSentAtMs = sentAtMs;
      this.moveOrigin();
      return;
    }
    s.openPackets++;
    s.openSize += size;
    this.noteLast(sentAtMs, true);
  }

  /** Add a packet that was reported as not received. */
  addLost(size: number, sentAtMs: number) {
    this.completeUnits(sentAtMs);
    if (this.state.empty) return;
    this.state.openLostSize += size;
    this.noteLast(sentAtMs, true);
  }

  /** Add the packets whose reports are missing before the next ones. */
  addMissing(packets: readonly { size: number; sendingAtMs: number }[]) {
    if (packets.length === 0) return;
    const s = this.state;
    s.hasGap = true;
    s.reportsMissing = true;
    const last = packets[packets.length - 1]!;
    if (last.sendingAtMs - s.lastSentAtMs > PAUSE_MS) {
      this.startEmpty();
      return;
    }
    for (const { size, sendingAtMs } of packets) {
      this.completeUnits(sendingAtMs);
      if (s.empty) continue;
      s.openMissingSize += size;
      this.noteLast(sendingAtMs, false);
    }
  }

  private noteLast(sentAtMs: number, reported: boolean) {
    this.state.lastSentAtMs = Math.max(this.state.lastSentAtMs, sentAtMs);
    this.state.lastReported = reported;
  }

  /** Complete what the packets before one sent at `sentAtMs` complete. */
  private completeUnits(sentAtMs: number, receivedAtMs?: number) {
    const s = this.state;
    if (s.empty) return;
    // A packet that a later one overtook is no end: its delay is not the path's.
    const overtaken =
      receivedAtMs !== undefined && receivedAtMs < s.lastReceivedAtMs;
    const endKnown = s.lastReported && s.burstReceived && !overtaken;
    if (this.burstStartedWithin(s.lastSentAtMs, sentAtMs)) {
      s.steady = NOTHING;
      s.burstReceived = false;
      if (endKnown) {
        if (s.burstEnded) this.completeOpen();
        s.burstEnded = true;
        this.moveOrigin();
      }
      // Also without a known end: only sending without bursts is cut by time.
      s.unitSentAtMs = sentAtMs;
      if (!s.burstEnded || sentAtMs - s.lastSentAtMs > PAUSE_MS) {
        this.startEmpty();
      }
    } else if (!endKnown) {
      return;
    } else if (!s.burstEnded) {
      this.completeSteady();
    } else if (sentAtMs - s.unitSentAtMs >= UNIT_MS) {
      this.completeOpen();
      this.moveOrigin();
      s.unitSentAtMs = sentAtMs;
    }
  }

  private completeSteady() {
    const s = this.state;
    const open = this.openTotals();
    if (open.sendMs < s.steady.sendMs + UNIT_MS) return;
    if (
      open.sendMs < 2 * UNIT_MS &&
      this.burstStartedWithin(s.lastSentAtMs - PAUSE_MS, s.lastSentAtMs)
    )
      return;
    s.steady = open;
  }

  private openTotals(): Totals {
    const s = this.state;
    return {
      packets: s.openPackets,
      size: s.openSize,
      lostSize: s.openLostSize,
      missingSize: s.openMissingSize,
      sendMs: s.lastSentAtMs - s.originSentAtMs,
      receiveMs: s.lastReceivedAtMs - s.originReceivedAtMs,
    };
  }

  private completeOpen() {
    this.state.complete = add(this.state.complete, this.openTotals());
  }

  /** The next unit counts from the last packet. */
  private moveOrigin() {
    const s = this.state;
    s.originSentAtMs = s.lastSentAtMs;
    s.originReceivedAtMs = s.lastReceivedAtMs;
    this.clearOpen();
  }

  private clearOpen() {
    const s = this.state;
    s.openPackets = 0;
    s.openSize = 0;
    s.openLostSize = 0;
    s.openMissingSize = 0;
  }

  /** The next received packet starts anew, after the complete units. */
  private startEmpty() {
    const s = this.state;
    s.empty = true;
    s.burstReceived = false;
    s.burstEnded = false;
    s.steady = NOTHING;
    this.clearOpen();
  }

  /** Remember the state for {@link restore}. */
  mark() {
    this.marked = { ...this.state };
    this.forgetBurstStarts(this.state.lastSentAtMs - PAUSE_MS);
  }

  /** Forget everything since {@link mark}. */
  restore() {
    this.state = { ...this.marked };
  }

  /**
   * Start the next measurement after this one gave a rate. After missing
   * reports it goes on from the last complete unit: starting anew within a
   * video frame could take that for the rate of the stream.
   */
  next() {
    const s = this.state;
    if (!s.hasGap) {
      this.reset();
      return;
    }
    this.forgetBurstStarts(s.lastSentAtMs - PAUSE_MS);
    s.reportsMissing = false;
    s.complete = NOTHING;
    s.steady = NOTHING;
    if (!s.burstEnded) this.moveOrigin();
    s.addedPackets = s.empty ? 0 : s.openPackets + 1;
    s.firstPacketSentAtMs = s.originSentAtMs;
  }

  /**
   * Start over after a measurement that gave no rate in time. When that was not
   * for missing reports, there are no complete units (a frame every second):
   * count every packet again.
   */
  timeout() {
    const { reportsMissing } = this.state;
    this.reset();
    this.state.hasGap = reportsMissing;
  }

  reset() {
    this.forgetBurstStarts(this.state.lastSentAtMs - PAUSE_MS);
    this.state = { ...START };
    this.marked = this.state;
  }

  /** What counts: with a gap, only complete units. */
  private get counted(): Totals {
    const s = this.state;
    if (s.hasGap) return add(s.complete, s.steady);
    return {
      packets: s.allPackets,
      size: s.allSize,
      lostSize: 0,
      missingSize: 0,
      sendMs: s.allSentAtMs - s.firstPacketSentAtMs,
      receiveMs: s.lastReceivedAtMs - s.firstReceivedAtMs,
    };
  }

  /** Received packets that count. */
  get numPackets() {
    return this.counted.packets;
  }

  /** Send time the counted packets took. */
  get sendIntervalMs() {
    return this.counted.sendMs;
  }

  /** bps; `NaN` when the packets took no time or too few were reported. */
  get receiveBitrate() {
    const { counted } = this;
    return Int((receivedSize(counted) / counted.receiveMs) * 8 * 1000);
  }

  /** bps; `NaN` when the packets took no time or too few were reported. */
  get sendBitrate() {
    const { counted } = this;
    return Int((receivedSize(counted) / counted.sendMs) * 8 * 1000);
  }
}

function add(a: Totals, b: Totals): Totals {
  return {
    packets: a.packets + b.packets,
    size: a.size + b.size,
    lostSize: a.lostSize + b.lostSize,
    missingSize: a.missingSize + b.missingSize,
    sendMs: a.sendMs + b.sendMs,
    receiveMs: a.receiveMs + b.receiveMs,
  };
}

/** Received bytes, with the share that is expected of the missing reports. */
function receivedSize({ size, lostSize, missingSize }: Totals) {
  const reported = size + lostSize;
  if (missingSize === 0) return size;
  if (reported < MIN_REPORTED_SHARE * (reported + missingSize)) {
    return Number.NaN;
  }
  return size + (missingSize * size) / reported;
}
