import type { SeededRandom } from "../../../../pbt/src";
import type { GccPhase, GccScenario } from "../../media/gccSimulation";
import type { ReturnPath, TwccPath } from "../../media/twccReorderSimulation";

/**
 * Generators of the bandwidth-estimator property test
 * (`bweProperty.test.ts`). Every value is drawn from the seed's stream.
 */

/**
 * A GCC scenario of `phases` phases: application min / start / max bitrates
 * and, per phase, a random bottleneck (capacity, delay, queue, loss), a fixed
 * or estimate-following source, and sometimes a TWCC feedback stall.
 */
export function randomGccScenario(
  rng: SeededRandom,
  phases: number,
  seed: number,
): GccScenario {
  const minBps = Math.round(rng.between(30_000, 200_000));
  const maxBps = Math.round(rng.between(600_000, 4_000_000));
  const startBps = Math.round(rng.between(minBps, maxBps));
  return {
    startBps,
    minBps,
    maxBps,
    seed,
    phases: Array.from(
      { length: phases },
      (): GccPhase => ({
        durationMs: Math.round(rng.between(1_000, 4_000)),
        link: {
          capacityBps: rng.between(100_000, 5_000_000),
          baseDelayMs: rng.between(5, 200),
          queueLimitBytes: rng.between(5_000, 100_000),
          lossRate: rng.chance(0.3) ? rng.between(0, 0.3) : 0,
        },
        source: rng.chance(0.5) ? "follow" : rng.between(50_000, 6_000_000),
        feedback: !rng.chance(0.15),
      }),
    ),
  };
}

/**
 * A constant-rate packet stream all received through a bottleneck that
 * stretches (or compresses) the send spacing by `stretch`.
 */
export function randomConstantRateStream(rng: SeededRandom) {
  return {
    packets: rng.int(20, 60),
    sizeBytes: rng.int(200, 1_400),
    intervalMs: rng.int(2, 42),
    stretch: rng.between(0.8, 2.3),
  };
}

/** Bitrate updates drawn from a few values, so many repeat the previous one. */
export function randomBitrateUpdates(rng: SeededRandom, count: number) {
  return Array.from({ length: count }, () =>
    rng.pick([0, 100_000, 200_000, 300_000]),
  );
}

/**
 * A constant-rate stream of about 6 seconds over a path that delays up to
 * `maxLateRate` of the packets (sometimes by over a second) and loses up to
 * `maxLossRate` of them. Half of the streams wrap the 16-bit sequence. The last
 * 200ms are on time: with nothing sent after it, a late packet is not a
 * reordering, and its first report covers the time the stream was already over.
 */
export function randomReorderedPath(
  rng: SeededRandom,
  { maxLateRate, maxLossRate }: { maxLateRate: number; maxLossRate: number },
): TwccPath {
  const intervalMs = rng.between(1, 12);
  const count = Math.round(6_000 / intervalMs);
  const sizeBytes = rng.int(200, 1_200);
  const lateRate = rng.between(0.005, maxLateRate);
  const lossRate = rng.chance(0.5) ? rng.between(0, maxLossRate) : 0;
  const maxLateMs = rng.pick([60, 150, 400, 2_500]);
  return {
    firstSeq: rng.chance(0.5) ? 0x10000 - rng.int(1, count) : rng.int(1, 1_000),
    intervalMs,
    baseDelayMs: rng.between(5, 150),
    flushPhaseMs: rng.between(0, 100),
    packets: Array.from({ length: count }, (_, i) => ({
      sizeBytes,
      lateMs:
        rng.chance(lateRate) && (count - i) * intervalMs > 200
          ? rng.between(1, maxLateMs)
          : 0,
      lost: rng.chance(lossRate),
    })),
  };
}

/**
 * A video stream of about 10 seconds: each frame is a burst of packets sent
 * every 0 to 0.5ms, on the whole-millisecond clock the sender uses
 * (`milliTime()`), over a link that is faster than the stream. With `pauses`,
 * the source also stops for 0.6 to 10 seconds about every 0.2 to 3 seconds.
 * The pauses come on top of the 10 seconds; `intervalMs` leaves them out.
 */
