import { describe, expect, test } from "vitest";

import { HybridNamedGroup } from "../../src/cipher/const";
import { HpkeRecipientKey } from "../../src/cipher/hpke";
import { hpkePrivateKeyFromSeed } from "../pqAuth13";
import vector from "./hpkeVector.json";

const hex = (value: string) => Buffer.from(value, "hex");

/** The properties are in `tests/pbt/hpke/hpkeProperty.test.ts`. */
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
});
