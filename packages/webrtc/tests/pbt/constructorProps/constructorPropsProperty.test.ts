import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  RTCRtcpFeedback,
  RTCRtcpParameters,
  RTCRtpCodecParameters,
  RTCRtpCodingParameters,
  RTCRtpHeaderExtensionParameters,
  RTCRtpRtxParameters,
  RTCRtpSimulcastParameters,
} from "../../../src/media/parameters";
import {
  type AnyConstructor,
  objectAssignBaseline,
  randomConstructorProps,
} from "./generator";

/**
 * WebRTC parameter constructors keep the old `Object.assign` semantics: only
 * declared own enumerable fields are copied (inherited / non-enumerable
 * fields ignored, explicit own enumerable undefined assigned).
 *
 * CI runs `WERIFT_WEBRTC_CONSTRUCTOR_PROPS_SEEDS` (default 20) seeds of
 * `WERIFT_WEBRTC_CONSTRUCTOR_PROPS_STEPS` (default 25) props.
 */
describe("WebRTC parameter constructor props", propertyOptions(), () => {
  const { cases, steps, replay, title, seedSelected } = propertySeeds(
    "WERIFT_WEBRTC_CONSTRUCTOR_PROPS",
    { seeds: 20, steps: 25 },
  );
  const stats: Record<string, number> = {};
  const constructors: AnyConstructor[] = [
    RTCRtpCodecParameters,
    RTCRtpHeaderExtensionParameters,
    RTCRtcpParameters,
    RTCRtcpFeedback,
    RTCRtpRtxParameters,
    RTCRtpCodingParameters,
    RTCRtpSimulcastParameters,
  ];

  test.each(cases)(
    title(
      "each parameter constructor matches Object.assign for own / inherited / enumerable / non-enumerable props",
    ),
    ({ seed }) => {
      // Arrange: seed ごとにパラメータクラスと props を生成する
      const random = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        const Ctor = constructors[(step + seed) % constructors.length];
        const declaredKeys = Object.keys(new Ctor({} as never));
        const props = randomConstructorProps(random, declaredKeys, stats);

        // Act: 新しいコンストラクタと旧 Object.assign 相当で作る
        const actual = new Ctor(props as never) as unknown as Record<
          string,
          unknown
        >;
        const expected = objectAssignBaseline(Ctor, props);

        // Assert: 宣言フィールドが旧 Object.assign と一致する
        for (const key of declaredKeys) {
          expect(
            actual[key],
            `${Ctor.name}.${key} ${replay(seed)} step ${step}`,
          ).toEqual(expected[key]);
        }
      }
    },
  );

  test.skipIf(seedSelected)(
    "the generator exercised all property modes",
    () => {
      // Assert: 各プロパティモードが生成された
      expect(stats.ownEnumerable ?? 0).toBeGreaterThan(0);
      expect(stats.ownNonEnumerable ?? 0).toBeGreaterThan(0);
      expect(stats.inheritedEnumerable ?? 0).toBeGreaterThan(0);
      expect(stats.inheritedNonEnumerable ?? 0).toBeGreaterThan(0);
      expect(stats.absent ?? 0).toBeGreaterThan(0);
    },
  );
});
