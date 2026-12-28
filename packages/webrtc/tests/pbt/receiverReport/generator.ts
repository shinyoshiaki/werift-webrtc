import type { SeededRandom } from "../../../../pbt/src";

/**
 * Generators of the Receiver Report property tests
 * (`receiverReportProperty.test.ts`).
 */

/** One received RTP packet; `ext` is the sender's extended sequence number. */
export interface ReportedArrival {
  ssrc: number;
  ext: number;
  /** Build the Receiver Reports right after this packet. */
  report: boolean;
}

/** Forward steps up to here are taken from a single packet. */
export const MAX_FORWARD_STEP = 0x7fff;

/** A packet this far behind is still late, not a new position. */
export const MAX_LATE = 3000;

/**
 * About `length` packets of 1 to 100 streams with losses, late packets,
 * duplicates and far jumps. The number of streams and the share of far jumps
 * and of reports differ per seed, so the cumulative loss and the loss between
 * two reports both pass 2^23 in some seeds. A loss of more than half the
 * sequence space is followed by two consecutive packets, which is what the
 * receiver needs to tell it from a late packet.
 */
export function randomReportedArrivals(
  rng: SeededRandom,
  length: number,
): ReportedArrival[] {
  const streams = rng.pick([1, 1, 1, 2, 31, 32, rng.int(3, 101)]);
  const farJumps = rng.pick([0, 0.01, 0.9]);
  const longLosses = rng.pick([0, 0.02]);
  const reports = rng.pick([0.002, 0.02, 0.2]);
  const highest = Array.from({ length: streams }, () =>
    rng.chance(0.5) ? 0x10000 - rng.int(1, 64) : rng.int(0, 0xffff),
  );
  const arrivals: ReportedArrival[] = highest.map((ext, i) => ({
    ssrc: i + 1,
    ext,
    report: false,
  }));
  while (arrivals.length < length) {
    const i = rng.int(0, streams);
    const push = (ext: number, report = rng.chance(reports)) =>
      arrivals.push({ ssrc: i + 1, ext, report });
    if (rng.chance(0.05)) {
      // 遅れて届いた packet、または最新の packet の重複
      push(highest[i]! - rng.int(0, rng.chance(0.2) ? MAX_LATE + 1 : 21));
    } else if (rng.chance(0.005)) {
      // 大きく遅れた 1 個だけの packet。最大番号は動かず、次の番号へ続く
      push(highest[i]! - rng.int(MAX_LATE + 1, MAX_FORWARD_STEP));
      push(++highest[i]!);
    } else if (rng.chance(longLosses)) {
      highest[i]! += rng.int(0x8000, 0x10000 - MAX_LATE);
      push(highest[i]!, false);
      push(++highest[i]!);
    } else {
      highest[i]! += rng.chance(farJumps)
        ? rng.int(MAX_FORWARD_STEP - 100, MAX_FORWARD_STEP + 1)
        : rng.chance(0.1)
          ? rng.int(2, 20)
          : 1;
      push(highest[i]!);
    }
  }
  return arrivals;
}

/** One step of the DLSR property. */
export type SenderReportStep =
  | { kind: "sr"; ssrc: number }
  /** Time passes. */
  | { kind: "wait"; ms: number }
  /** The system clock is corrected by `ms`. */
  | { kind: "correct"; ms: number }
  | { kind: "report" };

/** Sender Reports, waits, system clock corrections and reports; ends in one. */
export function randomSenderReportSteps(
  rng: SeededRandom,
  length: number,
  streams: number,
): SenderReportStep[] {
  const steps: SenderReportStep[] = [];
  while (steps.length < length) {
    steps.push(
      rng.pick<() => SenderReportStep>([
        () => ({ kind: "sr", ssrc: rng.int(1, streams + 1) }),
        () => ({ kind: "wait", ms: rng.pick([1, 700, 5_000, 600_000]) }),
        () => ({
          kind: "correct",
          ms: rng.pick([-1, 1]) * rng.int(1, 86_400_000),
        }),
        () => ({ kind: "report" }),
      ])(),
    );
  }
  steps.push({ kind: "report" });
  return steps;
}
