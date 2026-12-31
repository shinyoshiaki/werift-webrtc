import { describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { CipherSuite } from "../../../src/cipher/const";
import {
  type CipherHeader,
  SessionType,
  type SessionTypes,
} from "../../../src/cipher/suites/abstract";
import type AEADCipher from "../../../src/cipher/suites/aead";
import { ContentType } from "../../../src/record/const";
import {
  createEpochProtection,
  decryptRecord,
  encryptRecord,
} from "../../../src/record/v1_3/record";
import { initializedDtls12Cipher } from "../../utils";

const cryptoCount = vi.hoisted(() => ({ createSecretKey: 0 }));
vi.mock("crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("crypto")>();
  return {
    ...actual,
    createSecretKey: (...args: Parameters<typeof actual.createSecretKey>) => {
      cryptoCount.createSecretKey++;
      return actual.createSecretKey(...args);
    },
  };
});

/**
 * DTLS key-generation cache property: for random record counts and key
 * replacements (DTLS 1.2 `init()` / write-key reassignment and DTLS 1.3
 * KeyUpdate-style `writeKeys` replacement), each cipher imports its Buffer
 * keys into `createSecretKey()` objects once per key generation, not per
 * record, and records after the replacement open only with the new keys.
 *
 * CI runs `WERIFT_DTLS_KEY_CACHE_SEEDS` (default 80) seeds from
 * `WERIFT_DTLS_KEY_CACHE_SEED` (default 1), `WERIFT_DTLS_KEY_CACHE_STEPS`
 * (default 8) key generations per seed, up to `WERIFT_DTLS_KEY_CACHE_RECORDS`
 * (default 3) records each. A failing title prints the replay environment.
 */

const bytes = (random: SeededRandom, n: number) =>
  Buffer.from(Array.from({ length: n }, () => random.int(0, 256)));

const secretsOf = (random: SeededRandom) => ({
  masterSecret: bytes(random, 48),
  serverRandom: bytes(random, 32),
  clientRandom: bytes(random, 32),
});

const headerOf = (random: SeededRandom): CipherHeader => ({
  type: ContentType.applicationData,
  version: 0xfefd,
  epoch: 1,
  sequenceNumber: random.int(0, 1_000_000),
});

const opens = (
  cipher: AEADCipher,
  record: Buffer,
  header: CipherHeader,
  type: SessionTypes,
) => {
  try {
    return cipher.decrypt(type, record, header).toString();
  } catch {
    return "fails";
  }
};

