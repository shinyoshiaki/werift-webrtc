import { describe, expect, test } from "vitest";
import { HybridNamedGroup, NamedCurveAlgorithm } from "../../../../dtls/src";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { dtlsSpedKeyShareGroups } from "../../../src/transport/dtls-types";

/**
 * SPED first-ClientHello key share property (`dtlsSpedKeyShareGroups`): for
 * every key exchange mode and random remote `a=ice-options` lists (0–4
 * tokens from SPED's `sped` / `googspedv1` / `goog-sped-v1`, other known
 * options, near misses and random strings),
 * - `"hybrid-preferred"` with a SPED token anywhere in the list sends the
 *   hybrid and the X25519 share, in the namedGroups order;
 * - every other case keeps the DTLS default (undefined).
 *
 * CI runs `WERIFT_SPED_KEY_SHARE_SEEDS` (default 200) seeds from
 * `WERIFT_SPED_KEY_SHARE_SEED` (default 1), `WERIFT_SPED_KEY_SHARE_STEPS`
 * (default 20) cases each. A failing title prints the replay environment.
 */
describe(
  "SPED first ClientHello key shares (property)",
  propertyOptions(),
  () => {
    const { cases, seedSelected, steps, title } = propertySeeds(
      "WERIFT_SPED_KEY_SHARE",
      { seeds: 200, steps: 20 },
    );
    const spedTokens = ["sped", "googspedv1", "goog-sped-v1"];
    const otherTokens = [
      "trickle",
      "renomination",
      "ice2",
      "SPED",
      "sped2",
      "goog-sped",
    ];
    const modes = [
      "hybrid-preferred",
      "hybrid-required",
      "classic",
      undefined,
    ] as const;
    const coverage = new Map<string, number>();

    test.each(cases)(
      title(
        "hybrid-preferred sends both shares iff the remote advertises SPED; every other case keeps the default",
      ),
      ({ seed }) => {
        const random = seededRandom(seed);
        for (let step = 0; step < steps; step++) {
          // Arrange: 鍵交換のモードと、相手の a=ice-options（SPED のトークン・ほかの値・似た文字列）
          const mode = random.pick(modes);
          const options = Array.from({ length: random.int(0, 5) }, () =>
            random.chance(0.3)
              ? random.pick(spedTokens)
              : random.chance(0.8)
                ? random.pick(otherTokens)
                : random.next().toString(36).slice(2, 8),
          );
          const advertised = options.some((o) => spedTokens.includes(o));

          // Act: SPED で最初の ClientHello に載せる share を決める
          const groups = dtlsSpedKeyShareGroups(mode, options);

          // Assert: hybrid-preferred で SPED が広告されたときだけ 2 share、それ以外は既定
          const context = JSON.stringify({ mode, options });
          if (mode === "hybrid-preferred" && advertised) {
            expect(groups, context).toEqual([
              HybridNamedGroup.X25519MLKEM768,
              NamedCurveAlgorithm.x25519_29,
            ]);
          } else {
            expect(groups, context).toBeUndefined();
          }
          const key = `${mode}:${advertised}`;
          coverage.set(key, (coverage.get(key) ?? 0) + 1);
          for (const token of options.filter((o) => spedTokens.includes(o))) {
            coverage.set(token, (coverage.get(token) ?? 0) + 1);
          }
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds covered every mode with and without a SPED advertisement and every SPED token",
      () => {
        // Assert: 4 モード × 広告の有無と、3 種類の SPED トークンがすべて出た
        for (const mode of modes) {
          for (const advertised of [true, false]) {
            expect(
              coverage.get(`${mode}:${advertised}`),
              `${mode}:${advertised}`,
            ).toBeGreaterThan(0);
          }
        }
        for (const token of spedTokens) {
          expect(coverage.get(token), token).toBeGreaterThan(0);
        }
      },
    );
  },
);
