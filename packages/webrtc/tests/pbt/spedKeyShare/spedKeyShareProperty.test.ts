import { describe, expect, test } from "vitest";
import { HybridNamedGroup, NamedCurveAlgorithm } from "../../../../dtls/src";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  dtlsDirectKeyShareGroups,
  dtlsSpedKeyShareGroups,
} from "../../../src/transport/dtls-types";

/**
 * First-ClientHello key share property of the DTLS client
 * (`dtlsSpedKeyShareGroups` over SPED, `dtlsDirectKeyShareGroups` on direct
 * DTLS): for every key exchange mode, `hybridKeyShares` value and random
 * remote `a=ice-options` lists (0–4 tokens from SPED's `sped` / `googspedv1`
 * / `goog-sped-v1`, other known options, near misses and random strings),
 * - `"hybrid-preferred"` sends the hybrid and the X25519 share, in the
 *   namedGroups order, when `hybridKeyShares` is `"hybrid-and-x25519"` (both
 *   paths) or, over SPED, when a SPED token is anywhere in the list;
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
    const keyShareChoices = ["auto", "hybrid-and-x25519", undefined] as const;
    const coverage = new Map<string, number>();

    test.each(cases)(
      title(
        "hybrid-preferred sends both shares iff hybridKeyShares asks for them or SPED is advertised over SPED; every other case keeps the default",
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
          const hybridKeyShares = random.pick(keyShareChoices);

          // Act: SPED と direct DTLS で、最初の ClientHello に載せる share を決める
          const sped = dtlsSpedKeyShareGroups(mode, options, hybridKeyShares);
          const direct = dtlsDirectKeyShareGroups(mode, hybridKeyShares);

          // Assert: hybrid-preferred で "hybrid-and-x25519" なら両方の経路で 2 share、
          // SPED の経路は SPED が広告されたときも 2 share、それ以外は既定
          const context = JSON.stringify({ mode, options, hybridKeyShares });
          const both = [
            HybridNamedGroup.X25519MLKEM768,
            NamedCurveAlgorithm.x25519_29,
          ];
          const asked =
            mode === "hybrid-preferred" &&
            hybridKeyShares === "hybrid-and-x25519";
          if (asked || (mode === "hybrid-preferred" && advertised)) {
            expect(sped, context).toEqual(both);
          } else {
            expect(sped, context).toBeUndefined();
          }
          if (asked) expect(direct, context).toEqual(both);
          else expect(direct, context).toBeUndefined();
          coverage.set(
            `${mode}:${hybridKeyShares}`,
            (coverage.get(`${mode}:${hybridKeyShares}`) ?? 0) + 1,
          );
          const key = `${mode}:${advertised}`;
          coverage.set(key, (coverage.get(key) ?? 0) + 1);
          for (const token of options.filter((o) => spedTokens.includes(o))) {
            coverage.set(token, (coverage.get(token) ?? 0) + 1);
          }
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds covered every mode with and without a SPED advertisement, every SPED token and every hybridKeyShares value",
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
        // Assert: 4 モード × hybridKeyShares の 3 値もすべて出た
        for (const mode of modes) {
          for (const choice of keyShareChoices) {
            expect(
              coverage.get(`${mode}:${choice}`),
              `${mode}:${choice}`,
            ).toBeGreaterThan(0);
          }
        }
      },
    );
  },
);