describe("DTLS key-generation cache (property)", propertyOptions(), () => {
  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_DTLS_KEY_CACHE",
    { seeds: 80, steps: 8 },
  );
  const records = Number(process.env.WERIFT_DTLS_KEY_CACHE_RECORDS ?? 3);
  const coverage = {
    gcm12: 0,
    chacha12: 0,
    tls13: 0,
    generations: 0,
    recordsChecked: 0,
  };

  test.each(cases)(
    title(
      "turns each key generation into key objects once and never reuses old ones",
    ),
    ({ seed }) => {
      // Arrange: DTLS 1.2 (AES-GCM / ChaCha20) または DTLS 1.3 を乱数で選ぶ
      const random = seededRandom(seed);
      const mode = random.pick(["gcm12", "chacha12", "tls13"] as const);

      if (mode === "tls13") {
        const writer = createEpochProtection(3);
        const makeKeys = () => ({
          key: bytes(random, 16),
          iv: bytes(random, 12),
          snKey: bytes(random, 16),
        });
        let previousReader:
          | ReturnType<typeof createEpochProtection>
          | undefined;
        for (let generation = 0; generation < steps; generation++) {
          const at = `${replay(seed)} mode=${mode} generation=${generation}`;
          const writeKeys = makeKeys();
          writer.writeKeys = writeKeys;
          const before = cryptoCount.createSecretKey;
          const count = random.int(1, records + 1);
          const sent: { record: Buffer; content: string }[] = [];

          // Act: 同じ鍵世代で複数レコードを暗号化する
          for (let i = 0; i < count; i++) {
            const content = `gen-${generation}-${i}`;
            const headerRecord = encryptRecord(
              Buffer.from(content),
              ContentType.applicationData,
              writer,
            );
            sent.push({ record: headerRecord, content });
          }
          // Assert: 鍵オブジェクトはその世代の最初のレコードで 2 個だけ作られる
          expect(
            cryptoCount.createSecretKey - before,
            `${at} key object imports`,
          ).toBe(2);
          const beforeSame = cryptoCount.createSecretKey;
          encryptRecord(
            Buffer.from("same-key-set"),
            ContentType.applicationData,
            writer,
          );
          expect(
            cryptoCount.createSecretKey - beforeSame,
            `${at} same key set reuses objects`,
          ).toBe(0);
          coverage.generations++;
          coverage.tls13++;

          // Act: 現在の鍵で復号し、前の世代の鍵では復号できないことを確かめる
          const reader = createEpochProtection(3);
          reader.readKeys = writeKeys;
          for (const { record, content } of sent) {
            const opened = decryptRecord(record, () => reader);
            expect(opened?.content.toString(), at).toBe(content);
            coverage.recordsChecked++;
            if (previousReader) {
              expect(
                () => decryptRecord(record, () => previousReader!),
                `${at} old keys must fail`,
              ).toThrow();
            }
          }
          previousReader = reader;
        }
        return;
      }

      // Arrange: DTLS 1.2 の選択した cipher suite と乱数の master secret
      const suite =
        mode === "gcm12"
          ? CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195
          : CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392;
      let currentSecrets = secretsOf(random);
      const sender = initializedDtls12Cipher(
        suite,
        currentSecrets,
      ) as AEADCipher;
      let previousReceiver: AEADCipher | undefined;

      for (let generation = 0; generation < steps; generation++) {
        const at = `${replay(seed)} mode=${mode} generation=${generation}`;
        if (generation > 0) currentSecrets = secretsOf(random);
        // Act: init() で鍵を差し替える（ピア再起動相当）
        sender.init(
          currentSecrets.masterSecret,
          currentSecrets.serverRandom,
          currentSecrets.clientRandom,
        );
        const before = cryptoCount.createSecretKey;
        const count = random.int(1, records + 1);
        const sent: {
          record: Buffer;
          header: CipherHeader;
          content: string;
          fromClient: boolean;
        }[] = [];
        for (let i = 0; i < count; i++) {
          const fromClient = i % 2 === 0;
          const header = headerOf(random);
          const content = `gen-${generation}-${i}`;
          const record = sender.encrypt(
            fromClient ? SessionType.CLIENT : SessionType.SERVER,
            Buffer.from(content),
            header,
          );
          sent.push({ record, header, content, fromClient });
        }
        // Assert: その世代で使った方向の数だけキーを変換する（1 方向 1 回）
        const directions = new Set(sent.map((s) => s.fromClient));
        expect(
          cryptoCount.createSecretKey - before,
          `${at} key object imports`,
        ).toBe(directions.size);
        const beforeMore = cryptoCount.createSecretKey;
        const extraHeader = headerOf(random);
        sender.encrypt(
          sent[0].fromClient ? SessionType.CLIENT : SessionType.SERVER,
          Buffer.from("more"),
          extraHeader,
        );
        expect(
          cryptoCount.createSecretKey - beforeMore,
          `${at} repeated records reuse objects`,
        ).toBe(0);
        if (mode === "gcm12") coverage.gcm12++;
        else coverage.chacha12++;
        coverage.generations++;

        // Assert: 新しい鍵で開け、前の世代の鍵では開けない
        const receiver = initializedDtls12Cipher(
          suite,
          currentSecrets,
        ) as AEADCipher;
        for (const { record, header, content, fromClient } of sent) {
          const peerType = fromClient ? SessionType.SERVER : SessionType.CLIENT;
          expect(opens(receiver, record, header, peerType), at).toBe(content);
          coverage.recordsChecked++;
          if (previousReceiver) {
            expect(
              opens(previousReceiver, record, header, peerType),
              `${at} old keys must fail`,
            ).toBe("fails");
          }
        }
        // Act: 書き込み鍵を直接入れ替える経路も世代として数える
        if (generation === 0) {
          const replacement = initializedDtls12Cipher(
            suite,
            secretsOf(random),
          ) as AEADCipher;
          sender.clientWriteKey = replacement.clientWriteKey;
          sender.clientNonce = Buffer.from(replacement.clientNonce!);
          const beforeSwap = cryptoCount.createSecretKey;
          sender.encrypt(
            SessionType.CLIENT,
            Buffer.from("swapped"),
            headerOf(random),
          );
          expect(
            cryptoCount.createSecretKey - beforeSwap,
            `${at} direct key assignment re-imports once`,
          ).toBe(1);
          coverage.generations++;
        }
        previousReceiver = receiver;
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds exercise DTLS 1.2 GCM / ChaCha20 and DTLS 1.3 with several generations",
    () => {
      // Assert: 既定シードで全モードと複数世代の鍵キャッシュが検査されている
      expect(coverage.gcm12).toBeGreaterThan(0);
      expect(coverage.chacha12).toBeGreaterThan(0);
      expect(coverage.tls13).toBeGreaterThan(0);
      expect(coverage.generations).toBeGreaterThan(0);
      expect(coverage.recordsChecked).toBeGreaterThan(0);
    },
  );
});
