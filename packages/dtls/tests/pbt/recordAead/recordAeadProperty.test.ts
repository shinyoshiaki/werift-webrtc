import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { CipherSuiteList } from "../../../src/cipher/const";
import {
  type CipherHeader,
  SessionType,
} from "../../../src/cipher/suites/abstract";
import { AeadNonceScheme } from "../../../src/cipher/suites/aead";
import { DTLS12_RECORD_EXPANSION } from "../../../src/record/builder";
import { ContentType } from "../../../src/record/const";
import { initializedDtls12Cipher } from "../../utils";

/**
 * DTLS 1.2 record protection property, for every suite of `CipherSuiteList`
 * (AES-128-GCM, RFC 5288; ChaCha20-Poly1305, RFC 7905): with keys derived
 * from random secrets, a record of a random plaintext, content type, epoch
 * and sequence number decrypts back to the plaintext on the peer and is
 * exactly `DTLS12_RECORD_EXPANSION[suite]` bytes longer, also when the
 * plaintext is a plain Uint8Array; flipping one bit of
 * the record, changing one authenticated header field (type, version, epoch,
 * sequence number) or truncating the record below the expansion fails to
 * decrypt; and a ChaCha20-Poly1305 cipher never modifies its write_IV.
 *
 * CI runs `WERIFT_DTLS_RECORD_AEAD_SEEDS` (default 200) seeds from
 * `WERIFT_DTLS_RECORD_AEAD_SEED` (default 1), `WERIFT_DTLS_RECORD_AEAD_STEPS`
 * (default 20) records each. A failing title prints the replay environment.
 */
describe(
  "DTLS 1.2 AEAD record protection (property)",
  propertyOptions(),
  () => {
    const { cases, seedSelected, steps, title } = propertySeeds(
      "WERIFT_DTLS_RECORD_AEAD",
      { seeds: 200, steps: 20 },
    );
    const tampers = ["bit", "type", "version", "epoch", "seq", "truncate"];
    const coverage = {
      suites: new Set<number>(),
      tampers: new Set<string>(),
      empty: 0,
    };

    test.each(cases)(
      title(
        "records round-trip with the suite's expansion, any tampering fails, the ChaCha write_IV never changes",
      ),
      ({ seed }) => {
        // Arrange: suite と鍵導出の入力を乱択し、両端の cipher を作る
        const random = seededRandom(seed);
        const bytes = (n: number) =>
          Buffer.from(Array.from({ length: n }, () => random.int(0, 256)));
        const suite = random.pick(CipherSuiteList);
        const masterSecret = bytes(48);
        const serverRandom = bytes(32);
        const clientRandom = bytes(32);
        const secrets = { masterSecret, serverRandom, clientRandom };
        const sender = initializedDtls12Cipher(suite, secrets);
        const receiver = initializedDtls12Cipher(suite, secrets);
        const xor = sender.nonceScheme === AeadNonceScheme.xor;
        const ivs = [sender.clientNonce!, sender.serverNonce!].map((b) =>
          Buffer.from(b),
        );
        coverage.suites.add(suite);

        for (let step = 0; step < steps; step++) {
          const fromClient = random.chance(0.5);
          const [tx, rx] = fromClient
            ? [SessionType.CLIENT, SessionType.SERVER]
            : [SessionType.SERVER, SessionType.CLIENT];
          const header: CipherHeader = {
            type: random.pick([
              ContentType.applicationData,
              ContentType.handshake,
              ContentType.alert,
            ]),
            version: 0xfefd,
            epoch: random.int(1, 0x10000),
            sequenceNumber: random.pick([
              () => random.int(0, 1000),
              () => 2 ** 48 - 1 - random.int(0, 1000),
              () => random.int(0, 2 ** 32) * 2 ** 16 + random.int(0, 0x10000),
            ])(),
          };
          const plaintext = bytes(random.pick([0, random.int(1, 300)]));
          if (plaintext.length === 0) coverage.empty++;

          // Act: 暗号化して相手側で復号する
          const record = sender.encrypt(tx, plaintext, header);
          // Act: 同じ平文を、Buffer ではない Uint8Array（JavaScript の呼び出し）で暗号化する
          const recordOfUint8Array = sender.encrypt(
            tx,
            new Uint8Array(plaintext) as Buffer,
            header,
          );

          // Assert: 平文に戻り、長さは suite の増分だけ増える
          expect(record.length).toBe(
            plaintext.length + DTLS12_RECORD_EXPANSION[suite]!,
          );
          expect(receiver.decrypt(rx, record, header)).toEqual(plaintext);
          // Assert: Uint8Array の平文も、Buffer と同じ record になる
          expect(recordOfUint8Array).toEqual(record);

          // Act: record または認証される header の 1 か所を改ざんする
          const tamper = random.pick(tampers);
          coverage.tampers.add(tamper);
          let tamperedRecord = Buffer.from(record);
          const tamperedHeader = { ...header };
          if (tamper === "bit") {
            const i = random.int(0, record.length);
            tamperedRecord[i] ^= 1 << random.int(0, 8);
          } else if (tamper === "type") {
            tamperedHeader.type = header.type ^ (1 << random.int(0, 8));
          } else if (tamper === "version") {
            tamperedHeader.version = header.version ^ (1 << random.int(0, 16));
          } else if (tamper === "epoch") {
            tamperedHeader.epoch = header.epoch ^ (1 << random.int(0, 16));
          } else if (tamper === "seq") {
            tamperedHeader.sequenceNumber =
              // 48 bit の番号の 1 bit を反転する（Number の ^ は 32 bit なので BigInt）
              Number(
                BigInt(header.sequenceNumber) ^
                  (1n << BigInt(random.int(0, 48))),
              );
          } else {
            tamperedRecord = record.subarray(
              0,
              random.int(0, DTLS12_RECORD_EXPANSION[suite]!),
            );
          }

          // Assert: 改ざんした record は復号できない
          expect(() =>
            receiver.decrypt(rx, tamperedRecord, tamperedHeader),
          ).toThrow();
        }

        // Assert: ChaCha の write_IV は送受信で変わらない（nonce は毎回新しいバッファ）
        if (xor) {
          expect([sender.clientNonce, sender.serverNonce]).toEqual(ivs);
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds exercised every DTLS 1.2 suite, every tampering and an empty plaintext",
      () => {
        // Assert: 各 suite・各改ざん・空の平文が少なくとも 1 回は検査された
        expect([...coverage.suites].sort()).toEqual(
          [...CipherSuiteList].sort(),
        );
        expect([...coverage.tampers].sort()).toEqual([...tampers].sort());
        expect(coverage.empty).toBeGreaterThan(0);
      },
    );
  },
);