export function randomBurstPath(
  rng: SeededRandom,
  {
    maxLateRate,
    maxLossRate,
    pauses = false,
  }: { maxLateRate: number; maxLossRate: number; pauses?: boolean },
): TwccPath {
  const fps = rng.pick([10, 15, 24, 25, 30, 50, 60]);
  const packetsPerFrame = rng.int(3, 40);
  const spacingMs = rng.between(0, 0.5);
  const sizeBytes = rng.int(600, 1_200);
  const frames = fps * 10;
  const streamBps = fps * packetsPerFrame * sizeBytes * 8;
  const frameAtMs: number[] = [];
  let pausedMs = 0;
  let nextPauseMs = pauses ? rng.between(200, 3_000) : Infinity;
  for (let frame = 0; frame < frames; frame++) {
    const atMs = (frame * 1_000) / fps;
    if (atMs >= nextPauseMs) {
      pausedMs += rng.pick([600, 900, 2_000, 10_000]) * rng.between(1, 1.1);
      nextPauseMs = atMs + rng.between(200, 3_000);
    }
    frameAtMs.push(atMs + pausedMs);
  }
  const sendOffsetsMs = Array.from(
    { length: frames * packetsPerFrame },
    (_, i) =>
      Math.floor(
        frameAtMs[Math.floor(i / packetsPerFrame)]! +
          (i % packetsPerFrame) * spacingMs,
      ),
  );
  const lateRate = rng.between(0, maxLateRate);
  const lossRate = rng.between(0, maxLossRate);
  const maxLateMs = rng.pick([30, 60, 150]);
  return {
    firstSeq: rng.int(1, 0xffff),
    intervalMs: 1_000 / (fps * packetsPerFrame),
    sendOffsetsMs,
    linkBps: streamBps * rng.between(3, 20),
    baseDelayMs: rng.between(5, 100),
    flushPhaseMs: rng.between(0, 100),
    packets: sendOffsetsMs.map((ms) => ({
      sizeBytes,
      lateMs:
        rng.chance(lateRate) && ms < pausedMs + 9_800
          ? rng.between(1, maxLateMs)
          : 0,
      lost: rng.chance(lossRate),
    })),
  };
}

/** A return path that loses up to 20% and delays up to 10% of the feedback. */
export function randomReturnPath(rng: SeededRandom): ReturnPath {
  const lossRate = rng.between(0.01, 0.2);
  const lateRate = rng.between(0, 0.1);
  const draw = () =>
    Array.from({ length: 2_000 }, () => ({
      lost: rng.chance(lossRate),
      lateMs: rng.chance(lateRate) ? rng.between(1, 200) : 0,
    }));
  // 通常の feedback と訂正を別々に引き、訂正の有無で通常分の扱いが変わらないようにする
  const [regular, correction] = [draw(), draw()];
  return (n, isCorrection) =>
    (isCorrection ? correction : regular)[n % regular.length]!;
}

/**
 * A GCC start on a free link where one of the first probe packets arrives
 * late, and sometimes one of the first feedbacks is lost.
 */
export function randomLateProbeScenario(
  rng: SeededRandom,
  seed: number,
): GccScenario {
  const lateProbe = rng.int(0, 39);
  const lateMs = rng.between(20, 300);
  const lostFeedback = rng.chance(0.5) ? rng.int(0, 9) : -1;
  return {
    startBps: 300_000,
    seed,
    lateMs: (n, isProbe) => (isProbe && n === lateProbe ? lateMs : 0),
    loseFeedback: (n) => n === lostFeedback,
    phases: [
      {
        durationMs: 5_000,
        link: {
          capacityBps: rng.between(1_000_000, 10_000_000),
          baseDelayMs: rng.between(5, 100),
          queueLimitBytes: 60_000,
        },
        source: "follow",
      },
    ],
  };
}
