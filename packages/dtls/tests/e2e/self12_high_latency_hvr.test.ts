import { describe, expect, test } from "vitest";
import { HandshakeType } from "../../src/handshake/const";
import { ContentType } from "../../src/record/const";
import { parsePacket } from "../../src/record/receive";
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

/**
 * dual-stack client（[V1_3, V1_2]）が DTLS 1.2 専用の cookie server にフォールバックする経路。
 * cookie 付き ClientHello は 1.3 の交渉経路（Flight1、message_seq 0）から送られるが、
 * 遅れて・重複して届く古い HelloVerifyRequest で ClientHello を出し直さない。
 */
describe("dual-stack client falling back to DTLS 1.2 over a path that delays or duplicates HelloVerifyRequests", () => {
  const isHelloVerifyRequest = (data: Buffer) =>
    parsePacket(data).some(
      (p) =>
        p.recordLayerHeader.contentType === ContentType.handshake &&
        p.recordLayerHeader.epoch === 0 &&
        p.fragment[0] === HandshakeType.hello_verify_request_3,
    );
  /**
   * HelloVerifyRequest のレコード番号を echo せず独自に振る server（この変更前の
   * werift など）を模す: server→client の HelloVerifyRequest のレコード番号を
   * 0, 1, 2, … に書き換え、2 通目以降の cookie を 1 通目と違う値にする。
   */
  const numberHelloVerifyRequestsIndependently = (
    pair: ReturnType<typeof createDtlsPair>,
  ) => {
    let count = 0;
    pair.serverTransport.impair = (data) => {
      if (!isHelloVerifyRequest(data)) return [data];
      const copy = Buffer.from(data);
      // DTLSPlaintext: type(1) version(2) epoch(2) sequence_number(6)
      copy.writeUIntBE(count, 5, 6);
      // record header 13 + handshake header 12 + server_version 2 + cookie length 1
      if (count > 0) copy[13 + 12 + 3] ^= count;
      count += 1;
      return [copy];
    };
  };
  const paths = {
    // impair を使う向きには delayMs が効かないため、往復遅延（1.2 s）は client→server に寄せる
    "RTT 1.2 s, a server that numbers its HelloVerifyRequests itself": (
      pair: ReturnType<typeof createDtlsPair>,
    ) => {
      pair.clientTransport.delayMs = 1_200;
      numberHelloVerifyRequestsIndependently(pair);
    },
    "600 ms one way": (pair: ReturnType<typeof createDtlsPair>) => {
      pair.clientTransport.delayMs = 600;
      pair.serverTransport.delayMs = 600;
    },
    "duplicated HelloVerifyRequests (RTT 100 ms)": (
      pair: ReturnType<typeof createDtlsPair>,
    ) => {
      pair.clientTransport.delayMs = 50;
      pair.serverTransport.delayMs = 50;
      pair.serverTransport.impair = (data) =>
        isHelloVerifyRequest(data) ? [data, data] : [data];
    },
    "every datagram duplicated": (pair: ReturnType<typeof createDtlsPair>) => {
      for (const t of [pair.clientTransport, pair.serverTransport]) {
        t.impair = (data) => [data, data];
      }
    },
  } as const;
  const cases = (Object.keys(paths) as (keyof typeof paths)[]).flatMap((path) =>
    [false, true].map((extendedMasterSecret) => ({
      path,
      extendedMasterSecret,
    })),
  );

  test.each(cases)(
    "connects ($path, extendedMasterSecret=$extendedMasterSecret)",
    async ({ path, extendedMasterSecret }) => {
      // Arrange: dual-stack client と DTLS 1.2 専用の server、指定の経路
      const pair = createDtlsPair({
        client: {
          extendedMasterSecret,
          protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
        },
        server: { extendedMasterSecret, protocolVersions: [DtlsVersion.V1_2] },
      });
      paths[path](pair);
      const seen = observeDtlsPair(pair);

      try {
        // Act: ハンドシェイクを始め、両側の接続を待つ
        void pair.client.connect().catch(() => {});
        await waitUntil(
          () =>
            (seen.clientConnected && seen.serverConnected) ||
            seen.serverErrors.length > 0,
          15_000,
        );

        // Assert: 古い HelloVerifyRequest で ClientHello を出し直さず、重複した
        // HelloVerifyRequest も公開のエラーにならずに、両側が接続する
        expect(seen.serverErrors).toEqual([]);
        expect(seen.clientErrors).toEqual([]);
        expect(seen.clientConnected && seen.serverConnected).toBe(true);
      } finally {
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
    25_000,
  );
});
