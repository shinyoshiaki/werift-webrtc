// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/** The queue may hold this much at the pacing rate before the target falls. */
const TOLERATED_DRAIN_MS = 300;
/** Below this the target returns to the estimate. */
const RECOVERED_DRAIN_MS = 100;
/** The target leaves room to send what exceeds the tolerated part in this time. */
const RECOVERY_MS = 1000;
/** Lowest share of the estimate the queue alone lowers the target to. */
const MIN_SHARE = 0.5;
/** While the queue is long, the target falls in steps of at least this share. */
const FALL_STEP = 0.1;
/** A single write that takes longer than this means that the path is stuck. */
const STALLED_WRITE_MS = 300;
/** Share of the estimate while the path is stuck: little may pile up. */
const STALLED_SHARE = 0.1;

/**
 * Bitrate an encoder should produce: the bandwidth estimate, lowered while the
 * send queue is long. The queue is known at once, a feedback from the network
 * about one round trip later, so the encoder hears of an overload before the
 * sender has to exceed the estimate to empty its queue.
 *
 * It falls when the queue needs more than 300 ms to drain at the pacing rate
 * (by at least 10 % at a time, to at least half of the estimate), and returns
 * to the estimate below 100 ms. In between it keeps its share of the estimate.
 *
 * It falls to 10 % while packets wait behind a write that takes longer than
 * 300 ms (a TCP connection to a TURN server that stopped moving): the pacing
 * rate then says nothing about how fast the queue drains, and all that is
 * produced meanwhile delays what follows.
 * @see tests/pbt/sendQueue/sendQueueProperty.test.ts
 */
export class SendQueueTarget {
  /** Share of the estimate the target is; 1 = not lowered. */
  private share = 1;
  private target = 0;

  /** The current target (bps); 0 while there is no estimate. */
  get bitrateBps(): number {
    return this.target;
  }

  /**
   * @param estimateBps Bandwidth estimate, 0 = none.
   * @param queuedBytes Media and retransmissions waiting to be sent.
   * @param pacingBps Rate the queue normally drains at, 0 = not paced.
   * @param writingMs How long the current write has not finished, 0 = none.
   * @returns Whether the target changed.
   */
  update(
    estimateBps: number,
    queuedBytes: number,
    pacingBps: number,
    writingMs = 0,
  ): boolean {
    const previous = this.target;
    const drainMs = pacingBps > 0 ? (queuedBytes * 8000) / pacingBps : 0;
    if (!(estimateBps > 0)) {
      this.share = 1;
      this.target = 0;
      return this.target !== previous;
    }
    if (queuedBytes > 0 && writingMs > STALLED_WRITE_MS) {
      this.share = STALLED_SHARE;
    } else if (drainMs < RECOVERED_DRAIN_MS) {
      this.share = 1;
    } else if (drainMs > TOLERATED_DRAIN_MS) {
      const excessBps =
        ((drainMs - TOLERATED_DRAIN_MS) * pacingBps) / RECOVERY_MS;
      const wanted = Math.max(MIN_SHARE, 1 - excessBps / estimateBps);
      const step = this.share * (1 - FALL_STEP);
      if (this.share === 1) this.share = Math.min(wanted, step);
      else if (wanted <= step) this.share = wanted;
    }
    // 滞留中に推定値が動いたら、同じ割合で追従する
    this.target = estimateBps * this.share;
    return this.target !== previous;
  }
}
