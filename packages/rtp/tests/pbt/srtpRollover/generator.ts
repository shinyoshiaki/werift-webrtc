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

/** A packet a sender is given: a 16-bit number in any order. */
export type Submission = {
  sequenceNumber: number;
  lost: boolean;
};

/**
 * Numbers an application may give one sender, for example a relay that forwards
 * what it receives: mostly the next one, also reordered (over 0 right after the
 * start, too), repeated, far away once, or continuing after a jump. Any packet
 * may be lost.
 */
export function randomSubmissions(
  rng: SeededRandom,
  count: number,
): Submission[] {
  const lossRate = rng.pick([0, 0.05, 0.3]);
  const strayRate = rng.pick([0, 0.03, 0.06]);
  const jumpRate = rng.pick([0, 0, 0.05]);
  let next = rng.pick([0, 2, 1000, 32767, 65530, rng.int(0, CYCLE)]);
  return Array.from({ length: count }, () => {
    let number: number;
    let lost = rng.chance(lossRate);
    if (rng.chance(strayRate)) {
      number = next + rng.int(1, CYCLE);
      lost = rng.chance(0.5);
    } else if (rng.chance(0.15)) number = next - rng.int(1, 40);
    else {
      if (rng.chance(jumpRate)) next += rng.int(1, 0xa000);
      number = next++;
    }
    return {
      sequenceNumber: (number + CYCLE) % CYCLE,
      lost,
    };
  });
}

/**
 * The index of a 16-bit number for someone whose highest index is `highest`:
 * the nearest one (the same cycle when two are equally near), and never below 0.
 */
export function nearestIndex(
  highest: number | undefined,
  sequenceNumber: number,
) {
  if (highest === undefined) return sequenceNumber;
  const cycle = Math.floor(highest / CYCLE);
  const distance = (index: number) => Math.abs(index - highest);
  const [nearest] = [cycle, cycle - 1, cycle + 1]
    .map((c) => c * CYCLE + sequenceNumber)
    .sort((a, b) => distance(a) - distance(b));
  return nearest < 0 ? nearest + CYCLE : nearest;
}
