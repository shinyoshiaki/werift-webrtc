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
});
