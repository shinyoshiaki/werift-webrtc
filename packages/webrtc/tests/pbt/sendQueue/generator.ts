import type { SeededRandom } from "../../../../pbt/src";

/**
 * Generators of the send queue property test (`sendQueueProperty.test.ts`).
 * Every value is drawn from the seed's stream.
 */
export type LoadStep = {
  /** Time until the next step. */
  ms: number;
  /** Packets one frame queues at this step. */
  packets: number[];
  /** New estimate (bps), 0 = none. */
  estimateBps?: number;
  /** No write finishes for this long from the start of the step (a stuck TCP path). */
  stallMs?: number;
};

/**
 * An application whose bitrate is `loadShare` of the estimate, with large
 * frames at times, an estimate that changes and, in some runs, writes that
 * do not finish for a while.
 */
export function randomLoad(rng: SeededRandom, length: number) {
  const kind = rng.pick(["video", "video", "audio"] as const);
  const startBps = rng.int(50_000, 3_000_000);
  const loadShare = rng.pick([0.5, 0.9, 1.2, 3]);
  const maxQueueTimeMs = rng.pick([undefined, undefined, 100, 700, 5000]);
  const stalls = rng.chance(0.4);
  const steps: LoadStep[] = [];
  let estimateBps = startBps;
  for (let i = 0; i < length; i++) {
    const ms = rng.int(5, 60);
    let bytes = (Math.max(50_000, estimateBps) * loadShare * ms) / 8000;
    if (rng.chance(0.03)) bytes += rng.int(5_000, 60_000);
    const packets: number[] = [];
    while (bytes > 0) {
      packets.push(Math.max(50, Math.min(1200, Math.ceil(bytes))));
      bytes -= 1200;
    }
    const step: LoadStep = { ms, packets };
    if (rng.chance(0.05)) {
      estimateBps = rng.chance(0.1) ? 0 : rng.int(50_000, 3_000_000);
      step.estimateBps = estimateBps;
    }
    if (stalls && rng.chance(0.03)) step.stallMs = rng.int(50, 3000);
    steps.push(step);
  }
  return { kind, startBps, maxQueueTimeMs, steps };
}
