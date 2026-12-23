import type { RTCRtpSender } from "../../src";
import { LightweightBandwidthEstimator } from "../../src";
import { setAvailableBitrateIfChanged } from "../../src/media/sender/bandwidthEstimator";
import type { RetransmissionReservation } from "../../src/media/sender/retransmissionBudget";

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
 * One retransmission handed to the transport (`bytes` 0: not sent after all),
 * or a change of the limit (`bytes` 0).
 */
export type LimitedWrite = {
  /** Integral of the limit (bytes) up to this moment. */
  allowed: number;
  bytes: number;
  /** Burst capacity (bytes) of the limit in effect. */
  capacity: number;
};

/** Burst capacity (bytes) of a limit: 500 ms of it. */
export const burstCapacityOf = (limitBps: number) => limitBps / 16;

/**
 * How far the writes went over the budget, counted from any moment: at most
 * the integral of the limit plus the capacity *at that moment* may follow it,
 * so what comes after a fallen limit is judged with the new capacity. A
 * packet larger than the capacity passes when the bucket is full, which adds
 * the part over the capacity. `entries` are in time order.
 */
export function largestBudgetExcess(entries: LimitedWrite[]) {
  let excess = -Infinity;
  entries.forEach((start, s) => {
    let written = 0;
    let largest = 0;
    let lowest = start.capacity;
    for (let e = s; e < entries.length; e++) {
      const { allowed, bytes, capacity } = entries[e];
      written += bytes;
      largest = Math.max(largest, bytes);
      lowest = Math.min(lowest, capacity);
      const bound =
        allowed -
        start.allowed +
        start.capacity +
        Math.max(0, largest - lowest);
      excess = Math.max(excess, written - bound);
    }
  });
  return excess;
}

/** The sender's budget internals, for the conservation checks. */
export function budgetStateOf(sender: RTCRtpSender) {
  return (
    sender as unknown as {
      retransmissionBudget: {
        tokens: number;
        outstanding: number;
        waiting: RetransmissionReservation[];
      };
    }
  ).retransmissionBudget;
}
