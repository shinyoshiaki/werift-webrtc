import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { EllipticCurves } from "../../../src/handshake/extensions/ellipticCurves";
import { RenegotiationIndication } from "../../../src/handshake/extensions/renegotiationIndication";
import { Signature } from "../../../src/handshake/extensions/signature";
import { UseSRTP } from "../../../src/handshake/extensions/useSrtp";
import {
  type AnyConstructor,
  objectAssignBaseline,
  randomConstructorProps,
} from "./generator";

/**
 * DTLS extension constructors keep the old `Object.assign` semantics: only
 * declared own enumerable fields are copied (inherited / non-enumerable
 * fields ignored, explicit own enumerable undefined assigned).
 *
 * CI runs `WERIFT_DTLS_CONSTRUCTOR_PROPS_SEEDS` (default 20) seeds of
 * `WERIFT_DTLS_CONSTRUCTOR_PROPS_STEPS` (default 25) props.
 */
describe("DTLS extension constructor props", propertyOptions(), () => {
  const { cases, steps, replay, title, seedSelected } = propertySeeds(
    "WERIFT_DTLS_CONSTRUCTOR_PROPS",
    { seeds: 20, steps: 25 },
  );
  const stats: Record<string, number> = {};
  const constructors: AnyConstructor[] = [
    EllipticCurves,
    RenegotiationIndication,
    Signature,
    UseSRTP,
  ];

  test.each(cases)(
    title(
      "each extension constructor matches Object.assign for own / inherited / enumerable / non-enumerable props",
    ),
    ({ seed }) => {
      // Arrange: seed ごとに拡張クラスと props を生成する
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
