import { randomBytes } from "crypto";
import { describe, expect, test } from "vitest";
import { CipherSuiteList } from "../../src/cipher/const";
import { createCipher } from "../../src/cipher/create";
import { SessionType } from "../../src/cipher/suites/abstract";
import { DtlsContext } from "../../src/context/dtls";
import { Certificate } from "../../src/handshake/message/certificate";
import { ServerHelloVerifyRequest } from "../../src/handshake/message/server/helloVerifyRequest";
import {
  createFragments,
  DTLS12_RECORD_EXPANSION,
  dtls12DatagramSize,
  dtls12MaxFragmentLength,
  packDatagrams,
  UDP_MAX_PAYLOAD,
} from "../../src/record/builder";
import { ContentType } from "../../src/record/const";
import { createTestDtls12ClientHello } from "../utils";

/** 共通 Arrange: `mtu` と書き込み epoch を持つ DTLS 1.2 の context */
const contextWith = (mtu: number | undefined, epoch = 0) => {
  const dtls = new DtlsContext({ mtu } as any, SessionType.CLIENT);
  dtls.epoch = epoch;
  return dtls;
};

/**
 * DTLS 1.2 record sizing invariants: the fragment length uses the record
 * expansion of every negotiable suite, and a datagram never exceeds what UDP
 * can carry.
 */
describe("record/builder: DTLS 1.2 sizing", () => {
  test("every DTLS 1.2 cipher suite has a record expansion equal to its real AEAD overhead", () => {
    // Arrange: werift が交渉する全 DTLS 1.2 suite の cipher を初期化する
    const results = CipherSuiteList.map((suite) => {
      const cipher = createCipher(suite);
      cipher.init(randomBytes(48), randomBytes(32), randomBytes(32));

      // Act: 100 byte の平文を保護して増分を測る
      const sealed = cipher.encrypt(SessionType.CLIENT, Buffer.alloc(100), {
        type: ContentType.handshake,
        version: 0xfefd,
        epoch: 1,
        sequenceNumber: 0,
      });
      return { suite, expansion: sealed.length - 100 };
    });

    // Assert: 表の値が全 suite に存在し、実際の増分と一致する
    for (const { suite, expansion } of results) {
      expect(
        DTLS12_RECORD_EXPANSION[suite],
        `suite 0x${suite.toString(16)}`,
      ).toBe(expansion);
    }
  });

  test("the datagram size is capped to the UDP maximum payload", () => {
    // Arrange: mtu=70000 と既定値の DTLS context 相当
    const huge = { options: { mtu: 70_000 } } as any;
    const defaults = { options: {} } as any;

    // Act: datagram の上限を求め、65507 byte を超える量のレコードを詰める
    const limit = dtls12DatagramSize(huge);
    const records = Array.from({ length: 6 }, () => Buffer.alloc(16_409));
    const datagrams = packDatagrams(records, limit);

    // Assert: 上限は 65507 に丸められ、どの datagram もそれを超えず、全レコードを運ぶ
    expect(limit).toBe(UDP_MAX_PAYLOAD);
    expect(dtls12DatagramSize(defaults)).toBe(1200);
    expect(Math.max(...datagrams.map((d) => d.length))).toBeLessThanOrEqual(
      UDP_MAX_PAYLOAD,
    );
    expect(datagrams.reduce((n, d) => n + d.length, 0)).toBe(6 * 16_409);
    expect(datagrams.length).toBeGreaterThan(1);
  });

  test("a handshake fragment fits one datagram and its plaintext never exceeds 2^14 bytes, whatever the mtu", () => {
    // Act: mtu と epoch ごとの最大フラグメント長を求める
    const plain = dtls12MaxFragmentLength(contextWith(100, 0));
    const protectedRecord = dtls12MaxFragmentLength(contextWith(100, 1));
    const huge = dtls12MaxFragmentLength(contextWith(60_000, 1));

    // Assert: record header 13 + handshake header 12（epoch 1 は AEAD 24 も）を足して mtu に収まり、
    // 大きな mtu でも平文（handshake header + フラグメント）は 2^14 byte を超えない
    expect(13 + 12 + plain).toBe(100);
    expect(13 + 12 + 24 + protectedRecord).toBe(100);
    expect(12 + huge).toBe(2 ** 14);
  });

  test("a ClientHello and a HelloVerifyRequest are never fragmented, whatever the mtu", () => {
    // Arrange: 最小の mtu（60）の context と、cookie 交換のメッセージ、分割される Certificate
    const dtls = contextWith(60);
    const clientHello = createTestDtls12ClientHello();
    const hvr = new ServerHelloVerifyRequest(
      { major: 254, minor: 253 },
      Buffer.alloc(32, 1),
    );
    const certificate = new Certificate([Buffer.alloc(200, 2)]);

    // Act: フラグメントを作る
    const fragments = createFragments(dtls)([clientHello, hvr, certificate]);

    // Assert: ClientHello と HelloVerifyRequest は 1 フラグメントのまま（mtu を超えても）、
    // Certificate だけが分割される
    const counts = [clientHello, hvr, certificate].map(
      (h) => fragments.filter((f) => f.message_seq === h.messageSeq).length,
    );
    expect(counts.slice(0, 2)).toEqual([1, 1]);
    expect(counts[2]).toBeGreaterThan(1);
  });

  test("records are packed in order into datagrams of at most the size, and a larger record goes alone", () => {
    // Arrange: 40 / 40 / 150 / 30 byte のレコード（中身で順序を判別する）
    const records = [40, 40, 150, 30].map((n, i) => Buffer.alloc(n, i));

    // Act: 100 byte の datagram に詰める
    const datagrams = packDatagrams(records, 100);

    // Assert: 先頭 2 件が 1 つにまとまり、上限を超える 150 byte は単独、残りは次の datagram に入り、順序は保たれる
    expect(datagrams.map((d) => d.length)).toEqual([80, 150, 30]);
    expect(Buffer.concat(datagrams).equals(Buffer.concat(records))).toBe(true);
  });
});
