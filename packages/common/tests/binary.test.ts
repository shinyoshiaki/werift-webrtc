import {
  bufferArrayXor,
  paddingBits,
  paddingByte,
  random16,
  random32,
} from "../src";

describe("binary", () => {
  test("bufferArrayXor", () => {
    const xored = bufferArrayXor([
      Buffer.from([0, 0, 1, 1, 1, 0, 1, 1]),
      Buffer.from([0, 1, 0, 1, 0, 0, 1, 1]),
      Buffer.from([0, 0, 1, 1, 0, 1, 0, 0]),
    ]);
    expect(xored.equals(Buffer.from([0, 1, 0, 1, 1, 1, 0, 0]))).toBeTruthy();
  });

  test("big-endian uint16/uint32 max value read/write", () => {
    // Arrange
    const u16 = Buffer.allocUnsafe(2);
    const u32 = Buffer.allocUnsafe(4);

    // Act: 16/32 bit 最大値を big-endian で書き込む
    u16.writeUInt16BE(0xffff, 0);
    u32.writeUInt32BE(0xffffffff, 0);

    // Assert: 同じ最大値が読めること
    expect(u16.readUInt16BE(0)).toBe(0xffff);
    expect(u32.readUInt32BE(0)).toBe(0xffffffff);
  });

  test("random16/random32 return values in unsigned range", () => {
    // Act
    const r16 = random16();
    const r32 = random32();

    // Assert: 符号なし 16/32 bit 範囲に収まること
    expect(r16).toBeGreaterThanOrEqual(0);
    expect(r16).toBeLessThanOrEqual(0xffff);
    expect(r32).toBeGreaterThanOrEqual(0);
    expect(r32).toBeLessThanOrEqual(0xffffffff);
  });

  test.each([
    { bits: 0, expected: "00000000" },
    { bits: 1, expected: "00000001" },
    { bits: 0x5a, expected: "01011010" },
    { bits: 0xff, expected: "11111111" },
  ])("paddingByte($bits) is 8 binary digits", ({ bits, expected }) => {
    // Act: 1 バイトの値を 2 進数の文字列にする
    const text = paddingByte(bits);

    // Assert: 先頭を 0 で埋めた 8 桁になる
    expect(text).toBe(expected);
  });

  test.each([
    { bits: 0, length: 1, expected: "0" },
    { bits: 5, length: 7, expected: "0000101" },
    { bits: 0x7f, length: 7, expected: "1111111" },
    { bits: 1, length: 16, expected: "0000000000000001" },
  ])(
    "paddingBits($bits, $length) is left-padded",
    ({ bits, length, expected }) => {
      // Act: 指定した桁数の 2 進数の文字列にする
      const text = paddingBits(bits, length);

      // Assert: 先頭を 0 で埋めた指定桁数になる
      expect(text).toBe(expected);
    },
  );

  test("paddingByte / paddingBits return wider values unpadded instead of throwing", () => {
    // Act: 指定桁数より桁の多い値を渡す (以前の実装は RangeError を投げていた)
    const byte = paddingByte(0x100);
    const bits = paddingBits(0b1010, 2);

    // Assert: 切り詰めず、桁の多い 2 進数をそのまま返す
    expect(byte).toBe("100000000");
    expect(bits).toBe("1010");
  });
});
