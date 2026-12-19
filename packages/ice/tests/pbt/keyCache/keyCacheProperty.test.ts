import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { StunKeyCache } from "../../../src/internal/stunKeyCache";
import { classes, methods } from "../../../src/stun/const";
import {
  Message,
  parseMessage,
  type StunIntegrityKey,
} from "../../../src/stun/message";

/**
 * STUN credential key-cache property: for random password sequences
 * (including ICE-restart-like password changes) and repeated lookups, the
 * cache returns the same prepared `StunIntegrityKey` for a password that is
 * still cached, rebuilds one after eviction (cache size 4), keeps its bytes
 * equal to the password, and signing/verifying with the returned key matches
 * the raw password key — after a credential change the old password never
 * verifies new messages and the new key never verifies old messages.
 *
 * CI runs `WERIFT_ICE_KEY_CACHE_SEEDS` (default 80) seeds from
 * `WERIFT_ICE_KEY_CACHE_SEED` (default 1), `WERIFT_ICE_KEY_CACHE_STEPS`
 * (default 20) operations each. A failing title prints the replay environment.
 */

const passwordOf = (random: SeededRandom) => {
  const length = random.int(1, 30);
  let text = "";
  for (let i = 0; i < length; i++) {
    text += String.fromCharCode(random.int(33, 127));
  }
  return text;
};

const signedRequest = (key: StunIntegrityKey) =>
  new Message(methods.BINDING, classes.REQUEST)
    .setAttribute("USERNAME", "remote:local")
    .addMessageIntegrity(key)
    .addFingerprint().bytes;

describe(
  "STUN key cache across credential changes (property)",
  propertyOptions(),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_ICE_KEY_CACHE",
      { seeds: 80, steps: 20 },
    );
    const coverage = {
      cacheHits: 0,
      evictions: 0,
      credentialChanges: 0,
      verified: 0,
    };

    test.each(cases)(
      title(
        "reuses prepared keys per credential, rebuilds evicted ones and signs/verifies after changes",
      ),
      ({ seed }) => {
        // Arrange: 4 件の LRU モデルと空のキャッシュ
        const random = seededRandom(seed);
        const cache = new StunKeyCache();
        const order: string[] = [];
        const objects = new Map<string, StunIntegrityKey>();
        const recentPasswords: string[] = [];
        const sign = (
          key: StunIntegrityKey,
          password: string,
          at: string,
          previous?: { password: string; bytes: Buffer; key: StunIntegrityKey },
        ) => {
          const bytes = signedRequest(key);
          // Assert: 現在のパスワードの生キーでもキャッシュ鍵でも検証できる
          expect(
            parseMessage(bytes, Buffer.from(password, "utf8")),
            `${at} verify raw key`,
          ).toBeDefined();
          expect(
            parseMessage(bytes, key),
            `${at} verify cached key`,
          ).toBeDefined();
          coverage.verified++;
          if (previous) {
            if (previous.password !== password) {
              // Assert: 変更前の資格情報の署名は新しい鍵で通らない
              expect(
                parseMessage(previous.bytes, key),
                `${at} old signature with new key`,
              ).toBeUndefined();
              expect(
                parseMessage(bytes, previous.key),
                `${at} new signature with old key`,
              ).toBeUndefined();
              coverage.credentialChanges++;
            }
          }
          return { password, bytes, key };
        };

        let previous:
          | { password: string; bytes: Buffer; key: StunIntegrityKey }
          | undefined;

        for (let step = 0; step < steps; step++) {
          const at = `${replay(seed)} step=${step}`;
          const password =
            recentPasswords.length > 0 && random.chance(0.55)
              ? recentPasswords[random.int(0, recentPasswords.length)]
              : passwordOf(random);
          const wasCached = order.includes(password);
          const previousObject = objects.get(password);

          // Act: パスワードの鍵をキャッシュから引く
          const key = cache.get(password);

          // Assert: キャッシュ内なら同じ鍵、追い出されていれば新しいオブジェクト
          expect(key.bytes, at).toEqual(Buffer.from(password, "utf8"));
          if (wasCached) {
            coverage.cacheHits++;
            expect(key, `${at} cached identity`).toBe(previousObject);
            const index = order.indexOf(password);
            order.splice(index, 1);
            order.push(password);
          } else {
            if (previousObject) {
              expect(key, `${at} rebuilt identity`).not.toBe(previousObject);
            }
            objects.set(password, key);
            order.push(password);
            if (order.length > 4) {
              const evicted = order.shift()!;
              objects.delete(evicted);
              coverage.evictions++;
            }
          }
          if (!recentPasswords.includes(password)) {
            recentPasswords.push(password);
            if (recentPasswords.length > 6) recentPasswords.shift();
          }

          // Act: 鍵で署名・検証し、資格情報が変わったときは相互に通らないことを確かめる
          if (random.chance(0.5) || !previous) {
            previous = sign(key, password, at, previous);
          }
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds exercise cache hits, evictions, credential changes and verification",
      () => {
        // Assert: 既定シードでキャッシュの全経路が検査されている
        expect(coverage.cacheHits).toBeGreaterThan(0);
        expect(coverage.evictions).toBeGreaterThan(0);
        expect(coverage.credentialChanges).toBeGreaterThan(0);
        expect(coverage.verified).toBeGreaterThan(0);
      },
    );
  },
);
