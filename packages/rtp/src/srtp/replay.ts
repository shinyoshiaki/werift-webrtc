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
   * Ring of 32-bit blocks: index n is bit n % 32 of block floor(n / 32) modulo
   * the length. One block more than the window needs, so that the window never
   * reaches the block it is about to reuse (RFC 6479).
   */
  private readonly blocks: Uint32Array;

  constructor(size = SRTP_REPLAY_WINDOW_SIZE) {
    this.size = size;
    this.blocks = new Uint32Array(Math.ceil(size / 32) + 1);
  }

  /** True when `index` is neither a replay nor older than the window. */
  check(index: number): boolean {
    if (index > this.highest) return true;
    if (this.highest - index >= this.size) return false;
    const block = this.blocks[Math.floor(index / 32) % this.blocks.length];
    return ((block >>> (index % 32)) & 1) === 0;
  }

  /** Record an authenticated `index`. */
  accept(index: number): void {
    const block = Math.floor(index / 32);
    const count = this.blocks.length;
    if (index > this.highest) {
      // The blocks between the old and the new highest index start empty.
      const previous = Math.floor(this.highest / 32);
      const cleared = Math.min(block - previous, count);
      for (let i = 0; i < cleared; i++) this.blocks[(block - i) % count] = 0;
      this.highest = index;
    } else if (this.highest - index >= this.size) {
      return;
    }
    this.blocks[block % count] |= 1 << (index % 32);
  }
}
