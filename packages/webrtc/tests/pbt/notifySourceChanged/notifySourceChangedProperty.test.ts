import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { MediaStreamTrack } from "../../../src";

/**
 * `MediaStreamTrack.notifySourceChanged(header, { timestampStep })` for any
 * value a seed draws (integers inside and outside `[0, 2^32 - 1]`, fractions,
 * NaN, infinities): it throws `RangeError` exactly when the value is not an
 * integer in range, and otherwise hands the same step to `onSourceChanged`.
 *
 * CI runs `WERIFT_SOURCE_CHANGE_STEP_SEEDS` (default 200) seeds from
 * `WERIFT_SOURCE_CHANGE_STEP_SEED` (default 1). Pure, so no retry.
 */
const { cases, title, seedSelected } = propertySeeds(
  "WERIFT_SOURCE_CHANGE_STEP",
  { seeds: 200 },
);

const exercised = { accepted: 0, rejected: 0 };

describe(
  "notifySourceChanged timestampStep property",
  propertyOptions(),
  () => {
    test.each(cases)(
      title("範囲内の整数だけを受け付け、同じ step を onSourceChanged へ渡す"),
      ({ seed }) => {
        // Arrange: 音声トラックと、通知された step を記録する購読。
        const rng = seededRandom(seed);
        const track = new MediaStreamTrack({ kind: "audio" });
        const received: (number | undefined)[] = [];
        track.onSourceChanged.subscribe((_, options) =>
          received.push(options?.timestampStep),
        );
        const timestampStep = rng.pick([
          () => rng.int(0, 2 ** 32),
          () => -rng.int(1, 2 ** 32),
          () => 2 ** 32 + rng.int(0, 2 ** 32),
          () => rng.int(0, 2 ** 32) + rng.between(0.001, 0.999),
          () => rng.pick([Number.NaN, Infinity, -Infinity]),
        ])();
        const valid =
          Number.isInteger(timestampStep) &&
          timestampStep >= 0 &&
          timestampStep <= 2 ** 32 - 1;

        // Act: その step で通知する。
        const notify = () =>
          track.notifySourceChanged(
            { sequenceNumber: 0, timestamp: 0 },
            { timestampStep },
          );

        // Assert: 範囲内の整数なら同じ step が届き、それ以外は RangeError で何も届かない。
        if (valid) {
          exercised.accepted += 1;
          notify();
          expect(received).toEqual([timestampStep]);
        } else {
          exercised.rejected += 1;
          expect(notify).toThrow(RangeError);
          expect(received).toEqual([]);
        }
      },
    );

    test.skipIf(seedSelected)("seeds drew accepted and rejected steps", () => {
      // Assert: 受け付ける値と拒否する値の両方を調べた。
      expect(exercised.accepted).toBeGreaterThan(0);
      expect(exercised.rejected).toBeGreaterThan(0);
    });
  },
);

describe("notifySourceChanged timestampStep fixed cases", () => {
  test.each([Number.NaN, 1.5, -1, 2 ** 32, Infinity])(
    "rejects %s with RangeError",
    (timestampStep) => {
      // Arrange: 音声トラック。
      const track = new MediaStreamTrack({ kind: "audio" });

      // Act: 範囲外 / 非整数の step で通知する。
      const notify = () =>
        track.notifySourceChanged(
          { sequenceNumber: 0, timestamp: 0 },
          { timestampStep },
        );

      // Assert: RangeError で拒否する。
      expect(notify).toThrow(RangeError);
    },
  );

  test.each([undefined, 0, 1, 960, 2 ** 32 - 1])(
    "accepts %s",
    (timestampStep) => {
      // Arrange: 音声トラック。
      const track = new MediaStreamTrack({ kind: "audio" });

      // Act / Assert: 整数の範囲内 (または未指定) は通る。
      expect(() =>
        track.notifySourceChanged(
          { sequenceNumber: 0, timestamp: 0 },
          { timestampStep },
        ),
      ).not.toThrow();
    },
  );
});
