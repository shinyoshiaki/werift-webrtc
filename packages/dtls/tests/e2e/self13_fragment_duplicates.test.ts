import { afterEach, describe, expect, test, vi } from "vitest";

import {
  MAX_FRAGMENT_BUFFER_BYTES,
  MAX_FRAGMENT_BUFFER_MESSAGES,
} from "../../src/engine/v1_3/types";
import {
  CLIENT_HELLO,
  dtls13Options,
  epoch0FragmentCount,
  groupModes,
  X25519,
  X25519MLKEM768,
} from "../hybrid13";
import {
  connectDtlsPair,
  createDtlsPair,
  createDuplicateBurstImpairment,
  observeDtlsPair,
  seededLoss,
  trackReassemblerHighWater,
  waitUntil,
} from "../utils";

/**
 * DTLS 1.3 handshakes over a path that repeats fragments far more often
 * than the reassembler's range limit (64): every epoch-0 handshake message
 * is re-cut into small fragments at boundaries that change per datagram,
 * the first partial fragment of each message arrives 70 extra times ahead of
 * the rest, datagrams are lost, and the server-to-client direction delivers
 * each batch in reverse order. The reassembler merges the repeats, so the
 * handshake completes; before, the 64th copy made every later fragment of the
 * message fail and the handshake stalled.
 */
describe("DTLS 1.3 self: duplicated, re-cut and lost handshake fragments", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    ["classic", groupModes.classic, X25519],
    ["hybrid-preferred", groupModes.hybridPreferred, X25519MLKEM768],
  ] as const)(
    "%s handshake completes and data flows (mtu 256, burst 70, 15% loss, server-to-client reversed)",
    async (_name, namedGroups, expected) => {
      // Arrange
      // 両方向で epoch 0 の断片を 40/57/73 B に切り直し、先頭断片を 70 回余分に先に届け、15% を落とす。server → client は逆順に届ける
      const pair = createDtlsPair({
        client: dtls13Options(namedGroups, { mtu: 256 }),
        server: dtls13Options(namedGroups, { mtu: 256 }),
      });
      const impairments = (
        [
          [pair.clientTransport, 3, false],
          [pair.serverTransport, 5, true],
        ] as const
      ).map(([transport, seed, reverseOrder]) => {
        const impairment = createDuplicateBurstImpairment({
          sizes: [40, 57, 73],
          burst: 70,
          lose: seededLoss(0.15, seed),
        });
        transport.impair = impairment.impair;
        transport.reverseOrder = reverseOrder;
        return impairment;
      });
      const high = trackReassemblerHighWater();
      const seen = observeDtlsPair(pair);
      try {
        // Act
        // 接続して、双方向にデータを 1 件ずつ送る
        await connectDtlsPair(pair);
        await pair.client.send(Buffer.from("ping"));
        await pair.server.send(Buffer.from("pong"));
        await waitUntil(
          () => seen.serverData.length > 0 && seen.clientData.length > 0,
        );

        // Assert
        // エラーなく想定のグループで接続し、データが往復する
        expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
        expect(pair.client.negotiatedGroup).toBe(expected);
        expect(pair.server.negotiatedGroup).toBe(expected);
        expect(seen.serverData.map(String)).toEqual(["ping"]);
        expect(seen.clientData.map(String)).toEqual(["pong"]);
        // 経路が実際に断片を切り直して大量に複製した
        for (const impairment of impairments) {
          expect(impairment.counts.bursts).toBeGreaterThan(0);
          expect(impairment.counts.refragmented).toBeGreaterThan(0);
        }
        expect(
          epoch0FragmentCount(pair.clientTransport.sent, CLIENT_HELLO),
        ).toBeGreaterThanOrEqual(1);
        // 再送が混ざっても部分メッセージは 8 件 / 128 KiB の上限に収まる
        expect(high.size).toBeGreaterThan(0);
        expect(high.size).toBeLessThanOrEqual(MAX_FRAGMENT_BUFFER_MESSAGES);
        expect(high.bufferedBytes).toBeLessThanOrEqual(
          MAX_FRAGMENT_BUFFER_BYTES,
        );
      } finally {
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
    30_000,
  );
});
