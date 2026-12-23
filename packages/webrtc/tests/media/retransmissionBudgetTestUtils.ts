import type { RTCRtpSender } from "../../src";
import { LightweightBandwidthEstimator } from "../../src";
import { setAvailableBitrateIfChanged } from "../../src/media/sender/bandwidthEstimator";

/**
 * Estimator whose `availableBitrate` the test sets (`set`), on the direct
 * send path (`paced: false`, as lightweight) or on the sender's FIFO
 * (`paced: true`, as GCC). It never probes; `pacingBps` (0: FIFO only) is
 * the token-bucket rate and may differ from the estimate.
 */
export class FixedEstimator extends LightweightBandwidthEstimator {
  override readonly processIntervalMs: 0;
  pacingBps: number;

  constructor(
    initialBps: number,
    { paced = false, pacingBps = 0 }: { paced?: boolean; pacingBps?: number },
  ) {
    super();
    // 0 より大きければ送信キューを使う (process() は何もしない)
    this.processIntervalMs = (paced ? 1_000_000 : 0) as 0;
    this.pacingBps = pacingBps;
    this._availableBitrate = initialBps;
  }

  set(bps: number) {
    setAvailableBitrateIfChanged(this, bps);
  }

  /** A swap / reset keeps the value the test set. */
  override reset() {}

  override receiveTWCC() {}

  override getPacingBitrateBps() {
    return this.pacingBps;
  }
}

/** One RTP write: when, how many RTP header + payload bytes, what it was. */
export type WireWrite = {
  atMs: number;
  bytes: number;
  kind: "media" | "rtx";
  header: { sequenceNumber: number; ssrc: number };
};

/**
 * The largest excess of the writes over `limit × period` in any period: the
 * burst a token bucket needs. `limitBytesUntil(t)` is the integral of the
 * limit (bytes) up to `t`.
 */
export function largestBurst(
  writes: { atMs: number; bytes: number }[],
  limitBytesUntil: (atMs: number) => number,
) {
  let written = 0;
  let lowest = Infinity;
  let burst = 0;
  for (const { atMs, bytes } of writes) {
    const allowed = limitBytesUntil(atMs);
    lowest = Math.min(lowest, written - allowed);
    written += bytes;
    burst = Math.max(burst, written - allowed - lowest);
  }
  return burst;
}

/** The sender's budget internals, for the conservation checks. */
export function budgetStateOf(sender: RTCRtpSender) {
  return (
    sender as unknown as {
      retransmissionBudget: { tokens: number; outstanding: number };
    }
  ).retransmissionBudget;
}
