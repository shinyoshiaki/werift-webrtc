import { describe, expect, test } from "vitest";

import {
  createFragmentedClientHello1Filter,
  createStatelessCookieServerFilter,
  dtls13Options,
  groupModes,
  X25519,
  X25519MLKEM768,
} from "../../hybrid13";
import {
  connectDtls13PairedPair,
  connectDtlsPair,
  createDtlsPair,
  createDuplicateBurstImpairment,
  echoBothWays,
  encryptedHandshakeRecord,
  futureHandshakeFragment,
  observeDtlsPair,
  settlePairedTransport,
} from "../../utils";

/**
 * Acceptance test of ticket 78bd32d4 (DTLS 1.3): a peer that repeats handshake
 * fragments far beyond the reassembler's limit is no longer cut off (part 1),
 * and a "hybrid-preferred" client reaches servers that refuse a fragmented
 * first ClientHello, still getting X25519MLKEM768 from one that prefers it
 * (part 2). Real DTLS endpoints over the in-memory paired transport; the
 * path impairments are the test utilities' filters.
 */
describe("acceptance: DTLS 1.3 repeated fragments and hybrid ClientHello interop", () => {
  test.each([
    { mode: "classic", groups: groupModes.classic, group: X25519 },
    {
      mode: "hybrid-preferred",
      groups: groupModes.hybridPreferred,
      group: X25519MLKEM768,
    },
  ])(
    "($mode) 2章: 断片を 70 回ずつ重複させる経路でもハンドシェイクが完了し、データが往復する",
    async ({ groups, group }) => {
      // Arrange: 両方向で epoch 0 の断片を細かく切り直し、先頭断片を 70 回余分に届ける
      const pair = createDtlsPair({
        client: dtls13Options(groups, { mtu: 256 }),
        server: dtls13Options(groups, { mtu: 256 }),
      });
      for (const transport of [pair.clientTransport, pair.serverTransport]) {
        transport.impair = createDuplicateBurstImpairment({
          sizes: [40, 57, 73],
          burst: 70,
        }).impair;
      }
      const seen = observeDtlsPair(pair);
      try {
        // Act: 接続して双方向にデータを送る
        await connectDtlsPair(pair);
        const echoed = await echoBothWays(pair, seen);

        // Assert: エラーなく想定のグループで接続し、データが往復する
        expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
        expect(pair.client.negotiatedGroup).toBe(group);
        expect(echoed.server?.toString()).toBe("ping");
      } finally {
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
    30_000,
  );

  test("2章: 接続中に未完成メッセージの断片が繰り返し届き、バッファの上限（8 件）を超えても切断されず、データが往復する", async () => {
    // Arrange: 接続済みの組と、未完成のメッセージ 10 件（上限 8 件を超える）の断片
    const pair = await connectDtls13PairedPair();
    const fragments = Array.from({ length: 10 }, (_, i) =>
      futureHandshakeFragment(pair.server, { seqAhead: 3 + i }),
    );
    try {
      // Act: 各断片を新しいレコード番号で 7 回ずつ、計 70 回送る（再送の重複）
      for (let round = 0; round < 7; round++) {
        for (const fragment of fragments) {
          await pair.clientTransport.send(
            encryptedHandshakeRecord(pair.client, fragment),
          );
        }
      }
      await settlePairedTransport();
      const echoed = await echoBothWays(pair, pair.seen);

      // Assert: fatal alert で切れず、データが往復する
      expect(pair.seen.serverErrors).toEqual([]);
      expect(pair.seen.clientErrors).toEqual([]);
      expect(echoed.server?.toString()).toBe("ping");
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test.each([
    {
      mode: "classic server, refuses a fragmented CH1",
      server: dtls13Options(groupModes.classic),
      filter: createFragmentedClientHello1Filter,
      group: X25519,
    },
    {
      mode: "hybrid-preferred server, refuses a fragmented CH1",
      server: dtls13Options(groupModes.hybridPreferred),
      filter: createFragmentedClientHello1Filter,
      group: X25519MLKEM768,
    },
    {
      mode: "hybrid-preferred stateless cookie server",
      server: dtls13Options(groupModes.hybridPreferred, {
        addressValidation: "dtls-cookie",
      }),
      filter: createStatelessCookieServerFilter,
      group: X25519MLKEM768,
    },
  ])(
    "($mode) 3章: hybrid-preferred の client が接続し、相手の選ぶグループで交渉する",
    async ({ server, filter, group }) => {
      // Arrange: 既定の hybrid-preferred の client と、断片化された ClientHello を捨てる server の模擬
      const pair = createDtlsPair({
        client: dtls13Options(groupModes.hybridPreferred),
        server,
      });
      pair.clientTransport.impair = filter().impair;
      const seen = observeDtlsPair(pair);
      try {
        // Act: 接続して双方向にデータを送る
        await connectDtlsPair(pair);
        const echoed = await echoBothWays(pair, seen);

        // Assert: 両側が相手の優先するグループで接続し（hybrid は HelloRetryRequest 経由）、データが往復する
        expect(pair.client.negotiatedGroup).toBe(group);
        expect(pair.server.negotiatedGroup).toBe(group);
        expect(echoed.server?.toString()).toBe("ping");
      } finally {
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
    20_000,
  );
});
