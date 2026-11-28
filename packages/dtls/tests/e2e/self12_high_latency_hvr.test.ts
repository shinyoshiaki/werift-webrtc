import { describe, expect, test } from "vitest";
import { DtlsVersion } from "../../src/version";
import { createDtlsPair, observeDtlsPair, waitUntil } from "../utils";

/**
 * 往復遅延が初回 ClientHello の再送タイマー（500 ms）を超える経路:
 * client は ClientHello を再送し、server は両方に HelloVerifyRequest を返す。
 * 古い ClientHello への HelloVerifyRequest を再チャレンジとして扱うと、client
 * は message_seq を進めた ClientHello を出し直し、server が確定した
 * ClientHello と食い違ってハンドシェイクが成立しない。
 */

/** 共通 Arrange: 片道 `delayMs` の遅延を両方向に入れたペア */
const arrangeDelayedPair = (
  delayMs: number,
  options: Parameters<typeof createDtlsPair>[0],
) => {
  const pair = createDtlsPair(options);
  pair.clientTransport.delayMs = delayMs;
  pair.serverTransport.delayMs = delayMs;
  const seen = observeDtlsPair(pair);
  return { pair, seen };
};

describe("DTLS 1.2 over a path whose RTT exceeds the first ClientHello RTO", () => {
  const cases: {
    name: string;
    extendedMasterSecret: boolean;
    clientVersions?: DtlsVersion[];
  }[] = [
    { name: "without extended master secret", extendedMasterSecret: false },
    { name: "with extended master secret", extendedMasterSecret: true },
    {
      name: "dual-stack client, extended master secret",
      extendedMasterSecret: true,
      clientVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
    },
  ];
  for (const c of cases) {
    test(`connects with 300 ms one-way delay (${c.name})`, async () => {
      // Arrange: 片道 300 ms（往復 600 ms）の遅延を入れた werift 同士のペア
      const { pair, seen } = arrangeDelayedPair(300, {
        client: {
          extendedMasterSecret: c.extendedMasterSecret,
          ...(c.clientVersions && { protocolVersions: c.clientVersions }),
        },
        server: {
          extendedMasterSecret: c.extendedMasterSecret,
          protocolVersions: [DtlsVersion.V1_2],
        },
      });

      try {
        // Act: ハンドシェイクを始め、両側の接続を待つ
        void pair.client.connect().catch(() => {});
        await waitUntil(
          () =>
            (seen.clientConnected && seen.serverConnected) ||
            seen.clientErrors.length + seen.serverErrors.length > 0,
          12_000,
        );

        // Assert: 古い HelloVerifyRequest で出し直さず、両側がエラーなく接続する
        expect(seen.clientErrors).toEqual([]);
        expect(seen.serverErrors).toEqual([]);
        expect(seen.clientConnected).toBe(true);
        expect(seen.serverConnected).toBe(true);
      } finally {
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    }, 20_000);
  }
});

describe("DTLS 1.2 over a path that duplicates every datagram", () => {
  // 経路上の複製: 初回 ClientHello の複製に server が別 cookie の HelloVerifyRequest を
  // 返し、HelloVerifyRequest 自体も複製される。どれも再チャレンジとして扱わない
  test.each([
    { certificateRequest: false, extendedMasterSecret: false },
    { certificateRequest: false, extendedMasterSecret: true },
    { certificateRequest: true, extendedMasterSecret: false },
    { certificateRequest: true, extendedMasterSecret: true },
  ])(
    "connects (certificateRequest=$certificateRequest, extendedMasterSecret=$extendedMasterSecret)",
    async ({ certificateRequest, extendedMasterSecret }) => {
      // Arrange: 両方向の全 datagram を 2 回ずつ届けるペア
      const { pair, seen } = arrangeDelayedPair(0, {
        client: { extendedMasterSecret },
        server: {
          certificateRequest,
          extendedMasterSecret,
          protocolVersions: [DtlsVersion.V1_2],
        },
      });
      for (const t of [pair.clientTransport, pair.serverTransport]) {
        t.impair = (data) => [data, data];
      }

      try {
        // Act: ハンドシェイクを始め、両側の接続を待つ
        void pair.client.connect().catch(() => {});
        await waitUntil(
          () =>
            (seen.clientConnected && seen.serverConnected) ||
            seen.clientErrors.length + seen.serverErrors.length > 0,
          6_000,
        );

        // Assert: 両側がエラーなく接続する
        expect(seen.clientErrors).toEqual([]);
        expect(seen.serverErrors).toEqual([]);
        expect(seen.clientConnected).toBe(true);
        expect(seen.serverConnected).toBe(true);
      } finally {
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
    10_000,
  );
});
