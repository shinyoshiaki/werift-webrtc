import { describe, expect, test } from "vitest";

import {
  OfferedPsks,
  PSK_DHE_KE_MODE,
  parsePskKeyExchangeModes,
  parseSelectedPsk,
  pskKeyExchangeModesExtension,
  selectedPskExtension,
} from "../../../src/handshake/extensions/preSharedKey";

const valid = () => OfferedPsks.forExternalPsk(Buffer.from("id"));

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

  test.each([
    ["empty", ""],
    ["no modes", "00"],
    ["longer than the vector", "010101"],
    ["shorter than the vector", "0201"],
  ])(
    "psk_key_exchange_modes: malformed vectors are rejected (%s)",
    (_n, hex) => {
      // Act / Assert: 長さの合わない一覧は例外になる
      expect(() => parsePskKeyExchangeModes(Buffer.from(hex, "hex"))).toThrow();
    },
  );

  const binder = `20${"00".repeat(32)}`;
  test.each([
    ["empty", ""],
    ["identities truncated", "0010"],
    ["identity of length 0", `000600000000000000${"21"}${binder}`],
    ["identity past the vector", `0008${"0003"}696400000000${"0021"}${binder}`],
    ["no identities", `0000${"0021"}${binder}`],
    ["no binders", "000800026964000000000000"],
    [
      "two binders for one identity",
      `0008000269640000000000${"42"}${binder}${binder}`,
    ],
    [
      "binder under 32 bytes",
      `00080002696400000000${"0020"}1f${"00".repeat(31)}`,
    ],
    ["trailing bytes", `00080002696400000000${"0021"}${binder}00`],
  ])("OfferedPsks: malformed vectors are rejected (%s)", (_name, hex) => {
    // Act / Assert: 壊れた一覧は、この拡張のエラーとして拒否する
    expect(() => OfferedPsks.fromData(Buffer.from(hex, "hex"))).toThrow(
      /pre_shared_key/,
    );
  });

  test("selected_identity is exactly two bytes", () => {
    // Act / Assert: 2 byte は往復し、前後の長さは拒否する
    expect(parseSelectedPsk(selectedPskExtension(3).data)).toBe(3);
    expect(() => parseSelectedPsk(Buffer.alloc(1))).toThrow();
    expect(() => parseSelectedPsk(Buffer.alloc(3))).toThrow();
  });
});
