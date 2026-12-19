import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  useAV1,
  useAV1X,
  useG722,
  useH264,
  useOPUS,
  usePCMA,
  usePCMU,
  useVP8,
  useVP9,
} from "../../../src/media/codec";
import { CODEC_HELPERS, drawCodecHelperInput } from "./generator";

/**
 * `use*` codec helpers for any helper, optional props object and direction a
 * seed draws: without props the codec keeps its default SDP name / clock rate
 * and `direction: "all"` (both send and receive); a props object overrides
 * payload type, fmtp, channels, RTCP feedback and direction as given.
 *
 * CI runs `WERIFT_CODEC_HELPERS_SEEDS` (default 12) seeds from
 * `WERIFT_CODEC_HELPERS_SEED` (default 1), `WERIFT_CODEC_HELPERS_STEPS`
 * (default 30) draws each. Pure, so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_CODEC_HELPERS",
  { seeds: 12, steps: 30 },
);

const factories: Record<string, typeof useH264> = {
  useH264,
  useVP8,
  useVP9,
  useAV1,
  useAV1X,
  useOPUS,
  usePCMU,
  usePCMA,
  useG722,
};

const exercised = {
  helpers: new Set<string>(),
  directions: new Set<string>(),
  withProps: 0,
  defaults: 0,
};

describe("codec helpers property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "use* は既定の名前・clockRate・direction: all を持ち、props の指定で上書きできる",
    ),
    ({ seed }) => {
      const rng = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange: ヘルパーと、props を渡すかどうかの入力を引く。
        const input = drawCodecHelperInput(rng);
        const factory = factories[input.helper.name];
        exercised.helpers.add(input.helper.name);

        // Act: props なし、または指定した props で codec を作る。
        const codec = input.withProps ? factory(input.props) : factory();

        // Assert: 既定の名前・clockRate と、direction は両方向 ("all") になる。
        expect(codec.mimeType.toLowerCase()).toBe(
          input.helper.mimeType.toLowerCase(),
        );
        expect(codec.clockRate).toBe(input.helper.clockRate);
        if (!input.withProps) {
          // Assert: 引数なしは送受信両方に適用される。
          expect(codec.direction).toBe("all");
          exercised.directions.add(codec.direction);
          exercised.defaults++;
        } else {
          // Assert: 渡した props がそのまま反映される。
          expect(codec.payloadType).toBe(input.props.payloadType);
          expect(codec.parameters).toBe(input.props.parameters);
          expect(codec.channels).toBe(input.props.channels);
          expect(codec.direction).toBe(input.props.direction);
          expect(codec.rtcpFeedback).toEqual(input.props.rtcpFeedback);
          exercised.directions.add(codec.direction);
          exercised.withProps++;
        }
      }
    },
  );

  test.skipIf(seedSelected)(
    "seeds exercised every helper and every direction, with and without props",
    () => {
      // Assert: 全ヘルパー・全方向・props あり / なしの分岐を踏んだ。
      expect([...exercised.helpers].sort()).toEqual(
        CODEC_HELPERS.map((helper) => helper.name).sort(),
      );
      expect([...exercised.directions].sort()).toEqual(
        ["all", "recvonly", "sendonly", "sendrecv"].sort(),
      );
      expect(exercised.withProps).toBeGreaterThan(0);
      expect(exercised.defaults).toBeGreaterThan(0);
    },
  );
});
