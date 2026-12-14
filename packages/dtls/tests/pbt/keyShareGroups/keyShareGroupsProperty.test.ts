import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import type { Dtls13NamedGroups } from "../../../src/cipher/const";
import {
  assertDtls13KeyShareGroups,
  DEFAULT_DTLS13_NAMED_GROUPS,
  initialKeyShareGroups,
} from "../../../src/cipher/tls13/keyExchange";
import { P256, X25519, X25519MLKEM768 } from "../../hybrid13";

/**
 * DTLS 1.3 first-ClientHello key share property: for random `namedGroups`
 * (any order of X25519MLKEM768, X25519, P-256, or the default) and random
 * `keyShareGroups` (0–4 groups, repeats and any order), on a runtime with or
 * without ML-KEM,
 * - `assertDtls13KeyShareGroups` accepts exactly a non-empty subsequence of
 *   `namedGroups` in its order (RFC 8446 §4.2.8) whose hybrid group the
 *   runtime supports, and names the first violation otherwise;
 * - `initialKeyShareGroups` returns `keyShareGroups` when given; otherwise the
 *   first group, except that a leading hybrid group followed by a classic one
 *   sends only the first classic group. The result is always accepted.
 *
 * CI runs `WERIFT_DTLS_KEY_SHARE_GROUPS_SEEDS` (default 200) seeds from
 * `WERIFT_DTLS_KEY_SHARE_GROUPS_SEED` (default 1),
 * `WERIFT_DTLS_KEY_SHARE_GROUPS_STEPS` (default 20) cases each. A failing
 * title prints the replay environment.
 */
describe("DTLS 1.3 key share groups (property)", propertyOptions(), () => {
  const { cases, seedSelected, steps, title } = propertySeeds(
    "WERIFT_DTLS_KEY_SHARE_GROUPS",
    { seeds: 200, steps: 20 },
  );
  const pool: Dtls13NamedGroups[] = [X25519MLKEM768, X25519, P256];
  const hex = (g: number) => `0x${g.toString(16)}`;
  const outcomes = new Map<string, number>();

  /** The first rule `keyShareGroups` breaks, in the order they are checked. */
  const violation = (
    shares: readonly number[],
    named: readonly number[],
    supported: boolean,
  ): { kind: string; error: RegExp } | undefined => {
    if (shares.length === 0) {
      return { kind: "empty", error: /keyShareGroups: empty/ };
    }
    let previous = -1;
    for (const [i, group] of shares.entries()) {
      if (shares.indexOf(group) < i) {
        return {
          kind: "duplicate",
          error: new RegExp(
            `keyShareGroups: duplicate named group ${hex(group)}`,
          ),
        };
      }
      const index = named.indexOf(group);
      if (index < 0) {
        return {
          kind: "not in namedGroups",
          error: new RegExp(
            `keyShareGroups: ${hex(group)} is not in namedGroups`,
          ),
        };
      }
      if (index < previous) {
        return {
          kind: "out of order",
          error: new RegExp(`keyShareGroups: ${hex(group)} comes before`),
        };
      }
      previous = index;
    }
    if (shares.includes(X25519MLKEM768) && !supported) {
      return {
        kind: "no ML-KEM",
        error: /X25519MLKEM768 \(0x11ec\) needs ML-KEM-768/,
      };
    }
    return undefined;
  };

  test.each(cases)(
    title(
      "keyShareGroups is accepted iff it is a supported subsequence of namedGroups in order; the default first shares follow the hybrid rule",
    ),
    ({ seed }) => {
      const random = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange: namedGroups（並びは任意、または既定）と keyShareGroups（重複・任意の順）
        const named = random.chance(0.2)
          ? undefined
          : pool
              .filter(() => random.chance(0.7))
              .sort(() => random.next() - 0.5);
        const effective = named?.length ? named : DEFAULT_DTLS13_NAMED_GROUPS;
        const shares = Array.from({ length: random.int(0, 5) }, () =>
          random.pick(pool),
        );
        const supported = random.chance(0.8);
        const expected = violation(shares, effective, supported);
        const context = JSON.stringify({ named, shares, supported });

        // Act / Assert: 部分列で順序どおり・実行環境が対応しているときだけ通り、最初の違反を示す
        const check = () =>
          assertDtls13KeyShareGroups(
            shares,
            named?.length ? named : undefined,
            () => supported,
          );
        if (expected) {
          expect(check, context).toThrow(expected.error);
        } else {
          expect(check, context).not.toThrow();
        }
        const kind = expected?.kind ?? "accepted";
        outcomes.set(kind, (outcomes.get(kind) ?? 0) + 1);

        // Act: 最初の ClientHello の share を決める
        const given = expected ? undefined : shares;
        const first = initialKeyShareGroups(effective, given);

        // Assert: 指定があればその値、なければ先頭（hybrid が先頭なら続く最初の従来グループ）
        const [head] = effective;
        const classic = effective.find((g) => g !== X25519MLKEM768);
        expect(first, context).toEqual(
          given ??
            (head === X25519MLKEM768 && classic !== undefined
              ? [classic]
              : [head]),
        );
        expect(
          violation(first, effective, true),
          `${context} default ${JSON.stringify(first)}`,
        ).toBeUndefined();
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds accepted lists and hit every kind of violation",
    () => {
      // Assert: 受理と 5 種類の違反がすべて起きた
      expect([...outcomes.keys()].sort()).toEqual(
        [
          "accepted",
          "duplicate",
          "empty",
          "no ML-KEM",
          "not in namedGroups",
          "out of order",
        ].sort(),
      );
    },
  );
});
