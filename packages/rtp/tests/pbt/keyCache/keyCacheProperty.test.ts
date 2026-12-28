import { createHmac } from "crypto";
import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";

import { RtpHeader } from "../../../src/rtp/rtp";
import { CipherAesCtr } from "../../../src/srtp/cipher/ctr";
import { CipherAesGcm } from "../../../src/srtp/cipher/gcm";
import { nodeSrtpAes } from "../../../src/srtp/cipher/nodeAes";
import type {
  SrtpAesProvider,
  SrtpKeyHandle,
} from "../../../src/srtp/cipher/provider";
import { ProtectionProfileAes128CmHmacSha1_80 } from "../../../src/srtp/const";
import { Context } from "../../../src/srtp/context/context";

/**
 * SRTP key-generation cache property: for random re-key sequences (session
 * keys, and for AES-CTR the HMAC-SHA1 keys), each changed key slot is imported
 * once (`SrtpAesProvider.importKey`) on its next use, never again for later
 * packets of that generation, and every packet matches a fresh cipher using
 * the current keys (so an old key handle is never reused after a re-key).
 * An import that throws in the middle of a re-key leaves the cache on the
 * previous key: the packet fails, and the next use imports the new key (it
 * is counted once, when it succeeds) and matches a fresh cipher, never the
 * old handle. The deprecated `Context.generateSrtpAuthTag` path keeps the
 * same rule.
 *
 * CI runs `WERIFT_RTP_KEY_CACHE_SEEDS` (default 80) seeds from
 * `WERIFT_RTP_KEY_CACHE_SEED` (default 1), `WERIFT_RTP_KEY_CACHE_STEPS`
 * (default 12) re-key steps each. A failing title prints the replay
 * environment.
 */

const bytes = (random: SeededRandom, n: number) =>
  Buffer.from(Array.from({ length: n }, () => random.int(0, 256)));

/**
 * A provider that counts successful key imports and can be told to make the
 * next import(s) throw (an import failure in the middle of a re-key).
 */
function countingProvider() {
  let imports = 0;
  let failNext = 0;
  const provider: SrtpAesProvider = {
    importKey(key) {
      if (failNext > 0) {
        failNext--;
        throw new Error("injected importKey failure");
      }
      imports++;
      return nodeSrtpAes.importKey(key);
    },
    ecbEncryptBlock: (key, block) => nodeSrtpAes.ecbEncryptBlock(key, block),
    ctr: (key: SrtpKeyHandle, counter, data) =>
      nodeSrtpAes.ctr(key, counter, data),
    gcmSeal: (key, iv, aad, plaintext) =>
      nodeSrtpAes.gcmSeal(key, iv, aad, plaintext),
    gcmOpen: (key, iv, aad, ciphertext, tag) =>
      nodeSrtpAes.gcmOpen(key, iv, aad, ciphertext, tag),
    hmacSha1: (key, ...parts) => nodeSrtpAes.hmacSha1(key, ...parts),
  };
  return {
    provider,
    get imports() {
      return imports;
    },
    /** Make the next `count` importKey calls throw. */
    failImports(count: number) {
      failNext = count;
    },
    get pendingFailures() {
      return failNext;
    },
  };
}

const headerOf = (random: SeededRandom) =>
  new RtpHeader({
    sequenceNumber: random.int(1, 0x10000),
    ssrc: random.int(1, 0x100000000),
    payloadType: 96,
  });

const rtcpOf = (random: SeededRandom) => {
  const buf = Buffer.alloc(16 + 4 * random.int(0, 4));
  buf[0] = 0x80;
  buf[1] = 0xc8;
  buf.writeUInt16BE((buf.length >> 2) - 1, 2);
  buf.writeUInt32BE(random.int(1, 0x100000000), 4);
  for (let i = 8; i < buf.length; i++) buf[i] = random.int(0, 256);
  return buf;
};

