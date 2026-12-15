import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  type TrackOutput,
  wallclockTimestampStep,
} from "../../../src/nonstandard/userMedia/playbackEngine";

/**
 * `wallclockTimestampStep` (the RTP step of the file players' wallclock
 * timeline) for any sequence of segment boundaries a seed draws: steps a
 * little backwards, normal gaps, pauses of hours, on 48 kHz and 90 kHz.
 * Every step is in `[1, 2^31 - 1]`, a boundary without a carried amount steps
 * exactly the real time, and the steps add up to the real time between the
 * first and the last packet plus what is still carried (`timestampAhead`).
 *
 * CI runs `WERIFT_WALLCLOCK_STEP_SEEDS` (default 200) seeds from
 * `WERIFT_WALLCLOCK_STEP_SEED` (default 1), `WERIFT_WALLCLOCK_STEP_STEPS`
 * (default 40) boundaries each. Pure, so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_WALLCLOCK_STEP",
  { seeds: 200, steps: 40 },
);

const MAX_STEP = 0x7fff_ffff;
const exercised = { backwards: 0, clamped: 0 };

describe("wallclock timestamp step property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "step は [1, 2^31 - 1] に収まり、持ち越しがなければ実時間どおりで、合計は実時間 + 持ち越し分",
    ),
    ({ seed }) => {
      // Arrange: 48 kHz か 90 kHz の track。最後のパケットを時刻 0 に書いた。
      const rng = seededRandom(seed);
      const clockRate = rng.pick([48_000, 90_000]);
      const output: TrackOutput = { lastScheduledAt: 0 };
      let realTicks = 0;
      let stepTicks = 0;
      for (let i = 0; i < steps; i++) {
        // Act: 少し前・通常・数時間後のいずれかに予定された新しいセグメントの境界を作る。
        const gapMs = rng.pick([
          () => -rng.between(0, 30),
          () => rng.between(0, 2_000),
          () => rng.between(6, 30) * 3_600_000,
        ])();
        const scheduledAt = output.lastScheduledAt! + gapMs;
        const raw = Math.round((gapMs / 1_000) * clockRate);
        const carried = output.timestampAhead ?? 0;
        const step = wallclockTimestampStep(output, scheduledAt, clockRate);
        output.lastScheduledAt = scheduledAt;
        realTicks += raw;
        stepTicks += step;
        if (raw < 1) exercised.backwards += 1;
        if (raw > MAX_STEP) exercised.clamped += 1;

        // Assert: step は範囲内で、持ち越しがなく範囲内の実時間ならそのまま使う。
        expect(step).toBeGreaterThanOrEqual(1);
        expect(step).toBeLessThanOrEqual(MAX_STEP);
        if (carried === 0 && raw >= 1 && raw <= MAX_STEP) {
          expect(step).toBe(raw);
        }
        // Assert: ここまでの step の合計 = 実時間 + 持ち越し分 (先行は +、遅れは -)。
        expect(stepTicks).toBe(realTicks + output.timestampAhead!);
      }
    },
  );

  test.skipIf(seedSelected)(
    "seeds stepped backwards and past the upper bound",
    () => {
      // Assert: 戻る境界と上限を超える境界の両方を調べた。
      expect(exercised.backwards).toBeGreaterThan(0);
      expect(exercised.clamped).toBeGreaterThan(0);
    },
  );
});

describe("wallclock timestamp step fixed cases", () => {
  test("最初の境界 (前のパケットがない) の step は 1", () => {
    // Act / Assert: lastScheduledAt がなければ 1。
    expect(wallclockTimestampStep({}, 1_000, 48_000)).toBe(1);
  });

  test("上限 2^31 - 1 で削った分は次の境界で取り戻す (約 7 時間の pause の 90 kHz 映像)", () => {
    // Arrange: 最後のパケットを時刻 0 に書いた 90 kHz の track。
    const output: TrackOutput = { lastScheduledAt: 0 };
    const pausedMs = 7 * 3_600_000;
    const wanted = Math.round((pausedMs / 1_000) * 90_000);

    // Act: 7 時間後に再開し、その 1 秒後に次の境界が来る。
    const first = wallclockTimestampStep(output, pausedMs, 90_000);
    output.lastScheduledAt = pausedMs;
    const second = wallclockTimestampStep(output, pausedMs + 1_000, 90_000);

    // Assert: 1 回目は上限で止まり、削った分は 2 回目に足される (合計は実時間どおり)。
    expect(first).toBe(0x7fff_ffff);
    expect(first + second).toBe(wanted + 90_000);
    expect(output.timestampAhead).toBe(0);
  });

  test("戻れない境界で足した分は次の境界で差し引く", () => {
    // Arrange: 最後のパケットを時刻 100 ms に書いた 48 kHz の track。
    const output: TrackOutput = { lastScheduledAt: 100 };

    // Act: 直前より 10 ms 前に予定されたパケットで境界を作り、次は 100 ms 後に境界を作る。
    const first = wallclockTimestampStep(output, 90, 48_000);
    output.lastScheduledAt = 90;
    const second = wallclockTimestampStep(output, 190, 48_000);

    // Assert: 1 回目は 1 tick、2 回目はその分 (480 + 1) を差し引く。
    expect(first).toBe(1);
    expect(second).toBe(4_800 - 481);
    expect(output.timestampAhead).toBe(0);
  });
});
