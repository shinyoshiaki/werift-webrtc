import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  HPKE_ENC_LENGTH,
  HPKE_PUBLIC_KEY_LENGTH,
  HpkeRecipientKey,
  hpkeEncapsulate,
} from "../../../src/cipher/hpke";
import { withBadModulus, withZeroX25519 } from "../../hybrid13";

/**
 * HPKE MLKEM768-X25519 / HKDF-SHA256, export only (`src/cipher/hpke.ts`), for
 * random `info`, exporter contexts and lengths:
 * - both sides export the same secret exactly when `info`, context, length and
 *   `enc` are the same; a changed bit of any of them gives another secret;
 * - the private key opens one `enc`, also when that throws, and a destroyed
 *   exporter exports nothing;
 * - a malformed public key or `enc` is rejected.
 *
 * The draft's test vector is in `tests/cipher/hpke.test.ts`. CI runs
 * `WERIFT_DTLS_HPKE_SEEDS` (default 100) seeds from `WERIFT_DTLS_HPKE_SEED`
 * (default 1).
 */
describe("HPKE export-only exchange (property)", propertyOptions(), () => {
  const { cases, title } = propertySeeds("WERIFT_DTLS_HPKE", { seeds: 100 });

  test.each(cases)(
    title("only the same info, context and enc export the same secret, once"),
    ({ seed }) => {
      // Arrange: 乱数の info・context・長さと、1 bit だけ変える関数
      const random = seededRandom(seed);
      const bytes = (min: number, max: number) =>
        Buffer.from(
          Array.from({ length: random.int(min, max) }, () =>
            random.int(0, 256),
          ),
        );
      const flipBit = (value: Buffer) => {
        const copy = Buffer.from(value);
        copy[random.int(0, copy.length)] ^= 1 << random.int(0, 8);
        return copy;
      };
      const info = bytes(1, 80);
      const context = bytes(1, 80);
      // 短い出力は偶然一致し得るため、16 byte 以上を比べる
      const length = random.int(16, 200);
      const key = new HpkeRecipientKey();

      // Act: 同じ info で封入し、開く
      const { enc, exporter } = hpkeEncapsulate(key.publicKey, info);
      const opened = key.open(enc, info);
      const secret = exporter.export(context, length);

      // Assert: 長さは草案どおりで、両側の鍵素材が一致する
      expect(key.publicKey.length).toBe(HPKE_PUBLIC_KEY_LENGTH);
      expect(enc.length).toBe(HPKE_ENC_LENGTH);
      expect(secret.length).toBe(length);
      expect(opened.export(context, length)).toEqual(secret);

      // Assert: context か長さが違えば、別の鍵素材になる
      expect(opened.export(flipBit(context), length)).not.toEqual(secret);
      expect(
        opened.export(context, length + 1).subarray(0, length),
      ).not.toEqual(secret);

      // Assert: 秘密鍵は 1 回だけ使え、破棄した exporter は使えない
      expect(() => key.open(enc, info)).toThrow(/already used/);
      opened.destroy();
      expect(() => opened.export(context, length)).toThrow(/destroyed/);

      // Act / Assert: info か enc の 1 bit の違いは、別の鍵素材か例外になる
      for (const changed of ["info", "enc"] as const) {
        const other = new HpkeRecipientKey();
        const sent = hpkeEncapsulate(other.publicKey, info);
        let received: Buffer | undefined;
        try {
          received = other
            .open(
              changed === "enc" ? flipBit(sent.enc) : sent.enc,
              changed === "info" ? flipBit(info) : info,
            )
            .export(context, length);
        } catch (error) {
          // X25519 側の改変だけは、低位数の点として拒否され得る
          expect(changed, String(error)).toBe("enc");
        }
        expect(received).not.toEqual(sent.exporter.export(context, length));
      }

      // Act / Assert: 長さの違う enc は例外になり、秘密鍵も破棄される
      const unused = new HpkeRecipientKey();
      const valid = hpkeEncapsulate(unused.publicKey, info).enc;
      const wrongLength = random.chance(0.5)
        ? valid.subarray(random.int(1, valid.length))
        : Buffer.concat([valid, bytes(1, 8)]);
      expect(() => unused.open(wrongLength, info)).toThrow();
      expect(() => unused.open(valid, info)).toThrow(/already used/);

      // Act / Assert: 長さ・modulus・X25519 の点が不正な公開鍵には封入しない
      const { publicKey } = new HpkeRecipientKey();
      for (const malformed of [
        publicKey.subarray(random.int(1, publicKey.length)),
        Buffer.concat([publicKey, bytes(1, 8)]),
        withBadModulus(publicKey),
        withZeroX25519(publicKey),
      ]) {
        expect(() => hpkeEncapsulate(malformed, info)).toThrow();
      }
    },
  );
});
