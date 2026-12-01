import { describe, expect, test } from "vitest";
import { HandshakeType } from "../../src/handshake/const";
import {
  captureServerFlight4,
  createDtlsPair,
  createHandshakeTamper,
  observeDtlsPair,
  waitUntil,
} from "../utils";

/**
 * DTLS 1.2 peer authentication × renegotiation(): renegotiation() keeps the
 * ICE RX generation but replaces the DtlsContext / CipherContext. An async
 * handshake handler that started in the old handshake must stop whether its
 * wait resolves or is aborted by the reset: it must neither cache, verify,
 * alert nor send for the new handshake. The role state bound to the old
 * context (client Flight5, server Flight6) is dropped too, so a handshake
 * started after the reset completes.
 *
 * Every case checks the same invariants: (1) right after the reset the
 * renegotiated side is not terminated and neither side reports an error,
 * (2) after both sides reset, a new handshake connects exactly once and
 * application data flows in both directions.
 */

type Pair = ReturnType<typeof createDtlsPair>;

/** Assert (1) and (2) for `pair` after `side` was reset by renegotiation(). */
const expectResetIsolatedAndReconnects = async (
  pair: Pair,
  seen: ReturnType<typeof observeDtlsPair>,
  side: "client" | "server",
  releaseImpairments: () => void,
) => {
  // Act: 古い待機が解決・中断されるまで待つ
  await new Promise((r) => setTimeout(r, 300));

  // Assert: リセットした側は終了せず、どちらの側にもエラーが出ない
  expect(pair[side].terminated).toBe(false);
  expect(seen.clientErrors).toEqual([]);
  expect(seen.serverErrors).toEqual([]);

  // Act: もう一方もリセットし、経路を正常に戻して新しいハンドシェイクを始める
  let clientConnects = 0;
  let serverConnects = 0;
  pair.client.onConnect.subscribe(() => clientConnects++);
  pair.server.onConnect.subscribe(() => serverConnects++);
  (side === "client" ? pair.server : pair.client).renegotiation();
  releaseImpairments();
  void pair.client.connect();
  await waitUntil(() => clientConnects > 0 && serverConnects > 0, 8000);
  await pair.client.send(Buffer.from("client-after-reset"));
  await pair.server.send(Buffer.from("server-after-reset"));
  await waitUntil(
    () => seen.serverData.length > 0 && seen.clientData.length > 0,
    2000,
  );

  // Assert: 新しいハンドシェイクで両側が 1 回だけ接続し、双方向にデータが届く
  expect({ clientConnects, serverConnects }).toEqual({
    clientConnects: 1,
    serverConnects: 1,
  });
  expect(seen.clientErrors).toEqual([]);
  expect(seen.serverErrors).toEqual([]);
  expect(seen.serverData.map(String)).toContain("client-after-reset");
  expect(seen.clientData.map(String)).toContain("server-after-reset");
};

describe("e2e/self12 peer auth: client renegotiation() during a pending wait", () => {
  test.each([
    [
      "Certificate before ServerHello (the ServerHello wait is aborted)",
      async (flight4: ReturnType<typeof captureServerFlight4>, pair: Pair) => {
        flight4.deliver(HandshakeType.certificate_11);
        await new Promise((r) => setTimeout(r, 50));
        pair.client.renegotiation();
      },
    ],
    [
      "Certificate after ServerHello (the wait resolves right after the reset)",
      async (flight4: ReturnType<typeof captureServerFlight4>, pair: Pair) => {
        flight4.deliver(HandshakeType.server_hello_2);
        await new Promise((r) => setTimeout(r, 20));
        flight4.deliver(HandshakeType.certificate_11);
        pair.client.renegotiation();
      },
    ],
    [
      "ServerHelloDone with a missing ServerKeyExchange (the flight wait is aborted)",
      async (flight4: ReturnType<typeof captureServerFlight4>, pair: Pair) => {
        flight4.deliver(HandshakeType.server_hello_2);
        flight4.deliver(HandshakeType.certificate_11);
        flight4.deliver(HandshakeType.server_hello_done_14);
        await new Promise((r) => setTimeout(r, 50));
        pair.client.renegotiation();
      },
    ],
  ])(
    "%s",
    async (_name, reach) => {
      // Arrange: 証明書を検証する client と、server の Flight4 を捕まえて止める経路
      const pair = createDtlsPair({
        client: { verifyRemoteCertificate: () => true },
      });
      const seen = observeDtlsPair(pair);
      const flight4 = captureServerFlight4(pair);
      void pair.client.connect();
      await flight4.complete();

      // Act: 待機中の段階まで Flight4 を届けてから client をリセットする
      await reach(flight4, pair);

      // Assert: リセットは新しいハンドシェイクを終了させず、再接続できる
      await expectResetIsolatedAndReconnects(pair, seen, "client", () =>
        flight4.release(),
      );
      await pair.client.close();
      await pair.server.close();
    },
    20_000,
  );
});

describe("e2e/self12 peer auth: server renegotiation() during a pending wait", () => {
  test("Finished waiting for a missing CertificateVerify (the client flight wait is aborted)", async () => {
    // Arrange: certificateRequest の server と、client の CertificateVerify を落とす経路
    const pair = createDtlsPair({ server: { certificateRequest: true } });
    const seen = observeDtlsPair(pair);
    pair.clientTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.certificate_verify_15,
      mutate: () => undefined,
    });
    void pair.client.connect();
    await waitUntil(() => !!(pair.server as any).flight6, 3000);
    await new Promise((r) => setTimeout(r, 200));

    // Act: server が Finished の後で CertificateVerify を待っている間にリセットする
    pair.server.renegotiation();

    // Assert: リセットは新しいハンドシェイクを終了させず、再接続できる
    await expectResetIsolatedAndReconnects(pair, seen, "server", () => {
      pair.clientTransport.impair = undefined;
    });
    await pair.client.close();
    await pair.server.close();
  }, 20_000);
});

describe("e2e/self12 peer auth: renegotiation() after connect", () => {
  test.each([["client"], ["server"]] as const)(
    "%s resets first; the new handshake connects with fresh role state",
    async (side) => {
      // Arrange: 証明書を検証する DTLS 1.2 の組で一度接続する
      const pair = createDtlsPair({
        client: { verifyRemoteCertificate: () => true },
        server: { certificateRequest: true },
      });
      const seen = observeDtlsPair(pair);
      void pair.client.connect();
      await waitUntil(() => seen.clientConnected && seen.serverConnected);

      // Act: 接続済みの片側をリセットする
      pair[side].renegotiation();

      // Assert: 旧コンテキストの Flight5 / Flight6 を使わず、新しいハンドシェイクで再接続できる
      await expectResetIsolatedAndReconnects(pair, seen, side, () => {});
      await pair.client.close();
      await pair.server.close();
    },
    20_000,
  );
});
