import { describe, expect, test } from "vitest";

import { propertyOptions, seededRandom } from "../../../../pbt/src";
import {
  drawHybridHandshakeScenario,
  GROUP_VARIANTS,
  HYBRID_MTUS,
} from "./generator";

/**
 * The seed → (variant, client mtu, server mtu) choice of the hybrid handshake
 * property is deterministic (impairment is the only random part), so any 25
 * consecutive seeds must cover every pair of the three choices; checked from
 * the default first seed and from another starting point. Pure, so it runs
 * without retry.
 */
const scenarios = (from: number, count: number) =>
  Array.from({ length: count }, (_, n) =>
    drawHybridHandshakeScenario(seededRandom(from + n), from + n),
  );

const PAIRS = {
  "(variant, client mtu)": (s: ReturnType<typeof scenarios>[number]) =>
    `${s.variant}/${s.clientMtu}`,
  "(variant, server mtu)": (s: ReturnType<typeof scenarios>[number]) =>
    `${s.variant}/${s.serverMtu}`,
  "(client mtu, server mtu)": (s: ReturnType<typeof scenarios>[number]) =>
    `${s.clientMtu}/${s.serverMtu}`,
} as const;

describe(
  "hybrid handshake property generator: seed coverage",
  propertyOptions(),
  () => {
    const variants = Object.keys(GROUP_VARIANTS).length;
    const mtus = HYBRID_MTUS.length;

    test.each(
      [1, 38].flatMap((from) =>
        Object.keys(PAIRS).map((pair) => [from, pair] as const),
      ),
    )("consecutive 25 seeds from seed %i cover every %s pair", (from, pair) => {
      // Act: seed from..from+24 のシナリオを引き、組を集める
      const seen = new Set(scenarios(from, 25).map(PAIRS[pair]));

      // Assert: 25 seed で 5 × 5 = 25 組がすべて出る
      expect(seen.size).toBe(
        pair === "(client mtu, server mtu)" ? mtus * mtus : variants * mtus,
      );
    });

    test.each([1, 38])(
      "consecutive 8 seeds from seed %i cover every variant, both address validations and every client / server mtu",
      (from) => {
        // Act: seed from..from+7 のシナリオを引く
        const drawn = scenarios(from, 8);

        // Assert: 既定の 8 seed のカバレッジ検査に必要な値がすべて出る
        expect(new Set(drawn.map((s) => s.variant)).size).toBe(variants);
        expect(new Set(drawn.map((s) => s.addressValidation)).size).toBe(2);
        expect(new Set(drawn.map((s) => s.clientMtu)).size).toBe(mtus);
        expect(new Set(drawn.map((s) => s.serverMtu)).size).toBe(mtus);
      },
    );
  },
);
