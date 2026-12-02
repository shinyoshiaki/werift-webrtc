import { describe, expect, test } from "vitest";
import { ContentType } from "../../src/record/const";
import { DtlsVersion } from "../../src/version";
import {
  connectDtlsPair,
  createDtlsPair,
  observeDtlsPair,
  sentRecords,
  waitUntil,
} from "../utils";

/**
 * DTLS 1.2 のフライトは、フライト全体の record をまとめて datagram に詰める。
 * ChangeCipherSpec と Finished は同じ datagram で届くため、CCS だけが失われて
 * Finished が CCS 待ちで保留される（再送 1 ラウンドの遅延）ことがない。
 */

/** 共通 Arrange: `mtu` を両側に設定した DTLS 1.2 のペア */
const arrangePair = (mtu?: number) =>
  createDtlsPair({
    client: { protocolVersions: [DtlsVersion.V1_2], mtu },
    server: { protocolVersions: [DtlsVersion.V1_2], mtu },
  });

/** `datagrams` のうち ChangeCipherSpec を含むものの record の並び */
const changeCipherSpecDatagrams = (datagrams: Buffer[]) =>
  datagrams
    .map((datagram) => sentRecords([datagram]))
    .filter((records) =>
      records.some((r) => r.contentType === ContentType.changeCipherSpec),
    );

describe("DTLS 1.2 flight datagram packing", () => {
  test("a lost datagram of the final flights costs no more than the flight it carried: the CCS is never lost alone", async () => {
    // Arrange: client と server それぞれの CCS を含む最初の datagram を 1 回だけ落とす経路
    const pair = arrangePair();
    const dropped = { client: 0, server: 0 };
    for (const [side, t] of [
      ["client", pair.clientTransport],
      ["server", pair.serverTransport],
    ] as const) {
      t.impair = (data) => {
        const records = sentRecords([data]);
        if (
          dropped[side] === 0 &&
          records.some((r) => r.contentType === ContentType.changeCipherSpec)
        ) {
          dropped[side] += 1;
          // Assert: 落とす datagram には CCS と一緒に Finished が入っている
          expect(records.some((r) => r.epoch === 1)).toBe(true);
          return [];
        }
        return [data];
      };
    }
    const seen = observeDtlsPair(pair);

    try {
      // Act: ハンドシェイクを開始し、再送で接続するまで待つ
      void pair.client.connect().catch(() => {});
      await waitUntil(() => seen.clientConnected && seen.serverConnected, 8000);

      // Assert: 両方の CCS datagram を 1 回ずつ落としても、エラーなしで接続する
      expect(dropped).toEqual({ client: 1, server: 1 });
      expect(seen.clientErrors).toEqual([]);
      expect(seen.serverErrors).toEqual([]);
      expect(seen.clientConnected && seen.serverConnected).toBe(true);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  }, 15_000);
});
