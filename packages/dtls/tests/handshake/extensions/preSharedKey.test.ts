import { describe, expect, test } from "vitest";

import {
  OfferedPsks,
  PSK_DHE_KE_MODE,
  parsePskKeyExchangeModes,
  pskKeyExchangeModesExtension,
} from "../../../src/handshake/extensions/preSharedKey";

const valid = () => OfferedPsks.forExternalPsk(Buffer.from("id"));

/** Malformed input is in `tests/pbt/preSharedKey/preSharedKeyProperty.test.ts`. */
describe("pre_shared_key / psk_key_exchange_modes codec (RFC 8446 §4.2.9, §4.2.11)", () => {
  test("one external PSK is encoded as RFC 8446 lays it out", () => {
    // Act: identity 1 つの拡張を直列化する
    const psks = valid();
    const data = psks.serializeData();

    // Assert: identities<2> { identity<2>, age(4) = 0 } と binders<2> { binder<1> }
    expect(data.toString("hex")).toBe(
      `0008${"0002"}${"6964"}00000000${"0021"}20${"00".repeat(32)}`,
    );
    expect(psks.bindersLength).toBe(35);
    expect(OfferedPsks.fromData(data)).toEqual(psks);
    expect(psks.extension.type).toBe(41);
  });

  test("psk_key_exchange_modes offers psk_dhe_ke only", () => {
    // Act: ClientHello に載せる拡張を作る
    const { type, data } = pskKeyExchangeModesExtension();

    // Assert: 鍵交換なしの psk_ke は提示しない
    expect(type).toBe(45);
    expect(parsePskKeyExchangeModes(data)).toEqual([PSK_DHE_KE_MODE]);
  });
});
