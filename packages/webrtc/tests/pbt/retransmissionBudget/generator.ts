import type { SeededRandom } from "../../../../pbt/src";

/**
 * Generators of the retransmission budget property test
 * (`retransmissionBudgetProperty.test.ts`). Every value is drawn from the
 * seed's stream.
 */

/** Estimates from none through absurdly low to far above the limits used. */
export function randomEstimate(rng: SeededRandom): number {
  return rng.chance(0.2)
    ? 0
    : rng.chance(0.2)
      ? rng.int(1, 2000)
      : rng.int(20_000, 5_000_000);
}

/** Budget options with a bitrate limit (ratio, absolute or both). */
export function randomLimits(rng: SeededRandom) {
  const kind = rng.pick(["ratio", "absolute", "both"] as const);
  return {
    bitrateRatio:
      kind === "absolute" ? undefined : rng.pick([0.05, 0.2, 0.5, 1]),
    maxBitrateBps:
      kind === "ratio"
        ? undefined
        : rng.chance(0.2)
          ? rng.int(100, 5000)
          : rng.int(20_000, 2_000_000),
  };
}

/** One operation on a `RetransmissionBudget`. */
export type BudgetStep =
  /** Reserve one packet per entry of `bytes` (the packets of one NACK). */
  | { type: "nack"; bytes: number[]; advanceMs: number }
  /**
   * Write or cancel the outstanding reservation at `pick`; with `again`, an
   * already settled one is settled once more.
   */
  | {
      type: "settle";
      pick: number;
      written: boolean;
      again: boolean;
      advanceMs: number;
    }
  /** The estimate changes (0: estimator or transport swap, no estimate). */
  | { type: "estimate"; bps: number; advanceMs: number }
  /** A long quiet time. */
  | { type: "idle"; advanceMs: number };

export function randomBudgetScript(rng: SeededRandom, length: number) {
  const steps: BudgetStep[] = [];
  for (let i = 0; i < length; i++) {
    const advanceMs = rng.chance(0.4) ? 0 : rng.int(1, 60) + rng.next();
    const r = rng.next();
    if (r < 0.4) {
      steps.push({
        type: "nack",
        bytes: Array.from({ length: rng.int(1, 12) }, () => rng.int(14, 1500)),
        advanceMs,
      });
    } else if (r < 0.88) {
      steps.push({
        type: "settle",
        pick: rng.int(0, 1000),
        written: rng.chance(0.7),
        again: rng.chance(0.1),
        advanceMs,
      });
    } else if (r < 0.96) {
      steps.push({ type: "estimate", bps: randomEstimate(rng), advanceMs });
    } else {
      steps.push({ type: "idle", advanceMs: rng.int(100, 5000) });
    }
  }
  return { options: randomLimits(rng), estimate: randomEstimate(rng), steps };
}

/** One operation on a connected `RTCRtpSender`. */
export type BudgetSenderStep =
  /** Send `count` media packets of `payloadBytes`. */
  | { type: "send"; count: number; payloadBytes: number }
  /** One NACK for the media sent `back` packets ago, for each entry. */
  | { type: "nack"; backs: number[] }
  /** The next DTLS writes wait until `release`. */
  | { type: "hold" }
  /** The waiting writes complete, fail, or return size 0. */
  | { type: "release"; outcome: "written" | "failed" | "size0" }
  | { type: "estimate"; bps: number }
  | { type: "swapEstimator"; bps: number; paced: boolean }
  | { type: "swapTransport" }
  /** `replaceRTP`: a new source. */
  | { type: "switch"; seq: number }
  /** Toggle between two codecs (another send format). */
  | { type: "renegotiate" }
  | { type: "advance"; ms: number };

/**
 * A sender with a bitrate limit and `length` operations: NACK bursts, held
 * and failing writes, estimate changes, swaps and time.
 */
export function randomBudgetSenderScript(rng: SeededRandom, length: number) {
  const steps: BudgetSenderStep[] = [];
  for (let i = 0; i < length; i++) {
    const r = rng.next();
    if (r < 0.2) {
      steps.push({
        type: "send",
        count: rng.int(1, 12),
        payloadBytes: rng.int(20, 1200),
      });
    } else if (r < 0.5) {
      steps.push({
        type: "nack",
        backs: Array.from({ length: rng.int(1, 25) }, () => rng.int(0, 60)),
      });
    } else if (r < 0.58) {
      steps.push({ type: "hold" });
    } else if (r < 0.68) {
      steps.push({
        type: "release",
        outcome: rng.pick(["written", "written", "failed", "size0"] as const),
      });
    } else if (r < 0.76) {
      steps.push({ type: "estimate", bps: randomEstimate(rng) });
    } else if (r < 0.79) {
      steps.push({
        type: "swapEstimator",
        bps: randomEstimate(rng),
        paced: rng.chance(0.6),
      });
    } else if (r < 0.81) {
      steps.push({ type: "swapTransport" });
    } else if (r < 0.83) {
      steps.push({ type: "switch", seq: rng.int(0, 0x10000) });
    } else if (r < 0.85) {
      steps.push({ type: "renegotiate" });
    } else {
      steps.push({ type: "advance", ms: rng.int(1, 300) });
    }
  }
  return {
    limits: {
      ...randomLimits(rng),
      maxPacketAgeMs: rng.chance(0.5) ? rng.int(50, 1000) : undefined,
    },
    minRetransmitIntervalMs: rng.chance(0.5) ? rng.int(1, 100) : undefined,
    rtx: rng.chance(0.6),
    paced: rng.chance(0.6),
    estimate: randomEstimate(rng),
    steps,
  };
}
