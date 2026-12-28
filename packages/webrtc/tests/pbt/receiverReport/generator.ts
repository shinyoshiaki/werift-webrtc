import type { SeededRandom } from "../../../../pbt/src";

/**
 * Generator of the Receiver Report property test
 * (`receiverReportProperty.test.ts`).
 */

/** One received RTP packet; `ext` is the sender's extended sequence number. */
export interface ReportedArrival {
  ext: number;
  /** Build a Receiver Report right after this packet. */
  report: boolean;
}

/** Largest forward step 16-bit sequence numbers can express unambiguously. */
export const MAX_FORWARD_STEP = 0x7fff;

/**
 * `length` packets with losses, late packets, duplicates and far jumps. The
 * share of far jumps and of reports differs per seed, so the cumulative loss
 * and the loss between two reports both pass 2^23 in some seeds.
 */
export function randomReportedArrivals(
  rng: SeededRandom,
  length: number,
): ReportedArrival[] {
  const farJumps = rng.pick([0, 0.01, 0.9]);
  const reports = rng.pick([0.002, 0.02, 0.2]);
  let highest = rng.chance(0.5) ? 0x10000 - rng.int(1, 64) : rng.int(0, 0xffff);
  const arrivals: ReportedArrival[] = [{ ext: highest, report: false }];
  while (arrivals.length < length) {
    let ext: number;
    if (rng.chance(0.05)) {
      // 遅れて届いた packet、または最新の packet の重複
      ext = highest - rng.int(0, 20);
    } else {
      highest += rng.chance(farJumps)
        ? rng.int(MAX_FORWARD_STEP - 100, MAX_FORWARD_STEP)
        : rng.chance(0.1)
          ? rng.int(2, 20)
          : 1;
      ext = highest;
    }
    arrivals.push({ ext, report: rng.chance(reports) });
  }
  return arrivals;
}
