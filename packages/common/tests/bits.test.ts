import { describe, expect, test } from "vitest";
import { getBit } from "../src/bits";

/** The definition: the bits of the byte written out, most significant first. */
const fromText = (byte: number, startIndex: number, length: number) =>
  Number.parseInt(
    byte
      .toString(2)
      .padStart(8, "0")
      .slice(startIndex, startIndex + length),
    2,
  );

describe("getBit", () => {
  test("全バイト・全範囲で、2 進表記から切り出した値と一致する", () => {
    // Arrange
    const mismatches: number[][] = [];
    for (let byte = 0; byte < 256; byte++) {
      for (let start = 0; start < 8; start++) {
        // 終わりが 8 を超える範囲は、バイトの終わりまでになる
        for (let length = 1; length <= 9; length++) {
          // Act: バイトの start 番目から length ビットを読む
          const actual = getBit(byte, start, length);
          if (actual !== fromText(byte, start, length)) {
            mismatches.push([byte, start, length, actual]);
          }
        }
      }
    }
    // Assert: 食い違いがなく、長さを省くと 1 ビットになる
    expect(mismatches).toEqual([]);
    expect(getBit(0x40, 1)).toBe(1);
  });

  test("バイトでない値は例外にする", () => {
    // Arrange: 途中で切れた payload の外を読んだ値と、範囲外の値
    const invalid = [Buffer.alloc(0)[0], 256, -1, Number.NaN];
    // Act / Assert: どの値も、誤った数を返さずに例外になる
    for (const value of invalid) {
      expect(() => getBit(value, 0)).toThrow(RangeError);
    }
  });

  test("バイトの外から始まる範囲は例外にする", () => {
    // Act / Assert: 8 以上・負・NaN の開始位置では、値を返さない
    for (const start of [8, 9, 40, -1, Number.NaN]) {
      expect(() => getBit(0xff, start)).toThrow(RangeError);
      expect(() => getBit(0xff, start, 4)).toThrow(RangeError);
    }
  });
});
