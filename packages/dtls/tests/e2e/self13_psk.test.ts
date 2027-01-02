import { describe, expect, test, vi } from "vitest";

import { SignatureAlgorithms } from "../../src/handshake/extensions/signatureAlgorithms";
import { createDtlsClientInternal } from "../../src/internal";
import {
  closePair,
  createPqAuthPair,
  echo,
  PSK,
  pskOptions,
  runHandshake,
} from "../pqAuth13";
import {
  dtls13Engine,
  observeDtlsPair,
  PairedTransport,
  settlePairedTransport,
  waitUntil,
} from "../utils";

/**
 * Timer values and send failures only; the authentication itself is covered by
 * the properties in
 * `tests/pbt/{preSharedKey,peerAuthHandshake,peerAuthRejection,peerAuthOptions}`.
 */
describe("e2e/self13 external PSK (experimental)", () => {
  test.each(["client", "server"] as const)(
    "a lost first %s flight is sent again after 400 ms as with DTLS-SRTP, although use_srtp is not negotiated",
    async (side) => {
      // Arrange: 片側の最初のフライトをすべて失う (100 ms 以内の送信)
      const pair = createPqAuthPair({
        client: pskOptions(),
        server: pskOptions(),
      });
      const transport = pair[`${side}Transport`];
      const sentAt: number[] = [];
      transport.impair = (data) => {
        sentAt.push(performance.now());
        return sentAt.at(-1)! - sentAt[0] < 100 ? [] : [data];
      };
      try {
        // Act: ハンドシェイクを完了まで進める
        const seen = await runHandshake(pair);

        // Assert: RFC 9147 §5.8.2 のリアルタイム用の初回タイマーで再送し、接続する
        expect(seen.clientConnected && seen.serverConnected).toBe(true);
        const again = sentAt.find((at) => at - sentAt[0] >= 100)!;
        expect(again - sentAt[0]).toBeGreaterThan(350);
        expect(again - sentAt[0]).toBeLessThan(900);
      } finally {
        await closePair(pair);
      }
    },
  );

  describe("after a failed ServerHello send", () => {
    /** PSK の binder を検証した server の ServerHello 送信を一度失敗させる。 */
    const failFirstServerFlight = async () => {
      const pair = createPqAuthPair({
        client: pskOptions(),
        server: pskOptions(),
      });
      const seen = observeDtlsPair(pair);
      pair.serverTransport.sendBehavior = "reject";
      void pair.client.connect().catch(() => {});
      await waitUntil(() => pair.serverTransport.sent.length > 0);
      await settlePairedTransport();
      pair.serverTransport.sendBehavior = "deliver";
      return { pair, seen };
    };

    test("after a failed ServerHello send, a client without the PSK is still rejected", async () => {
      // Arrange: 正規の client は沈黙し、PSK を知らない相手が空の PSK（0 埋め）と
      // signature_algorithms を付けた ClientHello を送る
      const { pair, seen } = await failFirstServerFlight();
      pair.clientTransport.closed = true;
      const transport = new PairedTransport();
      transport.peer = pair.serverTransport;
      pair.serverTransport.peer = transport;
      const attacker = createDtlsClientInternal({
        ...pskOptions({ externalPsk: { ...PSK, key: Buffer.alloc(32) } }),
        transport,
      });
      const engine = dtls13Engine(attacker);
      const build = engine.buildClientHelloExtensions.bind(engine);
      vi.spyOn(engine, "buildClientHelloExtensions").mockImplementation(() => [
        SignatureAlgorithms.create([0x0403, 0x0804]).extension,
        ...build(),
      ]);
      try {
        // Act: PSK を知らない相手が接続を試みる
        void attacker.connect().catch(() => {});
        await waitUntil(() => seen.serverErrors.length > 0);
        await settlePairedTransport();

        // Assert: binder を検査し直して拒否し、認証済みとも報告しない
        expect(seen.serverErrors.map(String).join()).toMatch(
          /binder verification failed/,
        );
        expect(seen.serverConnected).toBe(false);
        expect(pair.server.peerAuthentication).toBeUndefined();
      } finally {
        await attacker.close().catch(() => {});
        await closePair(pair);
      }
    });

    test("after a failed ServerHello send, the client's retransmission connects", async () => {
      // Arrange: 正規の client に対する最初の ServerHello の送信が失敗した状態
      const { pair, seen } = await failFirstServerFlight();
      try {
        // Act: 正規の client が ClientHello を再送する
        await waitUntil(
          () =>
            (seen.clientConnected && seen.serverConnected) ||
            seen.serverErrors.length > 0,
        );

        // Assert: 同じ PSK で成立し、完了後は server に PSK が残らない
        expect(seen.serverErrors).toEqual([]);
        expect(await echo(pair, seen)).toEqual(["ping", "pong"]);
        expect(dtls13Engine(pair.server).externalPsk).toBeUndefined();
      } finally {
        await closePair(pair);
      }
    });
  });
});
