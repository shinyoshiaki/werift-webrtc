// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { int as Int } from "../../imports/rtpSansIo";

/**
 * Packets sent within this time of a burst's first one belong to it (a video
 * frame), like the 5ms groups of GCC's `InterArrivalDelta`.
 */
const BURST_MS = 5;
/**
 * A longer time between two packets is a pause of the source
 * (`replaceTrack(null)`, a still screen share). Next to a gap it does not count.
 */
const PAUSE_MS = 500;

/**
 * Bytes over the send / receive time they took (refer by mediasoup).
 *
 * The packets form segments that were reported without a gap. The time between
 * two segments does not count, since the bytes sent in it are unknown. Next to
 * a gap, only whole bursts with a known distance to the burst before count: the
 * last burst of a segment may be cut off, and the first one only marks where
 * the time starts. A pause of the source then separates two segments, too.
 */
export class CumulativeResult {
  numPackets = 0;
  /**byte */
  totalSize = 0;
  /** Send time of the first packet, also when it does not count. */
  firstPacketSentAtMs = 0;
  /** Packets added, also those that do not count. */
  addedPackets = 0;
  lastPacketSentAtMs = 0;
  firstPacketReceivedAtMs = 0;
  lastPacketReceivedAtMs = 0;

  /** Reports were missing before or within the measurement. */
  hasGap = false;

  /** Totals of the closed segments. */
  private closedPackets = 0;
  private closedSize = 0;
  private closedSendMs = 0;
  private closedReceiveMs = 0;
  /** {@link firstPacketSentAtMs} and {@link addedPackets} before the segment. */
  private earlierSentAtMs = 0;
  private earlierPackets = 0;

  private segmentEmpty = true;
  /** The current segment, measured without a gap so far, contains a pause. */
  private segmentPaused = false;
  /** Where the counted send / receive time of the current segment starts. */
  private countedSentAtMs = 0;
  private countedReceivedAtMs = 0;
  /** Send time of the first packet of the current burst. */
  private burstSentAtMs = 0;
  /** The current burst is the first of its segment. */
  private inFirstBurst = true;
  /** State before the current burst. */
  private previousPackets = 0;
  private previousSize = 0;
  private previousSentAtMs = 0;
  private previousReceivedAtMs = 0;
  /** State at the end of the segment's first burst. */
  private firstBurstPackets = 0;
  private firstBurstSize = 0;
  private firstBurstSentAtMs = 0;
  private firstBurstReceivedAtMs = 0;

  /**
   *
   * @param size byte
   * @param sentAtMs
   * @param receivedAtMs
   */
  addPacket(size: number, sentAtMs: number, receivedAtMs: number) {
    if (!this.segmentEmpty && sentAtMs - this.lastPacketSentAtMs > PAUSE_MS) {
      if (this.hasGap) this.closeSegment();
      else this.segmentPaused = true;
    }
    if (this.segmentEmpty) {
      this.segmentEmpty = false;
      this.inFirstBurst = true;
      this.burstSentAtMs = sentAtMs;
      this.earlierSentAtMs = this.firstPacketSentAtMs;
      this.earlierPackets = this.addedPackets;
      if (this.addedPackets === 0) this.firstPacketSentAtMs = sentAtMs;
      this.firstPacketReceivedAtMs = receivedAtMs;
      this.lastPacketSentAtMs = sentAtMs;
      this.lastPacketReceivedAtMs = receivedAtMs;
      this.countedSentAtMs = sentAtMs;
      this.countedReceivedAtMs = receivedAtMs;
    } else {
      if (sentAtMs - this.burstSentAtMs > BURST_MS) {
        this.burstSentAtMs = sentAtMs;
        this.previousPackets = this.numPackets;
        this.previousSize = this.totalSize;
        this.previousSentAtMs = this.lastPacketSentAtMs;
        this.previousReceivedAtMs = this.lastPacketReceivedAtMs;
        if (this.inFirstBurst) {
          this.inFirstBurst = false;
          this.firstBurstPackets = this.numPackets;
          this.firstBurstSize = this.totalSize;
          this.firstBurstSentAtMs = this.lastPacketSentAtMs;
          this.firstBurstReceivedAtMs = this.lastPacketReceivedAtMs;
        }
      }
      if (sentAtMs < this.firstPacketSentAtMs)
        this.firstPacketSentAtMs = sentAtMs;
      if (receivedAtMs < this.firstPacketReceivedAtMs)
        this.firstPacketReceivedAtMs = receivedAtMs;
      if (sentAtMs > this.lastPacketSentAtMs)
        this.lastPacketSentAtMs = sentAtMs;
      if (receivedAtMs > this.lastPacketReceivedAtMs)
        this.lastPacketReceivedAtMs = receivedAtMs;
    }

    this.addedPackets++;
    if (!this.hasGap) {
      this.countedSentAtMs = this.firstPacketSentAtMs;
      this.countedReceivedAtMs = this.firstPacketReceivedAtMs;
    } else if (this.inFirstBurst) {
      // Count from the end of the first burst after a gap.
      this.countedSentAtMs = this.lastPacketSentAtMs;
      this.countedReceivedAtMs = this.lastPacketReceivedAtMs;
      return;
    }
    this.numPackets++;
    this.totalSize += size;
  }

