import { crc32 as zlibCrc32 } from "node:zlib";
import { crc32, crc32c } from "../src";
import { createCrcVectors } from "./utils";

describe("crc", () => {
  test("crc32 / crc32c match the catalogue check values", () => {
    // Arrange
    const { check, crc32Check, crc32cCheck } = createCrcVectors();

    // Act: 文字列と Buffer の両方の経路で計算する
    const results = {
      crc32String: crc32(check),
      crc32Buffer: crc32(Buffer.from(check)),
      crc32cString: crc32c(check),
      crc32cBuffer: crc32c(Buffer.from(check)),
    };

    // Assert: CRC カタログの check 値と一致する
    expect(results).toEqual({
      crc32String: crc32Check,
      crc32Buffer: crc32Check,
      crc32cString: crc32cCheck,
      crc32cBuffer: crc32cCheck,
    });
  });

  test("slice-by-16 path and seeds match zlib", () => {
    // Arrange
    const { bytes, crc32cBytes } = createCrcVectors();

    // Act: 16 バイト以上の入力と、分割して seed で継続した計算
    const whole = crc32(bytes);
    const continued = crc32(bytes.subarray(100), crc32(bytes.subarray(0, 100)));

    // Assert: zlib.crc32 と一致し、crc32c は変更前の値のまま
    expect(whole).toBe(zlibCrc32(bytes));
    expect(continued).toBe(whole);
    expect(crc32c(bytes)).toBe(crc32cBytes);
  });

  test("seed continues across buffers shorter than 16 bytes", () => {
    // Arrange: 16 バイト未満の分割（パケットのチェックサム欄を 0 として読む形）
    const bytes = Buffer.from("0123456789abcdefghijklmnopqrstuv");
    const head = bytes.subarray(0, 8);
    const zero = Buffer.alloc(4);
    const tail = bytes.subarray(12);

    // Act: 分割した各部分を seed で継続して計算する
    const split = crc32c(tail, crc32c(zero, crc32c(head)));

    // Assert: 連結した入力の CRC32c と一致する
    expect(split).toBe(crc32c(Buffer.concat([head, zero, tail])));
  });

  test("string input is hashed as UTF-8", () => {
    // Arrange
    const { unicode } = createCrcVectors();

    // Act: 非 ASCII 文字を含む文字列を計算する
    const fromString = crc32(unicode);

    // Assert: UTF-8 にした Buffer の結果と一致する
    expect(fromString).toBe(zlibCrc32(Buffer.from(unicode, "utf8")));
  });
});
