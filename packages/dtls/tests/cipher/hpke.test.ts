import { describe, expect, test } from "vitest";

import { HybridNamedGroup } from "../../src/cipher/const";
import {
  HPKE_ENC_LENGTH,
  HPKE_PUBLIC_KEY_LENGTH,
  HpkeRecipientKey,
  hpkeEncapsulate,
} from "../../src/cipher/hpke";
import { withBadModulus, withZeroX25519 } from "../hybrid13";
import { hpkePrivateKeyFromSeed } from "../pqAuth13";
import vector from "./hpkeVector.json";

const hex = (value: string) => Buffer.from(value, "hex");
const INFO = Buffer.from("info");
const CONTEXT = Buffer.from("context");

describe("HPKE MLKEM768-X25519 / HKDF-SHA256 (export only)", () => {
  test("draft-ietf-hpke-pq test vector: decapsulation and exports match", () => {
    // Arrange: 草案のベクタ（32 byte の seed から秘密鍵を作る）
    const key = new HpkeRecipientKey({
      group: HybridNamedGroup.X25519MLKEM768,
      keyExchange: hex(vector.pkRm),
      ...hpkePrivateKeyFromSeed(hex(vector.skRm)),
    });

    // Act: enc を復号し、ベクタの各 context で export する（ベクタの AEAD は ChaCha20Poly1305）
    const exporter = key.open(
      hex(vector.enc),
      hex(vector.info),
      vector.aead_id,
    );
    const exported = vector.exports.map((e) =>
      exporter.export(hex(e.exporter_context), e.L).toString("hex"),
    );

    // Assert: すべての exported_value が一致する
    expect(vector.exports.length).toBeGreaterThan(0);
    expect(exported).toEqual(vector.exports.map((e) => e.exported_value));
  });

  test("sender and recipient export the same secrets; context and info separate them", () => {
    // Arrange: 受信側の鍵を 2 つ用意する（一致と不一致の確認用）
    const keys = [new HpkeRecipientKey(), new HpkeRecipientKey()];

    // Act: 同じ info と、異なる info で開く
    const same = hpkeEncapsulate(keys[0].publicKey, INFO);
    const other = hpkeEncapsulate(keys[1].publicKey, INFO);
    const opened = keys[0].open(same.enc, INFO);
    const wrongInfo = keys[1].open(other.enc, Buffer.from("other"));

    // Assert: 長さは草案どおりで、同じ info・context だけが一致する
    expect(keys[0].publicKey.length).toBe(HPKE_PUBLIC_KEY_LENGTH);
    expect(same.enc.length).toBe(HPKE_ENC_LENGTH);
    const secret = same.exporter.export(CONTEXT, 56);
    expect(opened.export(CONTEXT, 56)).toEqual(secret);
    expect(opened.export(Buffer.from("context2"), 56)).not.toEqual(secret);
    expect(wrongInfo.export(CONTEXT, 56)).not.toEqual(
      other.exporter.export(CONTEXT, 56),
    );
  });

  test("the private key is dropped by the first open", () => {
    // Arrange: 受信側の鍵と、それに対する正しい enc
    const key = new HpkeRecipientKey();
    const { enc } = hpkeEncapsulate(key.publicKey, INFO);

    // Act: 1 回目の open
    const exporter = key.open(enc, INFO);

    // Assert: 2 回目は使えず、破棄した exporter も使えない
    expect(() => key.open(enc, INFO)).toThrow(/already used/);
    exporter.destroy();
    expect(() => exporter.export(CONTEXT, 32)).toThrow(/destroyed/);
  });

  test.each([
    ["a truncated key", (k: Buffer) => k.subarray(1)],
    ["an encapsulation key failing the modulus check", withBadModulus],
    ["a low-order X25519 point", withZeroX25519],
  ])("encapsulation rejects %s", (_name, mutate) => {
    // Arrange: 正しい公開鍵（各行で 1 箇所だけ壊す）
    const { publicKey } = new HpkeRecipientKey();

    // Act / Assert: 不正な公開鍵には encapsulate しない
    expect(() => hpkeEncapsulate(mutate(publicKey), INFO)).toThrow();
  });

  test("a wrong-length enc throws and still drops the private key", () => {
    // Arrange: 受信側の鍵と、それに対する正しい enc
    const key = new HpkeRecipientKey();
    const { enc } = hpkeEncapsulate(key.publicKey, INFO);

    // Act / Assert: 長さ違いは例外になり、その後に正しい enc も開けない
    expect(() => key.open(enc.subarray(1), INFO)).toThrow();
    expect(() => key.open(enc, INFO)).toThrow(/already used/);
  });
});