  /**
   * End the current segment without its last burst; the next packet starts
   * another one, after the gap.
   */
  closeSegment() {
    const measuredFromStart = !this.hasGap;
    this.hasGap = true;
    if (this.segmentPaused) this.dropSegment();
    if (this.segmentEmpty) return;
    if (this.inFirstBurst) {
      this.numPackets = this.closedPackets;
      this.totalSize = this.closedSize;
      this.startEmptySegment();
      return;
    }
    this.numPackets = this.previousPackets;
    this.totalSize = this.previousSize;
    this.lastPacketSentAtMs = this.previousSentAtMs;
    this.lastPacketReceivedAtMs = this.previousReceivedAtMs;
    if (measuredFromStart) {
      this.numPackets -= this.firstBurstPackets;
      this.totalSize -= this.firstBurstSize;
      this.countedSentAtMs = this.firstBurstSentAtMs;
      this.countedReceivedAtMs = this.firstBurstReceivedAtMs;
    }
    this.closedSendMs = this.sendIntervalMs;
    this.closedReceiveMs = this.receiveIntervalMs;
    this.closedPackets = this.numPackets;
    this.closedSize = this.totalSize;
    this.startEmptySegment();
  }

  /** Forget the packets of the current segment. */
  dropSegment() {
    if (this.segmentEmpty) return;
    this.numPackets = this.closedPackets;
    this.totalSize = this.closedSize;
    this.firstPacketSentAtMs = this.earlierSentAtMs;
    this.addedPackets = this.earlierPackets;
    this.startEmptySegment();
  }

  private startEmptySegment() {
    this.segmentEmpty = true;
    this.segmentPaused = false;
    this.lastPacketSentAtMs = 0;
    this.firstPacketReceivedAtMs = 0;
    this.lastPacketReceivedAtMs = 0;
    this.countedSentAtMs = 0;
    this.countedReceivedAtMs = 0;
  }

  reset() {
    this.hasGap = false;
    this.closedPackets = 0;
    this.closedSize = 0;
    this.closedSendMs = 0;
    this.closedReceiveMs = 0;
    this.numPackets = 0;
    this.totalSize = 0;
    this.firstPacketSentAtMs = 0;
    this.addedPackets = 0;
    this.startEmptySegment();
  }

  /** Send time the counted packets took, over all segments. */
  get sendIntervalMs() {
    return this.closedSendMs + this.lastPacketSentAtMs - this.countedSentAtMs;
  }

  private get receiveIntervalMs() {
    return (
      this.closedReceiveMs +
      this.lastPacketReceivedAtMs -
      this.countedReceivedAtMs
    );
  }

  /** bps; `NaN` when the packets took no time. */
  get receiveBitrate() {
    return Int((this.totalSize / this.receiveIntervalMs) * 8 * 1000);
  }

  /** bps; `NaN` when the packets took no time. */
  get sendBitrate() {
    return Int((this.totalSize / this.sendIntervalMs) * 8 * 1000);
  }
}
