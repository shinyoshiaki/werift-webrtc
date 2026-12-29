import { isIPv4 as nodeIsIPv4, isIPv6 as nodeIsIPv6 } from "node:net";
import { isIPv4, isIPv6 } from "../src";

describe("ip", () => {
  test("matches node:net on boundary addresses", () => {
    // Arrange: zone ID・IPv4 埋め込み・:: の省略・先頭 0・範囲外を含む境界例
    const cases: [string, boolean, boolean][] = [
      ["192.0.2.1", true, false],
      ["0.0.0.0", true, false],
      ["255.255.255.255", true, false],
      ["256.0.0.1", false, false],
      ["01.2.3.4", false, false],
      ["1.2.3", false, false],
      ["::", false, true],
      ["::1", false, true],
      ["2001:db8::1", false, true],
      ["2001:DB8::1", false, true],
      ["::ffff:192.0.2.1", false, true],
      ["::ffff:01.2.3.4", false, false],
      ["fe80::1%eth0", false, true],
      ["fe80::1%", false, false],
      ["1:2:3:4:5:6:7:8", false, true],
      ["1:2:3:4:5:6:7", false, false],
      ["2001:db8:::", false, false],
    ];

    for (const [address, v4, v6] of cases) {
      // Act: 純粋な判定と node:net の判定を比べる
      const actualV4 = isIPv4(address);
      const actualV6 = isIPv6(address);

      // Assert: どちらも node:net と一致し、期待値どおりになる
      expect(actualV4, `${address} isIPv4`).toBe(v4);
      expect(actualV6, `${address} isIPv6`).toBe(v6);
      expect(actualV4, `${address} node isIPv4`).toBe(nodeIsIPv4(address));
      expect(actualV6, `${address} node isIPv6`).toBe(nodeIsIPv6(address));
    }
  });

  test("a value that is no string is no address", () => {
    // Arrange: 型の検査を通らない呼び出しで届きうる値
    const values: unknown[] = [
      undefined,
      null,
      0,
      {},
      ["192.0.2.1"],
      new String("::1"),
    ];

    for (const value of values) {
      // Act: 文字列でない値を判定する
      const actual = [isIPv4(value as string), isIPv6(value as string)];

      // Assert: 例外を出さずに false を返す
      expect(actual, String(value)).toEqual([false, false]);
    }
  });
});
