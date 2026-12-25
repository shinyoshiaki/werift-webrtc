// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * RFC 3711 requires at least 64. Match libwebrtc (1024) so a NACK
 * retransmission of a lost packet still fits after the stream moved on.
 */
export const SRTP_REPLAY_WINDOW_SIZE = 1024;

/**
 * RFC 3711 §3.3.2 receiver replay list: a sliding window over the packet
 * index (SRTP: ROC * 2^16 + SEQ, SRTCP: the 31-bit SRTCP index).
 *
 * `check()` runs before the packet is accepted and `accept()` only after it
 * authenticated, so a forged packet cannot advance or poison the window.
 */
export class SrtpReplayWindow {
  readonly size: number;
  private highest = -1;
  /**
   * Ring of received flags, one bit per index modulo `capacity` (at least
   * `size`, so the indexes of the window never share a bit). Bits of indexes
   * that were skipped are cleared as `highest` moves past them.
   */
  private readonly received: number[] = [];
  private readonly capacity: number;

  constructor(size = SRTP_REPLAY_WINDOW_SIZE) {
    this.size = size;
    const words = Math.ceil(size / 32);
    this.capacity = words * 32;
    for (let i = 0; i < words; i++) this.received.push(0);
  }

  /** True when `index` is neither a replay nor older than the window. */
  check(index: number): boolean {
    if (this.highest < 0 || index > this.highest) return true;
    if (this.highest - index >= this.size) return false;
    const bit = index % this.capacity;
    return ((this.received[bit >>> 5] >>> (bit & 31)) & 1) === 0;
  }

  /** Record an authenticated `index`. */
  accept(index: number): void {
    if (this.highest < 0) {
      this.highest = index;
    } else if (index > this.highest) {
      if (index - this.highest >= this.capacity) {
        for (let i = 0; i < this.received.length; i++) this.received[i] = 0;
      } else {
        for (let skipped = this.highest + 1; skipped < index; skipped++) {
          const bit = skipped % this.capacity;
          this.received[bit >>> 5] &= ~(1 << (bit & 31));
        }
      }
      this.highest = index;
    } else if (this.highest - index >= this.size) {
      return;
    }
    const bit = index % this.capacity;
    this.received[bit >>> 5] |= 1 << (bit & 31);
  }
}
