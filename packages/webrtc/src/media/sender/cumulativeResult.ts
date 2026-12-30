// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { int as Int } from "../../imports/rtpSansIo";

/**
 * Bytes over the send / receive time they took (refer by mediasoup).
 *
 * The packets form segments that were reported without a gap. The time between
 * two segments does not count, since the bytes sent in it are unknown. The
 * first packet of every further segment only marks where its time starts.
 */
export class CumulativeResult {
  numPackets = 0;
  /**byte */
  totalSize = 0;
  /** Send time of the first packet over all segments. */
  firstPacketSentAtMs = 0;
  lastPacketSentAtMs = 0;
  firstPacketReceivedAtMs = 0;
  lastPacketReceivedAtMs = 0;
  /** Send time of the first packet of the current segment. */
  private segmentSentAtMs = 0;
  private segmentEmpty = true;
  /** Totals of the closed segments. */
  private closedPackets = 0;
  private closedSize = 0;
  private closedSendMs = 0;
  private closedReceiveMs = 0;
  private closedFirstSentAtMs = 0;

  /**
   *
   * @param size byte
   * @param sentAtMs
   * @param receivedAtMs
   */
  addPacket(size: number, sentAtMs: number, receivedAtMs: number) {
    if (this.segmentEmpty) {
      this.segmentEmpty = false;
      this.segmentSentAtMs = sentAtMs;
      if (this.closedPackets === 0) this.firstPacketSentAtMs = sentAtMs;
      this.firstPacketReceivedAtMs = receivedAtMs;
      this.lastPacketSentAtMs = sentAtMs;
      this.lastPacketReceivedAtMs = receivedAtMs;
      if (this.closedPackets > 0) return;
    } else {
      if (sentAtMs < this.segmentSentAtMs) this.segmentSentAtMs = sentAtMs;
      if (sentAtMs < this.firstPacketSentAtMs)
        this.firstPacketSentAtMs = sentAtMs;
      if (receivedAtMs < this.firstPacketReceivedAtMs)
        this.firstPacketReceivedAtMs = receivedAtMs;
      if (sentAtMs > this.lastPacketSentAtMs)
        this.lastPacketSentAtMs = sentAtMs;
      if (receivedAtMs > this.lastPacketReceivedAtMs)
        this.lastPacketReceivedAtMs = receivedAtMs;
    }

    this.numPackets++;
    this.totalSize += size;
  }

  /** End the current segment; the next packet starts another one. */
  closeSegment() {
    if (this.segmentEmpty) return;
    this.closedPackets = this.numPackets;
    this.closedSize = this.totalSize;
    this.closedSendMs += this.lastPacketSentAtMs - this.segmentSentAtMs;
    this.closedReceiveMs +=
      this.lastPacketReceivedAtMs - this.firstPacketReceivedAtMs;
    this.closedFirstSentAtMs = this.firstPacketSentAtMs;
    this.startEmptySegment();
  }

  /** Forget the packets of the current segment. */
  dropSegment() {
    this.numPackets = this.closedPackets;
    this.totalSize = this.closedSize;
    this.firstPacketSentAtMs = this.closedFirstSentAtMs;
    this.startEmptySegment();
  }

  private startEmptySegment() {
    this.segmentEmpty = true;
    this.segmentSentAtMs = 0;
    this.lastPacketSentAtMs = 0;
    this.firstPacketReceivedAtMs = 0;
    this.lastPacketReceivedAtMs = 0;
  }

  reset() {
    this.numPackets = 0;
    this.totalSize = 0;
    this.firstPacketSentAtMs = 0;
    this.closedPackets = 0;
    this.closedSize = 0;
    this.closedSendMs = 0;
    this.closedReceiveMs = 0;
    this.closedFirstSentAtMs = 0;
    this.startEmptySegment();
  }

  get receiveBitrate() {
    const recvIntervalMs =
      this.closedReceiveMs +
      this.lastPacketReceivedAtMs -
      this.firstPacketReceivedAtMs;
    const bitrate = (this.totalSize / recvIntervalMs) * 8 * 1000;
    return Int(bitrate);
  }

  get sendBitrate() {
    const sendIntervalMs =
      this.closedSendMs + this.lastPacketSentAtMs - this.segmentSentAtMs;
    const bitrate = (this.totalSize / sendIntervalMs) * 8 * 1000;
    return Int(bitrate);
  }
}
