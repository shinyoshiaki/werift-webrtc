import { describe, expect, test } from "vitest";

import {
  type TrackOutput,
  wallclockTimestampStep,
} from "../../src/nonstandard/userMedia/playbackEngine";

describe("nonstandard/userMedia wallclockTimestampStep", () => {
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
