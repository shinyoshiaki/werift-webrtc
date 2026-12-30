import type { SeededRandom } from "../../../../pbt/src";

const CYCLE = 0x10000;
const HALF = 0x8000;

/**
 * The largest step ahead of `index` that 16 bits can tell (RFC 3711 Appendix
 * A): up to half a cycle, and in the first cycle also up to its end, because
 * no cycle precedes it.
 */
export function largestStep(index: number) {
  const half = index % CYCLE < HALF ? HALF : HALF - 1;
  return index < CYCLE ? Math.max(half, CYCLE - 1 - index) : half;
}

export type Arrival = {
  /** ROC * 2^16 + SEQ, as the sender counts */
  index: number;
  kind: "next" | "jump" | "long jump" | "late";
};

/**
 * The indexes of one stream in the order they arrive. The numbers skipped are
 * lost; a late one arrives within the replay window of 1,024.
 */
export function randomArrivals(rng: SeededRandom, count: number): Arrival[] {
  const first = rng.pick([0, 100, 32767, 32768, 65535, rng.int(0, CYCLE)]);
  const arrivals: Arrival[] = [{ index: first, kind: "next" }];
  const used = new Set([first]);
  let highest = first;
  for (let i = 1; i < count; i++) {
    const late = highest - rng.int(1, 1024);
    if (rng.chance(0.2) && late >= first && !used.has(late)) {
      used.add(late);
      arrivals.push({ index: late, kind: "late" });
      continue;
    }
    const largest = largestStep(highest);
    const step = rng.chance(0.5)
      ? rng.int(1, 5)
      : rng.pick([largest, rng.int(1, largest + 1)]);
    highest += step;
    used.add(highest);
    const kind = step > HALF ? "long jump" : step > 1024 ? "jump" : "next";
    arrivals.push({ index: highest, kind });
  }
  return arrivals;
}
