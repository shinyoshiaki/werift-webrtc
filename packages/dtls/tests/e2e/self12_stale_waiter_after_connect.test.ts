import { describe, expect, test } from "vitest";
import { HandshakeType } from "../../src/handshake/const";
import {
  captureServerFlight4,
  createDtlsPair,
  observeDtlsPair,
  waitUntil,
} from "../utils";

/**
 * DTLS 1.2 client: a Flight4 handler that is still waiting (for the
 * ServerHello, or for the rest of the server flight) when another handler
 * completes the handshake must not act on the connected association when it
 * wakes. Before the fix the ServerHelloDone handler ran Flight5.exec() again
 * after onConnect: flight went 7 → 5, ClientKeyExchange / Finished were
 * rebuilt, and with the extended master secret no application data flowed
 * any more. A Certificate handler waiting for the ServerHello asked the
 * verifier again after connect.
 *
 * The case reproduces what a lost Flight4 datagram does with a multi-datagram
 * (RSA) Flight4: the first handler waits in a waitForReady sleep while the
 * server's retransmitted flight completes the handshake.
 *
 * Every case checks the same invariants after the stale handler woke:
 * the client stays at flight 7, each side connected exactly once, the
 * verifier ran once per side, no error, and application data flows in both
 * directions.
 */

type Flight4 = ReturnType<typeof captureServerFlight4>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Deliver the whole Flight4 again (the server's retransmission). */
const deliverWholeFlight4 = (flight4: Flight4) => {
  flight4.deliver(HandshakeType.server_hello_2);
  flight4.deliver(HandshakeType.certificate_11);
  flight4.deliver(HandshakeType.server_key_exchange_12);
  flight4.deliver(HandshakeType.server_hello_done_14);
};

describe("e2e/self12: a Flight4 handler that wakes after connect does not touch the association", () => {
  test.each([
    [
      "ServerHelloDone waiting for a lost Certificate / ServerKeyExchange",
      (flight4: Flight4) => {
        flight4.deliver(HandshakeType.server_hello_2);
        flight4.deliver(HandshakeType.server_hello_done_14);
      },
    ],
    [
      "Certificate waiting for a lost ServerHello",
      (flight4: Flight4) => {
        flight4.deliver(HandshakeType.certificate_11);
      },
    ],
    [
      "ServerKeyExchange waiting for a lost ServerHello",
      (flight4: Flight4) => {
        flight4.deliver(HandshakeType.server_key_exchange_12);
      },
    ],
  ])("%s (extended master secret on and off)", async (_name, startWaiter) => {
    for (const extendedMasterSecret of [true, false]) {
      // Arrange: 両側で証明書を検証する RSA の DTLS 1.2 ペアと、server の Flight4 を捕まえる経路
      let clientVerifications = 0;
      let serverVerifications = 0;
      const pair = createDtlsPair({
        client: {
          extendedMasterSecret,
          verifyRemoteCertificate: () => {
            clientVerifications++;
            return true;
          },
        },
        server: {
          extendedMasterSecret,
          certificateRequest: true,
          verifyRemoteCertificate: () => {
            serverVerifications++;
            return true;
          },
        },
      });
      const seen = observeDtlsPair(pair);
      let clientConnects = 0;
      pair.client.onConnect.subscribe(() => clientConnects++);
      let serverConnects = 0;
      pair.server.onConnect.subscribe(() => serverConnects++);
      const flight4 = captureServerFlight4(pair);
      void pair.client.connect();
      expect(await flight4.complete()).toBe(true);

      // Act: Flight4 の一部だけを渡して client の handler を waitForReady の 200 ms の待機に入れる
      startWaiter(flight4);
      await sleep(150);
      // Act: 再送された Flight4 全体を渡し、別の handler にハンドシェイクを完了させる
      flight4.release();
      deliverWholeFlight4(flight4);
      expect(
        await waitUntil(() => seen.clientConnected && seen.serverConnected),
      ).toBe(true);
      // Act: 先に待っていた handler が目覚めるまで待つ
      await sleep(600);
      pair.client.send(Buffer.from("from client"));
      pair.server.send(Buffer.from("from server"));
      await waitUntil(
        () => seen.clientData.length > 0 && seen.serverData.length > 0,
        1000,
      );

      // Assert: client は flight 7 のまま、各側 1 回だけ接続し、検証も 1 回ずつ、エラーなし
      expect((pair.client as any).dtls.flight).toBe(7);
      expect(clientConnects).toBe(1);
      expect(serverConnects).toBe(1);
      expect(clientVerifications).toBe(1);
      expect(serverVerifications).toBe(1);
      expect(seen.clientErrors).toEqual([]);
      expect(seen.serverErrors).toEqual([]);
      // Assert: アプリケーションデータが双方向に届く
      expect(seen.serverData.map(String)).toEqual(["from client"]);
      expect(seen.clientData.map(String)).toEqual(["from server"]);

      pair.client.close();
      pair.server.close();
    }
  });
});
