import type { SeededRandom } from "../../../../pbt/src";
import type { OutgoingKind } from "../../../src/media/sender/outgoingQueue";

/**
 * Generators of the send FIFO property test (`outgoingQueueProperty.test.ts`).
 * Every value is drawn from the seed's stream.
 */

export type QueueStep =
  /** Enqueue one packet per entry at the same time. */
  | { type: "enqueue"; items: { kind: OutgoingKind; bytes: number }[] }
  /** Cancel the waiting RTX at each of `picks`; `drop` calls `dropCancelled`. */
  | { type: "cancel"; picks: number[]; drop: boolean }
  /** RTX goes first from now on (`applies`), or the arrival order returns. */
  | { type: "limit"; applies: boolean }
  /** Time passes: running tasks complete at the rate of the script. */
  | { type: "advance"; ms: number };

/**
 * A queue and `length` operations. The rate is low enough for long waits and
 * (audio, large packets) the memory guard, and high enough to drain at times.
 */
export function randomQueueScript(rng: SeededRandom, length: number) {
  const kind = rng.pick(["video", "video", "audio"] as const);
  /** 大きいフレームでは メモリ保護の上限に達し、小さいものでは個数と待ち時間だけが伸びる。 */
  const maxBytes = rng.pick([200, 1300, 20_000]);
  const steps: QueueStep[] = [];
  for (let i = 0; i < length; i++) {
    const r = rng.next();
    if (r < 0.5) {
      const burst = rng.chance(0.1) ? rng.int(20, 80) : rng.int(1, 4);
      const only = rng.chance(0.5)
        ? rng.pick(["media", "rtx"] as const)
        : undefined;
      steps.push({
        type: "enqueue",
        items: Array.from({ length: burst }, () => ({
          kind: only ?? rng.pick(["media", "media", "rtx", "padding"] as const),
          bytes: rng.int(20, maxBytes),
        })),
      });
    } else if (r < 0.55) {
      steps.push({
        type: "cancel",
        picks: Array.from({ length: rng.int(1, 5) }, () => rng.int(0, 1000)),
        drop: rng.chance(0.5),
      });
    } else if (r < 0.6) {
      steps.push({ type: "limit", applies: rng.chance(0.6) });
    } else {
      steps.push({
        type: "advance",
        ms: rng.chance(0.1) ? rng.int(100, 700) : rng.int(1, 40),
      });
    }
  }
  return {
    kind,
    bytesPerMs: (maxBytes / 2) * rng.pick([0.05, 0.15, 0.5]),
    steps,
  };
}
