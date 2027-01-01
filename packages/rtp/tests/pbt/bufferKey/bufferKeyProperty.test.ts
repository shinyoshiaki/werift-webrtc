import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";

import { RtpHeader } from "../../../src/rtp/rtp";
import { nodeSrtpAes } from "../../../src/srtp/cipher/nodeAes";
import type { SrtpAesProvider } from "../../../src/srtp/cipher/provider";
import {
  ProtectionProfileAeadAes128Gcm,
  ProtectionProfileAes128CmHmacSha1_80,
} from "../../../src/srtp/const";
import { Context } from "../../../src/srtp/context/context";

/**
 * SRTP without key objects property: with a `crypto` that has no
 * `createSecretKey` (the browser polyfill `crypto-browserify`), the AES
 * provider keeps the Buffer key, and for random profiles, master keys,
 * payload lengths and re-keys every SRTP / SRTCP packet is byte for byte the
 * one the `KeyObject` path makes, and each path decrypts the other's packets.
 *
 * CI runs `WERIFT_RTP_BUFFER_KEY_SEEDS` (default 60) seeds from
 * `WERIFT_RTP_BUFFER_KEY_SEED` (default 1), `WERIFT_RTP_BUFFER_KEY_STEPS`
 * (default 8) packets each. A failing title prints the replay environment.
 */
const bytes = (random: SeededRandom, n: number) =>
  Buffer.from(Array.from({ length: n }, () => random.int(0, 256)));

describe(
  "SRTP without crypto.createSecretKey (property)",
  propertyOptions(),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_RTP_BUFFER_KEY",
      { seeds: 60, steps: 8 },
    );
    const coverage = { gcm: 0, ctr: 0, rekeys: 0, emptyPayloads: 0 };
    let bufferAes: SrtpAesProvider;

    beforeAll(async () => {
      // Arrange: createSecretKey のない crypto で nodeAes を読み込み直す
      vi.doMock("crypto", async (importOriginal) => ({
        ...(await importOriginal<typeof import("crypto")>()),
        createSecretKey: undefined,
      }));
      vi.resetModules();
      // hoist-imports-allow: evaluated again after the mock above
      const reloaded = await import("../../../src/srtp/cipher/nodeAes");
      bufferAes = reloaded.nodeSrtpAes;
    });
    afterAll(() => {
      vi.doUnmock("crypto");
      vi.resetModules();
    });

    test("the key handle is the Buffer itself only without createSecretKey", () => {
      // Arrange
      const key = Buffer.alloc(16, 1);

      // Act: 両方の provider で鍵を取り込む
      const withoutKeyObject = bufferAes.importKey(key);
      const withKeyObject = nodeSrtpAes.importKey(key);

      // Assert: 2 つの経路が実際に別の鍵の形を使っている
      expect(withoutKeyObject).toBe(key);
      expect(withKeyObject).not.toBe(key);
    });

    test.each(cases)(
      title("makes and opens the same packets as the KeyObject path"),
      ({ seed }) => {
        // Arrange: 乱数の profile と鍵で、2 つの経路の Context を作る
        const random = seededRandom(seed);
        const gcm = random.chance(0.5);
        const profile = gcm
          ? ProtectionProfileAeadAes128Gcm
          : ProtectionProfileAes128CmHmacSha1_80;
        if (gcm) coverage.gcm++;
        else coverage.ctr++;
        const create = () => {
          const key = bytes(random, 16);
          const salt = bytes(random, gcm ? 12 : 14);
          return [nodeSrtpAes, bufferAes].map(
            (aes) => new Context(key, salt, profile, aes).cipher,
          );
        };
        let [native, browser] = create();

        for (let step = 0; step < steps; step++) {
          const at = `${replay(seed)} step=${step}`;
          if (step > 0 && random.chance(0.3)) {
            // Act: 鍵を更新する
            [native, browser] = create();
            coverage.rekeys++;
          }
          const payload = bytes(
            random,
            random.chance(0.2) ? 0 : random.int(1, 1200),
          );
          if (payload.length === 0) coverage.emptyPayloads++;
          const header = new RtpHeader({
            sequenceNumber: random.int(0, 0x10000),
            ssrc: random.int(0, 0x100000000),
            timestamp: random.int(0, 0x100000000),
            payloadType: 96,
          });
          const roc = random.int(0, 0x10000);
          const rtcp = bytes(random, 8 + 4 * random.int(1, 20));
          rtcp[0] = 0x80;
          rtcp[1] = 200;
          rtcp.writeUInt16BE(rtcp.length / 4 - 1, 2);
          const index = random.int(0, 0x7fffffff);

          // Act: 両方の経路で暗号化し、相手の経路で復号する
          const rtp = native.encryptRtp(header, payload, roc);
          const browserRtp = browser.encryptRtp(header, payload, roc);
          const srtcp = native.encryptRTCP(rtcp, index);
          const browserSrtcp = browser.encryptRTCP(rtcp, index);

          // Assert: 暗号文が一致し、どちらの経路でも元に戻る
          expect(browserRtp, at).toEqual(rtp);
          expect(browserSrtcp, at).toEqual(srtcp);
          for (const cipher of [native, browser]) {
            expect(cipher.decryptRtp(rtp, roc)[0].subarray(12), at).toEqual(
              payload,
            );
            expect(cipher.decryptRTCP(srtcp)[0], at).toEqual(rtcp);
          }
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds exercise both profiles, re-keys and empty payloads",
      () => {
        // Assert: 既定シードで各経路が少なくとも 1 回検査されている
        for (const [name, count] of Object.entries(coverage)) {
          expect(count, name).toBeGreaterThan(0);
        }
      },
    );
  },
);
