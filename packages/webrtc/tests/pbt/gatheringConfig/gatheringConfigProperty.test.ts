import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { RTCPeerConnection } from "../../../src";

/**
 * The configuration of `iceGatheringCompletion` for any value a seed draws
 * (the two modes, `undefined`, rejected strings such as the removed
 * `"background"`, other types), at construction and through a sequence of
 * `setConfiguration()` calls:
 * - G1: the constructor throws `TypeError` exactly for a value other than
 *   `undefined`, `"blocking"` and `"standard"`; otherwise the mode is that
 *   value, or the preset's when it is `undefined` (`"standard"` with
 *   `compatibility: "standard"`, else `"blocking"`).
 * - G2: `setConfiguration()` throws `TypeError` for such a value and keeps the
 *   mode, keeps it for `undefined`, and sets a valid value (also on a
 *   connection the preset configured).
 *
 * CI runs `WERIFT_GATHERING_CONFIG_SEEDS` (default 200) seeds from
 * `WERIFT_GATHERING_CONFIG_SEED` (default 1) with `WERIFT_GATHERING_CONFIG_STEPS`
 * (default 8) `setConfiguration()` calls each. No socket is opened (no
 * transceiver), so it is deterministic and runs without retry.
 */
const { cases, title, seedSelected, steps } = propertySeeds(
  "WERIFT_GATHERING_CONFIG",
  { seeds: 200, steps: 8 },
);

const VALID = ["blocking", "standard"] as const;
/** Values that must be rejected; the fixed rows of the former example test come first. */
const INVALID: unknown[] = [
  "background",
  "host",
  "",
  1,
  null,
  "Standard",
  "blocking ",
  "complete",
  0,
  true,
  {},
  [],
];

/** A value of `iceGatheringCompletion` drawn by `rng`. */
function drawValue(rng: ReturnType<typeof seededRandom>): unknown {
  return rng.pick([
    () => rng.pick(VALID),
    () => undefined,
    () => rng.pick(INVALID),
    // 有効な値に似た任意の文字列
    () =>
      rng.pick(VALID).slice(0, rng.int(0, 8)) +
      rng.pick(["", "x", "-", " ", "S"]),
  ])();
}

const isValid = (value: unknown) =>
  value === undefined || (VALID as readonly unknown[]).includes(value);

const exercised = { rejected: 0, preset: 0, kept: 0, changed: 0 };

describe(
  "iceGatheringCompletion configuration property",
  propertyOptions(),
  () => {
    test.each(cases)(
      title(
        "不正な値だけが TypeError になり、有効な値・preset・未指定の規則で mode が決まる",
      ),
      ({ seed }) => {
        // Arrange: seed が選ぶ compatibility と初期値
        const rng = seededRandom(seed);
        const compatibility = rng.pick([undefined, "standard"] as const);
        const initial = drawValue(rng);
        const create = () =>
          new RTCPeerConnection({
            compatibility,
            iceGatheringCompletion: initial as never,
          });

        // Act / Assert G1: 不正な値だけが constructor で TypeError になる
        if (!isValid(initial)) {
          exercised.rejected++;
          expect(create).toThrow(TypeError);
          return;
        }
        const pc = create();
        try {
          let mode =
            initial ?? (compatibility === "standard" ? "standard" : "blocking");
          if (initial === undefined && compatibility === "standard") {
            exercised.preset++;
          }
          expect(pc.getConfiguration().iceGatheringCompletion).toBe(mode);

          // Act / Assert G2: setConfiguration の列で、不正な値は TypeError で mode を保ち、
          // undefined は mode を保ち、有効な値は mode を変える
          for (let step = 0; step < steps; step++) {
            const value = drawValue(rng);
            const apply = () =>
              pc.setConfiguration({ iceGatheringCompletion: value as never });
            if (!isValid(value)) {
              exercised.rejected++;
              expect(apply).toThrow(TypeError);
            } else if (value === undefined) {
              exercised.kept++;
              apply();
            } else {
              exercised.changed++;
              apply();
              mode = value as string;
            }
            expect(pc.getConfiguration().iceGatheringCompletion).toBe(mode);
          }
        } finally {
          void pc.close();
        }
      },
    );

    test.each(INVALID.slice(0, 5).map((value) => [value]))(
      "fixed: an invalid value %j is a TypeError in the constructor and in setConfiguration()",
      (value) => {
        // Arrange: 既定の peer
        const pc = new RTCPeerConnection();
        try {
          // Act / Assert: 不正な値は constructor でも setConfiguration でも TypeError で、mode は既定のまま
          expect(() =>
            pc.setConfiguration({ iceGatheringCompletion: value as never }),
          ).toThrow(TypeError);
          expect(
            () =>
              new RTCPeerConnection({ iceGatheringCompletion: value as never }),
          ).toThrow(TypeError);
          expect(pc.getConfiguration().iceGatheringCompletion).toBe("blocking");
        } finally {
          void pc.close();
        }
      },
    );

    test.skipIf(seedSelected)(
      "seeds drew rejected values, the preset, kept and changed modes",
      () => {
        // Assert: 拒否・preset・保持・変更のそれぞれを調べた
        expect(exercised.rejected).toBeGreaterThan(0);
        expect(exercised.preset).toBeGreaterThan(0);
        expect(exercised.kept).toBeGreaterThan(0);
        expect(exercised.changed).toBeGreaterThan(0);
      },
    );
  },
);
