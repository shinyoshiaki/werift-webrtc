import type { SeededRandom } from "../../../../pbt/src";

/**
 * Generators of the RTP receiver property test (`receiverProperty.test.ts`).
 * Every value is drawn from the seed's stream.
 */

/** One received RTP packet; `ext` is the sender's extended sequence number. */
export interface ReceivedStep {
  kind: "media" | "padding";
  ext: number;
}

/** Extended start often just below a 16-bit wrap so most seeds cross it. */
function startExt(rng: SeededRandom) {
  return rng.chance(0.5) ? 0x10000 - rng.int(1, 64) : rng.int(0, 0x10000);
}

/**
 * `length` sequence numbers of media and probe padding (padding in bursts)
 * with real media losses. With `reorder`, packets also arrive locally out of
 * order and some are duplicated, so padding can arrive after later media.
 */
export function randomMediaPaddingStream(
  rng: SeededRandom,
  length: number,
  { reorder }: { reorder: boolean },
): ReceivedStep[] {
  const steps: ReceivedStep[] = [];
  let ext = startExt(rng);
  let paddingBurst = 0;
  for (let i = 0; i < length; i++, ext++) {
    if (paddingBurst === 0 && rng.chance(0.08)) {
      paddingBurst = rng.int(1, 9);
    }
    if (paddingBurst > 0) {
      paddingBurst--;
      steps.push({ kind: "padding", ext });
    } else if (!rng.chance(0.1)) {
      steps.push({ kind: "media", ext });
    }
  }
  if (!reorder) return steps;
  for (let i = 0; i + 1 < steps.length; i++) {
    if (rng.chance(0.15)) {
      const j = Math.min(steps.length - 1, i + rng.int(1, 4));
      [steps[i], steps[j]] = [steps[j]!, steps[i]!];
    }
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    if (rng.chance(0.05)) steps.splice(i, 0, { ...steps[i]! });
  }
  return steps;
}

/** Transport-wide sequence numbers received in order, plus feedback timing. */
export interface TwccArrival {
  ext: number;
  /** Force a feedback right after this packet (the 100ms timer firing). */
  flush: boolean;
}

/**
 * `length` transport-wide sequence numbers with random losses (short and
 * long gaps), received in order across the 16-bit wrap, with feedback forced
 * at random points. Rarely the step is 32,000–32,768 (a loss of up to 32,767
 * consecutive TSNs, around one full feedback window); half of those are
 * exactly 32,768, the largest forward jump 16-bit numbers can express. Such a
 * jump is often followed closely by another one, so the same 16-bit number can
 * come twice before a feedback is sent.
 */
export function randomTwccArrivals(
  rng: SeededRandom,
  length: number,
): TwccArrival[] {
  const arrivals: TwccArrival[] = [];
  let ext = startExt(rng);
  let farJumpUntil = -1;
  for (let i = 0; i < length; i++) {
    const far = i <= farJumpUntil ? rng.chance(0.4) : rng.chance(0.005);
    if (far) farJumpUntil = i + rng.int(1, 6);
    ext += far
      ? rng.chance(0.5)
        ? 32_768
        : rng.int(32_000, 32_768)
      : rng.chance(0.15)
        ? rng.int(2, rng.chance(0.2) ? 40 : 5)
        : 1;
    arrivals.push({ ext, flush: rng.chance(0.1) });
  }
  return arrivals;
}

/** A transport-wide sequence number with its receive time. */
export interface TimedTwccArrival extends TwccArrival {
  /** Receive time in microseconds of the wall clock. */
  atUs: number;
}

/** 24-bit TWCC reference time (units of 64ms) in microseconds. */
export const TWCC_REFERENCE_WRAP_US = 2 ** 24 * 64_000;

/**
 * About `length` transport-wide sequence numbers with receive times: losses,
 * local reordering, duplicates and the 16-bit wrap, with gaps between arrivals
 * from below one 250us tick to beyond what one int16 delta can express
 * (8.19s). Half of the seeds start just below the wrap of the 24-bit
 * reference time.
 */
export function randomTimedTwccArrivals(
  rng: SeededRandom,
  length: number,
): TimedTwccArrival[] {
  const exts: number[] = [];
  let ext = startExt(rng);
  for (let i = 0; i < length; i++) {
    ext += rng.chance(0.15) ? rng.int(2, 5) : 1;
    exts.push(ext);
  }
  for (let i = 0; i + 1 < exts.length; i++) {
    if (rng.chance(0.15)) {
      const j = Math.min(exts.length - 1, i + rng.int(1, 4));
      [exts[i], exts[j]] = [exts[j]!, exts[i]!];
    }
  }
  for (let i = exts.length - 1; i >= 0; i--) {
    if (rng.chance(0.05)) exts.splice(i + rng.int(0, 3), 0, exts[i]!);
  }

  let atUs =
    1_000 * TWCC_REFERENCE_WRAP_US +
    (rng.chance(0.5)
      ? -rng.int(1, 1_000_000)
      : rng.int(0, TWCC_REFERENCE_WRAP_US - 1));
  return exts.map((ext) => {
    atUs += rng.chance(0.03)
      ? rng.int(8_000_000, 20_000_000)
      : rng.chance(0.5)
        ? rng.int(0, 249)
        : rng.int(250, rng.chance(0.2) ? 1_000_000 : 20_000);
    return { ext, atUs, flush: rng.chance(0.05) };
  });
}
