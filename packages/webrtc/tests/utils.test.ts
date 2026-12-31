import {
  canonicalIceServerUrl,
  deepMerge,
  parseIceServers,
  resolveTurnTransport,
} from "../src";
import type { RTCIceServer } from "../src/peerConnection";
import { milliTime, ntpTime, ntpTimeToEpochMs } from "../src/utils";
import { ntpDiffMs, rfc3550Ntp } from "./fixture";

describe("utils", () => {
  test("milliTime はシステム時刻の補正で動かない", () => {
    // Arrange
    const before = milliTime();
    const date = vi.spyOn(Date, "now").mockReturnValue(before - 3_600_000);

    // Act: システム時刻が 1 時間戻った後に読む
    const after = milliTime();
    date.mockRestore();

    // Assert: 経過時間だけ進む
    expect(after - before).toBeGreaterThanOrEqual(0);
    expect(after - before).toBeLessThan(60_000);
  });

  describe("ntpTime (RFC 3550)", () => {
    test("小数部は秒の 2^32 分率で符号化される", () => {
      // Arrange: Unix epoch + 1.5 秒 (小数部はちょうど 0.5)
      const epochMs = 1500;

      // Act
      const ntp = ntpTime(epochMs);

      // Assert: 上位は 1900 年起点の秒、下位は 0x80000000
      expect(ntp >> 32n).toBe(2208988801n);
      expect(ntp & 0xffffffffn).toBe(0x80000000n);
    });

    test("同じ秒内の 100ms と 900ms は 800ms の差になる", () => {
      // Arrange
      const base = 1_700_000_000_000;

      // Act
      const a = ntpTime(base + 100);
      const b = ntpTime(base + 900);

      // Assert: 標準形式で読んだ差が 800ms
      expect(ntpDiffMs(b, a)).toBeCloseTo(800, 2);
      expect(Math.abs(ntpDiffMs(a, rfc3550Ntp(base + 100)))).toBeLessThan(0.01);
    });

    test("ntpTimeToEpochMs は ntpTime の逆変換になる", () => {
      // Arrange
      const epochMs = 1_700_000_000_123.456;

      // Act
      const restored = ntpTimeToEpochMs(ntpTime(epochMs));

      // Assert
      expect(restored).toBeCloseTo(epochMs, 1);
    });
  });

  describe("parseIceServers", () => {
    test("stun", () => {
      const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
      const { stunServer, turnPassword, turnServer, turnUsername } =
        parseIceServers(iceServers);
      expect(stunServer).toEqual(["stun.l.google.com", 19302]);
      expect(turnPassword).toBeFalsy();
      expect(turnServer).toBeFalsy();
      expect(turnUsername).toBeFalsy();
    });

    test("turn", () => {
      const iceServers: RTCIceServer[] = [
        {
          urls: "turn:turn.l.google.com:19302",
          credential: "credential",
          username: "username",
        },
      ];
      const { stunServer, turnPassword, turnServer, turnUsername } =
        parseIceServers(iceServers);
      expect(stunServer).toBeFalsy();
      expect(turnServer).toEqual(["turn.l.google.com", 19302]);
      expect(turnUsername).toBe("username");
      expect(turnPassword).toBe("credential");
    });

    test("turn with transport query", () => {
      const iceServers: RTCIceServer[] = [
        {
          urls: "turn:turn.l.google.com:19302?transport=tcp",
          credential: "credential",
          username: "username",
        },
      ];
      const { turnServer, turnTransport } = parseIceServers(iceServers);
      expect(turnServer).toEqual(["turn.l.google.com", 19302]);
      expect(turnTransport).toBe("tcp");
    });

    test("turns with tcp query resolves to tls transport", () => {
      const iceServers: RTCIceServer[] = [
        {
          urls: "turns:turn.l.google.com:5349?transport=tcp",
          credential: "credential",
          username: "username",
        },
      ];
      const { turnPassword, turnServer, turnTransport, turnUsername } =
        parseIceServers(iceServers);
      expect(turnServer).toEqual(["turn.l.google.com", 5349]);
      expect(turnUsername).toBe("username");
      expect(turnPassword).toBe("credential");
      expect(turnTransport).toBe("tls");
    });

    test("turns without transport query defaults to tls transport", () => {
      const iceServers: RTCIceServer[] = [
        {
          urls: "turns:turn.l.google.com",
          credential: "credential",
          username: "username",
        },
      ];
      const { turnPassword, turnServer, turnTransport, turnUsername } =
        parseIceServers(iceServers);
      expect(turnServer).toEqual(["turn.l.google.com", 5349]);
      expect(turnUsername).toBe("username");
      expect(turnPassword).toBe("credential");
      expect(turnTransport).toBe("tls");
    });

    test("turns with invalid transport query is ignored", () => {
      const iceServers: RTCIceServer[] = [
        {
          urls: "turns:turn.l.google.com:5349?transport=udp",
          credential: "credential",
          username: "username",
        },
      ];
      const { turnPassword, turnServer, turnTransport, turnUsername } =
        parseIceServers(iceServers);
      expect(turnServer).toBeFalsy();
      expect(turnUsername).toBeFalsy();
      expect(turnPassword).toBeFalsy();
      expect(turnTransport).toBeFalsy();
    });

    test("turn with unknown transport query is ignored", () => {
      const iceServers: RTCIceServer[] = [
        {
          urls: "turn:turn.l.google.com:3478?transport=tls",
          credential: "credential",
          username: "username",
        },
      ];
      const { turnPassword, turnServer, turnTransport, turnUsername } =
        parseIceServers(iceServers);
      expect(turnServer).toBeFalsy();
      expect(turnUsername).toBeFalsy();
      expect(turnPassword).toBeFalsy();
      expect(turnTransport).toBeFalsy();
    });

    test("turn & stun", () => {
      const iceServers: RTCIceServer[] = [
        {
          urls: "turn:turn.l.google.com:19302",
          credential: "credential",
          username: "username",
        },
        { urls: "stun:stun.l.google.com:19302" },
      ];
      const { stunServer, turnPassword, turnServer, turnUsername } =
        parseIceServers(iceServers);
      expect(stunServer).toEqual(["stun.l.google.com", 19302]);
      expect(turnServer).toEqual(["turn.l.google.com", 19302]);
      expect(turnUsername).toBe("username");
      expect(turnPassword).toBe("credential");
    });

    test("string array urls", () => {
      const iceServers: RTCIceServer[] = [
        {
          urls: [
            "turn:turn.l.google.com:19302?transport=tcp",
            "stun:stun.l.google.com:19302",
          ],
          credential: "credential",
          username: "username",
        },
      ];

      // 実行: W3C 互換の urls 配列を parseIceServers に渡す
      const {
        stunServer,
        turnPassword,
        turnServer,
        turnTransport,
        turnUsername,
      } = parseIceServers(iceServers);

      // 検証: 配列内の TURN/STUN URL を順に解釈できる
      expect(stunServer).toEqual(["stun.l.google.com", 19302]);
      expect(turnServer).toEqual(["turn.l.google.com", 19302]);
      expect(turnTransport).toBe("tcp");
      expect(turnUsername).toBe("username");
      expect(turnPassword).toBe("credential");
    });

    test("複数の RTCIceServer と urls 配列のすべての STUN / TURN URL を設定順に返す", () => {
      // Arrange: STUN と TURN が混在する 2 つの RTCIceServer
      const iceServers: RTCIceServer[] = [
        {
          urls: [
            "stun:stun-a.example.com:3478",
            "turn:turn-a.example.com:3478",
            "turn:turn-a.example.com:3478?transport=tcp",
          ],
          username: "user-a",
          credential: "pass-a",
        },
        { urls: "stun:stun-b.example.com" },
        {
          urls: ["turns:turn-b.example.com", "turn:turn-c.example.com:3479"],
          username: "user-b",
          credential: "pass-b",
        },
      ];

      // Act
      const { stunServers, turnServers } = parseIceServers(iceServers);

      // Assert: STUN はすべての URL を設定順に返す
      expect(stunServers).toEqual([
        ["stun-a.example.com", 3478],
        ["stun-b.example.com", 3478],
      ]);
      // Assert: TURN は URL ごとに、その URL を含む RTCIceServer の credential と URL の transport を持つ
      expect(turnServers).toEqual([
        {
          address: ["turn-a.example.com", 3478],
          username: "user-a",
          password: "pass-a",
          transport: undefined,
          urls: ["turn:turn-a.example.com:3478"],
        },
        {
          address: ["turn-a.example.com", 3478],
          username: "user-a",
          password: "pass-a",
          transport: "tcp",
          urls: ["turn:turn-a.example.com:3478?transport=tcp"],
        },
        {
          address: ["turn-b.example.com", 5349],
          username: "user-b",
          password: "pass-b",
          transport: "tls",
          urls: ["turns:turn-b.example.com?transport=tcp"],
        },
        {
          address: ["turn-c.example.com", 3479],
          username: "user-b",
          password: "pass-b",
          transport: undefined,
          urls: ["turn:turn-c.example.com:3479"],
        },
      ]);
    });

    test("重複した URL は 1 件にまとめ、credential の違う同じ TURN は別に扱う", () => {
      // Arrange
      const iceServers: RTCIceServer[] = [
        {
          urls: ["stun:stun.example.com:3478", "stun:stun.example.com:3478"],
        },
        {
          urls: ["turn:turn.example.com:3478", "turn:turn.example.com:3478"],
          username: "user-a",
          credential: "pass-a",
        },
        {
          urls: "turn:turn.example.com:3478",
          username: "user-b",
          credential: "pass-b",
        },
        { urls: "stun:stun.example.com:3478" },
      ];

      // Act
      const { stunServers, turnServers } = parseIceServers(iceServers);

      // Assert: 同じ STUN は 1 件、同じ TURN + credential は 1 件、credential 違いは別の要素
      expect(stunServers).toEqual([["stun.example.com", 3478]]);
      expect(turnServers.map(({ username }) => username)).toEqual([
        "user-a",
        "user-b",
      ]);
    });

    test("単数フィールドは最初の STUN / TURN URL を返す (互換)", () => {
      // Arrange
      const iceServers: RTCIceServer[] = [
        { urls: "turn:turn-a.example.com", username: "a", credential: "pa" },
        { urls: "turn:turn-b.example.com", username: "b", credential: "pb" },
        { urls: ["stun:stun-a.example.com", "stun:stun-b.example.com"] },
      ];

      // Act
      const parsed = parseIceServers(iceServers);

      // Assert: 単数フィールドは配列の先頭要素と一致する
      expect(parsed.stunServer).toEqual(["stun-a.example.com", 3478]);
      expect(parsed.turnServer).toEqual(["turn-a.example.com", 3478]);
      expect(parsed.turnUsername).toBe("a");
      expect(parsed.turnPassword).toBe("pa");
    });
  });

  describe("icecandidateerror の URL", () => {
    test.each([
      ["turns:h:5349", "turns:h:5349?transport=tcp"],
      ["turns:h:5349?transport=tcp", "turns:h:5349?transport=tcp"],
      ["turn:h:3478", "turn:h:3478"],
      ["turn:h:3478?transport=tcp", "turn:h:3478?transport=tcp"],
      ["stun:h:3478", "stun:h:3478"],
      ["stuns:h:3478", "stuns:h:3478"],
      ["  TURNS:H:5349 ", "turns:H:5349?transport=tcp"],
      ["Stun:h", "stun:h"],
    ])("canonicalIceServerUrl(%j) は %j", (url, expected) => {
      // Act / Assert: turns: だけ transport=tcp を補い、空白除去と scheme の小文字化のみ行う
      expect(canonicalIceServerUrl(url)).toBe(expected);
    });

    test("werift が使わない URL は undefined", () => {
      // Act / Assert
      expect(canonicalIceServerUrl("http://example.com")).toBeUndefined();
      expect(canonicalIceServerUrl("turns:h?transport=udp")).toBeUndefined();
    });

    test("STUN URL は設定順にアドレスと対応付けられ、重複した TURN は urls をまとめる", () => {
      // Arrange
      const iceServers: RTCIceServer[] = [
        { urls: ["stun:a:3478", "stuns:a:3478", "stun:a:3478"] },
        {
          urls: ["turn:t:3478?transport=tcp", "TURN:t:3478?transport=tcp"],
          username: "u",
          credential: "p",
        },
      ];

      // Act
      const { stunServerUrls, turnServers } = parseIceServers(iceServers);

      // Assert: STUN は 1 アドレスに 2 URL、TURN は 1 サーバーに正規化後 1 URL
      expect(stunServerUrls).toEqual([
        { address: ["a", 3478], url: "stun:a:3478" },
        { address: ["a", 3478], url: "stuns:a:3478" },
      ]);
      expect(turnServers.map(({ urls }) => urls)).toEqual([
        ["turn:t:3478?transport=tcp"],
      ]);
    });
  });

  describe("resolveTurnTransport", () => {
    test("prefers the transport parsed from the ICE server URL", () => {
      expect(
        resolveTurnTransport({
          parsedTurnTransport: "tls",
          configuredTurnTransport: "udp",
          forceTurnTCP: true,
        }),
      ).toBe("tls");
    });

    test("falls back to explicit config and legacy forceTurnTCP", () => {
      expect(
        resolveTurnTransport({
          configuredTurnTransport: "tcp",
          forceTurnTCP: false,
        }),
      ).toBe("tcp");
      expect(
        resolveTurnTransport({
          forceTurnTCP: true,
        }),
      ).toBe("tcp");
    });
  });

  describe("deepMerge", () => {
    test("merges two objects", () => {
      const obj1 = { a: 1, b: { c: 2, d: 3 } };
      const obj2 = { b: { c: 20, e: 5 }, f: 6 };
      const result = deepMerge(obj1, obj2 as any);
      expect(result).toEqual({ a: 1, b: { c: 20, e: 5 }, f: 6 });
    });

    test("does not overwrite with undefined", () => {
      const obj1 = { a: 1, b: 2 };
      const obj2 = { a: undefined, b: 3 };
      const result = deepMerge(obj1, obj2 as any);
      expect(result).toEqual({ a: 1, b: 3 });
    });

    test("handles nested objects", () => {
      const obj1 = { a: { b: { c: 1 } } };
      const obj2 = { a: { b: { d: 2 }, e: 3 } };
      const result = deepMerge(obj1, obj2 as any);
      expect(result).toEqual({ a: { b: { d: 2 }, e: 3 } });
    });

    test("arrays are replaced, not merged", () => {
      const obj1 = { a: [1, 2, 3], b: { c: [4, 5] } };
      const obj2 = { a: [6, 7], b: { c: [8] } };
      const result = deepMerge(obj1, obj2);
      expect(result).toEqual({ a: [6, 7], b: { c: [8] } });
    });

    test("handles non-object inputs accordingly", () => {
      expect(deepMerge(null as any, { a: 1 })).toEqual({ a: 1 });
      expect(deepMerge({ a: 1 }, null as any)).toEqual({ a: 1 });
      // lodash mergeWith treats non-objects as Datatype Objects
      // and assigns attributes to them, which makes no sense
      // following test would fail, as it would expect
      // the result equal to Object(42) with attribute 'a' = 1
      expect(deepMerge(42 as any, { a: 1 })).toEqual({ a: 1 });
      expect(deepMerge({ a: 1 }, 42 as any)).toEqual(42);
    });

    test("merges complex nested structures", () => {
      const obj1 = { a: { b: 1, c: { d: 2 } }, e: 3 };
      const obj2 = { a: { c: { f: 4 } }, g: 5 };
      const result = deepMerge(obj1, obj2 as any);
      expect(result).toEqual({ a: { c: { f: 4 } }, e: 3, g: 5 });
    });

    test("Date objects are replaced, not merged", () => {
      const date1 = new Date("2020-01-01");
      const date2 = new Date("2021-01-01");
      const obj1 = { a: date1 };
      const obj2 = { a: date2 };
      const result = deepMerge(obj1, obj2);
      expect(result).toEqual({ a: date2 });
    });

    test("functions are replaced, not merged", () => {
      const func1 = () => 1;
      const func2 = () => 2;
      const obj1 = { a: func1 };
      const obj2 = { a: func2 };
      const result = deepMerge(obj1, obj2);
      expect(result.a).toBe(func2);
    });

    test("symbol properties are ignored", () => {
      const sym1 = Symbol("a");
      const sym2 = Symbol("b");
      const obj1 = { [sym1]: 1 };
      const obj2 = { [sym2]: 2 };
      const result = deepMerge(obj1, obj2 as any);
      expect(result).toEqual({ [sym1]: 1 });
    });
  });
});