describe("SRTP key-generation cache (property)", propertyOptions(), () => {
  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_RTP_KEY_CACHE",
    { seeds: 80, steps: 12 },
  );
  const coverage = {
    gcm: 0,
    ctr: 0,
    keyChanges: 0,
    packets: 0,
    importFailures: 0,
    contextImportFailures: 0,
  };

  test.each(cases)(
    title(
      "imports each changed key once and matches a fresh cipher after every re-key",
    ),
    ({ seed }) => {
      // Arrange: GCM か CTR を選び、乱数の鍵で暗号器とカウント付き provider を作る
      const random = seededRandom(seed);
      const gcm = random.chance(0.5);
      const counted = countingProvider();
      let srtpSessionKey = bytes(random, 16);
      let srtcpSessionKey = bytes(random, 16);
      let srtpAuthTag = bytes(random, 20);
      let srtcpAuthTag = bytes(random, 20);
      const salt = bytes(random, 14);

      const makeCipher = (provider: SrtpAesProvider) =>
        gcm
          ? new CipherAesGcm(
              srtpSessionKey,
              salt,
              srtcpSessionKey,
              salt,
              provider,
            )
          : new CipherAesCtr(
              srtpSessionKey,
              salt,
              srtcpSessionKey,
              salt,
              srtpAuthTag,
              srtcpAuthTag,
              provider,
            );
      const cipher = makeCipher(counted.provider);
      let expectedImports = gcm ? 2 : 4;
      const keySlots = gcm ? 2 : 4;
      const change = (slot: "srtp" | "srtcp" | "srtpAuth" | "srtcpAuth") => {
        const current =
          slot === "srtp"
            ? srtpSessionKey
            : slot === "srtcp"
              ? srtcpSessionKey
              : slot === "srtpAuth"
                ? srtpAuthTag
                : srtcpAuthTag;
        const next = bytes(random, current.length);
        if (slot === "srtp") {
          srtpSessionKey = next;
          cipher.srtpSessionKey = next;
        } else if (slot === "srtcp") {
          srtcpSessionKey = next;
          cipher.srtcpSessionKey = next;
        } else if (slot === "srtpAuth") {
          srtpAuthTag = next;
          (cipher as any).srtpSessionAuthTag = next;
        } else {
          srtcpAuthTag = next;
          (cipher as any).srtcpSessionAuthTag = next;
        }
        expectedImports++;
        coverage.keyChanges++;
      };

      const exercise = (at: string) => {
        // Act: 現在の鍵で RTP / RTCP を暗号化・復号し、新規 cipher と比べる
        const fresh = makeCipher(nodeSrtpAes);
        const header = headerOf(random);
        const payload = bytes(random, random.int(0, 120));
        const encrypted = cipher.encryptRtp(header, payload, 0);
        const freshEncrypted = fresh.encryptRtp(header, payload, 0);
        const [decrypted] = cipher.decryptRtp(encrypted, 0);
        const rtcp = rtcpOf(random);
        const index = random.int(1, 0x7fffffff);
        const encryptedRtcp = cipher.encryptRTCP(rtcp, index);
        const freshRtcp = fresh.encryptRTCP(rtcp, index);
        const [decryptedRtcp] = cipher.decryptRTCP(encryptedRtcp);

        // Assert: パケットは現在の鍵の新規 cipher と一致し、復号も戻る
        expect(encrypted, at).toEqual(freshEncrypted);
        expect(decrypted.subarray(12), at).toEqual(payload);
        expect(encryptedRtcp, at).toEqual(freshRtcp);
        expect(decryptedRtcp, at).toEqual(rtcp);
        coverage.packets += 2;
      };

      // Act: 初回の鍵世代を使う
      exercise(`${replay(seed)} generation=0 initial`);
      // Assert: 使った鍵スロットごとに 1 回だけ変換している
      expect(counted.imports).toBe(expectedImports);

      for (let step = 0; step < steps; step++) {
        const allSlots = (
          gcm
            ? (["srtp", "srtcp"] as const)
            : (["srtp", "srtcp", "srtpAuth", "srtcpAuth"] as const)
        ).slice();
        // Act: 乱数個のキースロットを差し替える（re-key）
        const replaceCount = random.int(1, keySlots);
        for (let i = 0; i < replaceCount; i++) {
          const index = random.int(0, allSlots.length);
          const [slot] = allSlots.splice(index, 1);
          change(slot);
        }
        if (random.chance(0.4)) {
          // Act: 新しい鍵の変換が途中で失敗する（1〜2 回）
          counted.failImports(random.int(1, 3));
          let failed = 0;
          while (counted.pendingFailures > 0) {
            const before = counted.pendingFailures;
            try {
              exercise(`${replay(seed)} step=${step} failing`);
            } catch (error) {
              // Assert: 失敗は注入した変換の失敗だけ
              expect(
                (error as Error).message,
                `${replay(seed)} step=${step}`,
              ).toBe("injected importKey failure");
              failed++;
            }
            // Every changed slot already imported: nothing left to fail.
            if (counted.pendingFailures === before) break;
          }
          counted.failImports(0);
          if (failed > 0) coverage.importFailures++;
        }
        exercise(`${replay(seed)} step=${step}`);

        // Assert: 変更したスロットの数だけ変換が増え（失敗した変換は数えない）、
        // 失敗後の再試行でも旧鍵のハンドルを使わず、その後のパケットでは増えない
        expect(counted.imports, `${replay(seed)} step=${step}`).toBe(
          expectedImports,
        );
        exercise(`${replay(seed)} step=${step} repeat`);
        expect(counted.imports, `${replay(seed)} step=${step} repeat`).toBe(
          expectedImports,
        );
      }
      if (gcm) coverage.gcm++;
      else coverage.ctr++;
    },
  );

  test.each(cases)(
    title(
      "Context.generateSrtpAuthTag never keeps the old HMAC key after a failed re-key import",
    ),
    ({ seed }) => {
      // Arrange: CTR の Context と、変換を失敗させられる provider
      const random = seededRandom(seed);
      const counted = countingProvider();
      const context = new Context(
        bytes(random, 16),
        bytes(random, 14),
        ProtectionProfileAes128CmHmacSha1_80,
        counted.provider,
      );
      const tagWith = (key: Buffer, buf: Buffer, roc: number) => {
        const rocRaw = Buffer.alloc(4);
        rocRaw.writeUInt32BE(roc);
        return createHmac("sha1", key)
          .update(buf)
          .update(rocRaw)
          .digest()
          .subarray(0, 10);
      };
      for (let step = 0; step < steps; step++) {
        const at = `${replay(seed)} step=${step}`;
        const buf = bytes(random, random.int(12, 80));
        const roc = random.int(0, 0x100000000);
        if (step > 0) {
          // Act: HMAC 鍵を差し替え、ときどき最初の変換を失敗させる
          context.srtpSessionAuthTag = bytes(random, 20);
          if (random.chance(0.5)) {
            counted.failImports(1);
            // Assert: 失敗した呼び出しは例外になる
            expect(() => context.generateSrtpAuthTag(buf, roc), at).toThrow(
              "injected importKey failure",
            );
            coverage.contextImportFailures++;
          }
        }
        // Act: 現在の鍵で認証タグを作る（失敗の後なら再試行）
        const tag = context.generateSrtpAuthTag(buf, roc);

        // Assert: 現在の鍵で計算したタグと一致する（旧鍵のハンドルを使わない）
        expect(tag, at).toEqual(tagWith(context.srtpSessionAuthTag, buf, roc));
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds exercise both profiles, re-keys, import failures (also on the Context path) and repeated packets",
    () => {
      // Assert: 既定シードで GCM / CTR と re-key・反復パケットが検査されている
      expect(coverage.gcm).toBeGreaterThan(0);
      expect(coverage.ctr).toBeGreaterThan(0);
      expect(coverage.keyChanges).toBeGreaterThan(0);
      expect(coverage.packets).toBeGreaterThan(0);
      expect(coverage.importFailures).toBeGreaterThan(0);
      expect(coverage.contextImportFailures).toBeGreaterThan(0);
    },
  );
});
