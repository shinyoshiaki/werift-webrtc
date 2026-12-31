import { describe, expect, test } from "vitest";
import {
  DtlsServer,
  DtlsVersion,
  normalizeDtls12ClientHelloForCookie,
  type Options,
} from "../../src";
import { HandshakeType } from "../../src/handshake/const";
import { clientHelloBodyForDtls12Cookie } from "../../src/handshake/extensions/cookie";
import type { ClientHello } from "../../src/handshake/message/client/hello";
import { AlertDesc, AlertLevel, ContentType } from "../../src/record/const";
import { serializePlaintextRecord } from "../../src/record/v1_3/record";
import {
  build12ClientHello,
  certPem,
  fixedClientRandom,
  keyPem,
} from "../fixture";
import {
  createHandshakeRecord,
  RecordingTransport,
  sentHandshakeTypes,
  waitUntil,
} from "../utils";
import {
  clientHelloDatagram,
  createCookieClientHello,
  createExternalHvrListener,
  createExternalModeServer,
  createListenerClient,
  createListenerCookies,
  createRestartingListenerClient,
  deliverClientHello,
  externalModeState,
  peerA,
  peerB,
  peerKeyOf,
  unnegotiableParameters,
  wireVersions,
} from "./externalHvrListener";

/**
 * `Options.verifyHelloVerifyCookie`: an external listener answers
 * ClientHellos with its own HelloVerifyRequest and hands the cookie-bearing
 * ClientHello to a DtlsServer that only asks the verifier.
 *
 * Invariants: the server never sends a HelloVerifyRequest; only a synchronous
 * `true` commits a ClientHello (pin, Flight4), if its negotiation succeeds; the
 * verifier is asked until a ClientHello is committed, and a copy of the committed ClientHello resends the cached
 * Flight4 without it; anything else is dropped without a state change.
 */

const closeAll = (...sockets: { close: () => Promise<void> }[]) =>
  Promise.all(sockets.map((s) => s.close().catch(() => {})));

/** Let the handshake handler run up to its retransmission wait. */
const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

/** ClientHellos other than the accepted one, from the same source. */
const interferingClientHellos: {
  name: string;
  make: (cookie: Buffer) => ClientHello;
  truncate?: number;
}[] = [
  {
    name: "a 1.3 capable CH without cookie",
    make: () =>
      build12ClientHello({ supportedVersions: wireVersions.dtls13And12 }),
  },
  {
    name: "a 1.3 capable CH with the cookie",
    make: (cookie) =>
      build12ClientHello({
        cookie,
        supportedVersions: wireVersions.dtls13And12,
      }),
  },
  {
    name: "a CH without a common version",
    make: (cookie) =>
      build12ClientHello({
        cookie,
        supportedVersions: wireVersions.unsupported,
      }),
  },
  {
    name: "a CH that does not parse",
    make: (cookie) => build12ClientHello({ cookie }),
    truncate: 60,
  },
];

const serverModes: { mode: string; options: Partial<Options> }[] = [
  {
    mode: "dual-stack, datagram-address",
    options: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
  },
  {
    mode: "DTLS 1.2 only, datagram-address",
    options: { protocolVersions: [DtlsVersion.V1_2] },
  },
  {
    mode: "dual-stack, unpinned",
    options: {
      protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
      peerIdentityMode: "unpinned",
    },
  },
  {
    // No option added: a DTLS 1.2 only server is "unpinned".
    mode: "DTLS 1.2 only, default identity mode",
    options: {
      protocolVersions: [DtlsVersion.V1_2],
      peerIdentityMode: undefined,
    },
  },
  {
    mode: "DTLS 1.2 only, authenticated-single-peer",
    options: {
      protocolVersions: [DtlsVersion.V1_2],
      peerIdentityMode: "authenticated-single-peer",
    },
  },
];

/** The peer key the verifier gets for {@link peerA} from a server with `options`. */
const cookieKeyOf = (options: Partial<Options>) =>
  options.peerIdentityMode === "authenticated-single-peer"
    ? "authenticated-single-peer"
    : peerKeyOf(peerA);

const plaintextRecord = (type: number, fragment: number[]) =>
  serializePlaintextRecord(type, 0, 2, Buffer.from(fragment));

/** Datagrams a forger can send to a server still waiting for its ClientHello. */
const forgedBeforeCommit: { name: string; datagram: () => Buffer }[] = [
  {
    name: "a CH without cookie",
    datagram: () => clientHelloDatagram(build12ClientHello()),
  },
  {
    name: "a CH without cookie and common version",
    datagram: () =>
      clientHelloDatagram(
        build12ClientHello({ supportedVersions: wireVersions.unsupported }),
      ),
  },
  {
    name: "a CH, forged cookie, no common version",
    datagram: () =>
      clientHelloDatagram(
        build12ClientHello({
          cookie: Buffer.alloc(32, 7),
          supportedVersions: wireVersions.unsupported,
        }),
      ),
  },
  {
    name: "a truncated CH without cookie",
    datagram: () => clientHelloDatagram(build12ClientHello(), { truncate: 30 }),
  },
  {
    name: "a truncated CH with a forged cookie",
    datagram: () =>
      clientHelloDatagram(build12ClientHello({ cookie: Buffer.alloc(32, 7) }), {
        truncate: 30,
      }),
  },
  {
    name: "a plaintext fatal alert",
    datagram: () => plaintextRecord(ContentType.alert, [2, 40]),
  },
  {
    name: "a plaintext close_notify",
    datagram: () => plaintextRecord(ContentType.alert, [1, 0]),
  },
  {
    name: "a ChangeCipherSpec",
    datagram: () => plaintextRecord(ContentType.changeCipherSpec, [1]),
  },
];

/** Handshake message types of the records the server sent (epoch 0). */
const sentTypes = (transport: RecordingTransport) =>
  sentHandshakeTypes(transport.sent);

describe("e2e/self12: external HelloVerifyRequest listener (verifyHelloVerifyCookie)", () => {
  test("a DtlsClient connects through an external HelloVerifyRequest listener and exchanges application data", async () => {
    // Arrange: 実 UDP の外部リスナーと、そこへ向けた DtlsClient を用意する
    const listener = await createExternalHvrListener();
    const { client, transport, seen } = await createListenerClient(
      listener.address,
    );

    // Act: ハンドシェイクを開始し、両側の接続を待つ
    void client.connect();
    await waitUntil(
      () => seen.connected && [...listener.servers.values()][0]?.connected,
      8000,
    );
    const [server] = [...listener.servers.values()];
    const serverData: Buffer[] = [];
    server.onData.subscribe((data) => serverData.push(data));
    await client.send(Buffer.from("ping"));
    await server.send(Buffer.from("pong"));
    await waitUntil(() => serverData.length > 0 && seen.data.length > 0, 2000);

    // Assert: 両側が接続し、アプリケーションデータが双方向に届く
    expect(seen.connected).toBe(true);
    expect(server.connected).toBe(true);
    expect(serverData.map(String)).toEqual(["ping"]);
    expect(seen.data.map(String)).toEqual(["pong"]);
    expect(seen.errors).toEqual([]);

    // Assert: HVR はリスナーだけが送り、DtlsServer は送っていない。検証器は 1 回だけ呼ばれる
    expect(listener.seen.helloVerifyRequests).toBeGreaterThanOrEqual(1);
    expect(listener.servers.size).toBe(1);
    expect(
      sentHandshakeTypes(listener.seen.serverDatagrams).includes(
        HandshakeType.hello_verify_request_3,
      ),
    ).toBe(false);
    expect(listener.seen.verifierCalls).toHaveLength(1);
    const [{ context }] = listener.seen.verifierCalls;
    const local = transport.socket.address();
    expect(context.peerKey).toBe(`127.0.0.1:${local.port}`);
    expect(context.remoteAddress).toEqual(["127.0.0.1", local.port]);

    await closeAll(client, listener);
  }, 20_000);

  test.each([
    ["DTLS 1.3 only", [DtlsVersion.V1_3], true],
    ["dual-stack", [DtlsVersion.V1_3, DtlsVersion.V1_2], true],
    ["DTLS 1.2 only", [DtlsVersion.V1_2], false],
  ])(
    "a dual-stack external listener connects a %s client",
    async (_, protocolVersions, isDtls13) => {
      // Arrange: デュアルスタックのサーバーを作る外部リスナーと、指定バージョンのクライアントを用意する
      const listener = await createExternalHvrListener({
        serverOptions: {
          protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
        },
      });
      const { client, seen } = await createListenerClient(listener.address, {
        protocolVersions,
      });

      // Act: 接続する
      await client.connect();
      await waitUntil(() => seen.connected);

      // Assert: DTLS 1.3 を提示すれば HVR も検証器もなしに 1.3 で、しなければ HVR を経て 1.2 で接続する
      expect(seen.connected).toBe(true);
      expect(client.isDtls13).toBe(isDtls13);
      expect(listener.seen.helloVerifyRequests > 0).toBe(!isDtls13);
      expect(listener.seen.verifierCalls).toHaveLength(isDtls13 ? 0 : 1);

      await closeAll(client, listener);
    },
  );

  test("the example listener forgets a closed server, so the same address connects again", async () => {
    // Arrange: 接続済みのクライアントを用意し、そのポートを控える
    const listener = await createExternalHvrListener();
    const first = await createListenerClient(listener.address);
    await first.client.connect();
    await waitUntil(
      () =>
        first.seen.connected &&
        [...listener.servers.values()].some((s) => s.connected),
    );
    const port = first.transport.address.port;

    // Act: close_notify を送って閉じ、同じポートから新しいクライアントで接続する
    await first.client.sendAlert(AlertLevel.warning, AlertDesc.CloseNotify);
    await first.client.close();
    await waitUntil(() => listener.servers.size === 0);
    expect(listener.servers.size).toBe(0);
    const second = await createListenerClient(listener.address, {}, port);
    await second.client.connect();
    await waitUntil(() => second.seen.connected);

    // Assert: 新しいサーバーと接続する
    expect(second.transport.address.port).toBe(port);
    expect(second.seen.connected).toBe(true);
    expect(listener.seen.verifierCalls).toHaveLength(2);

    await closeAll(second.client, listener);
  });

  test("the example listener drops a server that does not connect in time", async () => {
    // Arrange: サーバーの送信をすべて落とし、接続待ちを 200 ms に縮めたリスナーを用意する
    const listener = await createExternalHvrListener({
      dropServerDatagram: () => true,
      handshakeTimeoutMs: 200,
    });
    const { client } = await createListenerClient(listener.address);
    client.connect().catch(() => {});
    await waitUntil(() => listener.servers.size === 1);
    expect(listener.servers.size).toBe(1);
    const [server] = listener.servers.values();

    // Act: クライアントを止めて待つ
    await client.close();
    await waitUntil(() => listener.servers.size === 0);

    // Assert: サーバーは閉じられ、登録も消える
    expect(listener.servers.size).toBe(0);
    expect(server.terminated).toBe(true);
    expect(listener.handshakeTimers.size).toBe(0);

    await listener.close();
  });

  test("the example listener bounds the servers that have not connected", async () => {
    // Arrange: 接続待ちを 1 台に制限したデュアルスタックのリスナーと、接続を終えない 1.3 の送信元を用意する
    let blocked = true;
    const listener = await createExternalHvrListener({
      serverOptions: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
      dropServerDatagram: () => blocked,
      maxConnectingServers: 1,
    });
    const dtls13 = { protocolVersions: [DtlsVersion.V1_3] };
    const first = await createListenerClient(listener.address, dtls13);
    first.client.connect().catch(() => {});
    await waitUntil(() => listener.servers.size === 1);

    // Act: 別の送信元から 1.3 と 1.2 の ClientHello を届ける
    const others = await Promise.all([
      createListenerClient(listener.address, dtls13),
      createListenerClient(listener.address),
    ]);
    for (const { client } of others) client.connect().catch(() => {});
    await waitUntil(() => listener.seen.helloVerifyRequests > 0);
    await new Promise((r) => setTimeout(r, 200));

    // Assert: サーバーは増えない
    expect(listener.servers.size).toBe(1);
    expect(listener.handshakeTimers.size).toBe(1);

    // Act: 最初の接続を完了させる
    blocked = false;
    await waitUntil(() => first.seen.connected && others[1].seen.connected);

    // Assert: 接続したサーバーは数えず、待っていた送信元も接続でき、タイマーは残らない
    expect(first.seen.connected).toBe(true);
    expect(others[1].seen.connected).toBe(true);
    await waitUntil(() => others[0].seen.connected);
    await waitUntil(() => listener.handshakeTimers.size === 0);
    expect(listener.handshakeTimers.size).toBe(0);

    await closeAll(first.client, ...others.map((o) => o.client), listener);
  }, 20_000);

  test("a CH2 retransmission resends the cached Flight4 without calling a single-use verifier again", async () => {
    // Arrange: 一度だけ受理する検証器と、最初の Flight4 を落とすリスナーを用意する
    const cookies = createListenerCookies();
    const used = new Set<string>();
    let flight4Waves = 0;
    let lastRandom: Buffer | undefined;
    const randomsAtFlight4: Buffer[] = [];
    const listener = await createExternalHvrListener({
      cookies,
      serverVerifier: (cookie, context) => {
        const key = cookie.toString("hex");
        if (used.has(key)) return false;
        used.add(key);
        return cookies.verify(cookie, context);
      },
      dropServerDatagram: (datagram, server) => {
        const types = sentHandshakeTypes([datagram]);
        if (!types.includes(HandshakeType.server_hello_2)) return false;
        flight4Waves++;
        const random = (server as any).cipher.localRandom.serialize();
        randomsAtFlight4.push(random);
        lastRandom = random;
        return flight4Waves === 1;
      },
    });
    const { client, seen } = await createListenerClient(listener.address);

    // Act: 最初の Flight4 が失われ、client の CH2 再送で Flight4 が再送されるまで待つ
    void client.connect();
    await waitUntil(
      () => seen.connected && [...listener.servers.values()][0]?.connected,
      15_000,
    );

    // Assert: 検証器は 1 回だけ呼ばれ、ハンドシェイクは完了する
    expect(seen.connected).toBe(true);
    expect(listener.seen.verifierCalls).toHaveLength(1);
    expect(flight4Waves).toBeGreaterThanOrEqual(2);

    // Assert: 再送された Flight4 は同じ serverRandom のまま（暗号状態を再生成しない）
    expect(randomsAtFlight4.every((r) => r.equals(randomsAtFlight4[0]))).toBe(
      true,
    );
    const [server] = [...listener.servers.values()];
    expect((server as any).cipher.localRandom.serialize()).toEqual(lastRandom);

    await closeAll(client, listener);
  }, 25_000);

  test("a peer restart through the listener asks the verifier once and switches to the new association", async () => {
    // Arrange: 外部リスナー経由で接続済みのペアを作る
    const listener = await createExternalHvrListener();
    const first = await createListenerClient(listener.address);
    void first.client.connect();
    await waitUntil(
      () =>
        first.seen.connected && [...listener.servers.values()][0]?.connected,
      8000,
    );
    const [server] = [...listener.servers.values()];
    const restarts: number[] = [];
    server.onPeerRestart.subscribe(() => restarts.push(1));
    const oldKeys = server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60);
    const hvrBefore = listener.seen.helloVerifyRequests;

    // Act: 同じ送信元ポートから新しいクライアントでハンドシェイクし直す
    const restarting = createRestartingListenerClient(first.transport);
    void restarting.client.connect();
    await waitUntil(
      () => restarts.length > 0 && restarting.seen.connected,
      8000,
    );

    // Assert: HVR はリスナーが返し、DtlsServer は送らない。検証器は再起動で 1 回だけ呼ばれる
    expect(listener.seen.helloVerifyRequests).toBeGreaterThan(hvrBefore);
    expect(
      sentHandshakeTypes(listener.seen.serverDatagrams).includes(
        HandshakeType.hello_verify_request_3,
      ),
    ).toBe(false);
    expect(listener.seen.verifierCalls).toHaveLength(2);
    expect(listener.servers.size).toBe(1);

    // Assert: 新しい association の鍵に切り替わり、新しいクライアントと一致する
    expect(restarts).toHaveLength(1);
    const newKeys = server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60);
    expect(newKeys.equals(oldKeys)).toBe(false);
    expect(newKeys).toEqual(
      restarting.client.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60),
    );

    await closeAll(restarting.client, first.client, listener);
  }, 20_000);
  test("after connect a ClientHello without a cookie or with a rejected cookie gets no HelloVerifyRequest and starts no successor", async () => {
    // Arrange: 外部リスナー経由で接続済みのサーバーを用意する
    const listener = await createExternalHvrListener();
    const { client, transport, seen } = await createListenerClient(
      listener.address,
    );
    void client.connect();
    await waitUntil(
      () => seen.connected && [...listener.servers.values()][0]?.connected,
      8000,
    );
    const [server] = [...listener.servers.values()];
    const peer: [string, number] = [
      "127.0.0.1",
      transport.socket.address().port,
    ];
    const sentBefore = listener.seen.serverDatagrams.length;
    const callsBefore = listener.seen.verifierCalls.length;
    const keys = server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60);
    const forged = Buffer.alloc(32, 9);

    // Act: 同じ送信元から cookie なし、偽造 cookie 付きの ClientHello を直接渡す
    for (const cookie of [Buffer.alloc(0), forged]) {
      (server as any).udpOnMessage(
        createHandshakeRecord(build12ClientHello({ cookie }).toFragment(), {
          sequenceNumber: 9,
        }),
        peer,
      );
    }
    await new Promise((r) => setTimeout(r, 100));

    // Assert: 何も送らず、後継ハンドシェイクも始めず、検証器は偽造 cookie で 1 回だけ呼ばれる
    expect(listener.seen.serverDatagrams).toHaveLength(sentBefore);
    expect((server as any).peerRestart).toBeUndefined();
    expect(listener.seen.verifierCalls).toHaveLength(callsBefore + 1);
    expect(listener.seen.verifierCalls.at(-1)?.cookie).toEqual(forged);
    expect(server.connected).toBe(true);
    expect(server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60)).toEqual(
      keys,
    );

    await closeAll(client, listener);
  }, 20_000);
});

describe("e2e/self12: verifyHelloVerifyCookie input handling", () => {
  test("a ClientHello without a cookie is dropped without a HelloVerifyRequest or a verifier call", async () => {
    // Arrange: 外部モードのサーバーと、cookie なしの CH1 を用意する
    const { server, transport, cookies, calls } = createExternalModeServer();
    const { ch1 } = createCookieClientHello(cookies, peerA);
    const before = externalModeState(server);

    // Act: cookie なしの ClientHello を渡す
    await deliverClientHello(server, ch1, peerA);

    // Assert: 何も送らず、検証器も呼ばず、状態は変わらない
    expect(transport.sent).toEqual([]);
    expect(calls).toEqual([]);
    expect(externalModeState(server)).toEqual(before);

    await server.close();
  });

  test.each([
    ["false", () => false],
    [
      "a throw",
      () => {
        throw new Error("verifier failure");
      },
    ],
    ["a resolved Promise of true", () => Promise.resolve(true)],
    ["a rejected Promise", () => Promise.reject(new Error("async failure"))],
    ["1", () => 1],
    ['"true"', () => "true"],
    [
      "an object whose then getter throws",
      () => ({
        // biome-ignore lint/suspicious/noThenProperty: the value under test
        get then() {
          throw new Error("then getter failure");
        },
      }),
    ],
  ])(
    "a ClientHello the verifier does not accept with true changes nothing (%s)",
    async (_, verifier) => {
      // Arrange: 指定の値を返す検証器と、正しい cookie 付き CH2 を用意する
      const { server, transport, cookies, calls } = createExternalModeServer({
        verifier,
      });
      const { ch2 } = createCookieClientHello(cookies, peerA);
      const before = externalModeState(server);

      // Act: CH2 を渡す（例外は handleHandshakes の外へ出ないこと）
      await expect(deliverClientHello(server, ch2, peerA)).resolves.toBe(
        undefined,
      );
      await new Promise((r) => setTimeout(r, 20));

      // Assert: 検証器は 1 回だけ呼ばれ、HVR も Flight4 も送らず、commit も pin もしない
      expect(calls).toHaveLength(1);
      expect(transport.sent).toEqual([]);
      expect(externalModeState(server)).toEqual(before);
      expect(server.terminated).toBe(false);
      expect(transport.closed).toBe(false);

      await server.close();
    },
  );

  test("the example verifier rejects another source, other ClientHello parameters and an expired cookie, and accepts the genuine CH2", async () => {
    // Arrange: 時計を操作できる例の検証器と、A 向けに発行した cookie を用意する
    const clock = { now: 1_000_000 };
    const cookies = createListenerCookies({
      maxAgeSec: 60,
      nowSec: () => clock.now,
    });
    const { server, transport, calls } = createExternalModeServer({ cookies });
    const random = fixedClientRandom();
    const { cookie } = createCookieClientHello(cookies, peerA, { random });
    const otherSuites = build12ClientHello({
      random,
      cookie,
      ciphers: [0xc02f, 0xcca8],
    });
    const otherExtensions = build12ClientHello({ random, cookie, ems: true });
    const genuine = build12ClientHello({ random, cookie });
    const before = externalModeState(server);

    // Act: 別の送信元、cipher suites / extensions を変えた CH2、期限切れの cookie を順に渡す
    await deliverClientHello(server, genuine, peerB);
    await deliverClientHello(server, otherSuites, peerA);
    await deliverClientHello(server, otherExtensions, peerA);
    clock.now += 61;
    await deliverClientHello(server, genuine, peerA);

    // Assert: どれも拒否され、送信も状態変化もない
    expect(calls).toHaveLength(4);
    expect(transport.sent).toEqual([]);
    expect(externalModeState(server)).toEqual(before);

    // Act: 期限内に正規の CH2 を渡す
    clock.now -= 61;
    await deliverClientHello(server, genuine, peerA);

    // Assert: 正規の CH2 だけが commit され、A に pin されて Flight4 が送られる
    expect(calls).toHaveLength(5);
    expect(calls[4].context.peerKey).toBe(peerKeyOf(peerA));
    expect((server as any).dtls.clientHelloCommitted).toBe(true);
    expect((server as any).transport.pinnedPeer).toEqual(peerA);
    expect(sentTypes(transport)).toContain(HandshakeType.server_hello_2);
    expect(sentTypes(transport)).not.toContain(
      HandshakeType.hello_verify_request_3,
    );

    await server.close();
  });

  test("after the commit another cookie, source or ClientHello is dropped without calling the verifier", async () => {
    // Arrange: 正規の CH2 で commit 済みのサーバーを用意する
    const { server, transport, cookies, calls } = createExternalModeServer();
    const random = fixedClientRandom();
    const { ch2, cookie } = createCookieClientHello(cookies, peerA, { random });
    await deliverClientHello(server, ch2, peerA);
    const committed = externalModeState(server);
    const sentAfterCommit = transport.sent.length;
    const anotherCookie = createCookieClientHello(cookies, peerA, {
      random,
    }).cookie;
    anotherCookie[31] ^= 0xff;

    // Act: 別の cookie、別の送信元、別の body（EMS 追加）の CH2 を渡す
    await deliverClientHello(
      server,
      build12ClientHello({ random, cookie: anotherCookie }),
      peerA,
    );
    await deliverClientHello(server, ch2, peerB);
    await deliverClientHello(
      server,
      build12ClientHello({ random, cookie, ems: true }),
      peerA,
    );

    // Assert: 検証器は commit 時の 1 回だけで、Flight4 の再送もなく状態は不変
    expect(calls).toHaveLength(1);
    expect(transport.sent).toHaveLength(sentAfterCommit);
    expect(externalModeState(server)).toEqual(committed);

    // Act: commit した CH2 と同一のものを再送する
    await deliverClientHello(server, ch2, peerA);

    // Assert: 検証器を呼ばずにキャッシュ済み Flight4 を再送し、暗号状態は変わらない
    expect(calls).toHaveLength(1);
    expect(transport.sent.length).toBeGreaterThan(sentAfterCommit);
    expect(sentHandshakeTypes(transport.sent.slice(sentAfterCommit))).toContain(
      HandshakeType.server_hello_2,
    );
    expect(externalModeState(server)).toEqual(committed);

    await server.close();
  });

  test("a verifier that writes into the Buffers it gets does not change the committed ClientHello or Flight4", async () => {
    // Arrange: 受け取った cookie と ClientHello を書き換える検証器を用意する
    const cookies = createListenerCookies();
    const { server, transport, calls } = createExternalModeServer({
      cookies,
      verifier: (cookie, context) => {
        const ok = cookies.verify(cookie, context);
        cookie.fill(0);
        context.clientHello.fill(0);
        return ok;
      },
    });
    const { ch2, cookie } = createCookieClientHello(cookies, peerA);

    // Act: CH2 を渡し、その後同一の CH2 を再送する
    await deliverClientHello(server, ch2, peerA);
    const sentAfterCommit = transport.sent.length;
    await deliverClientHello(server, ch2, peerA);

    // Assert: commit された cookie / ClientHello は受信したままで、再送は Flight4 を返す
    const dtls = (server as any).dtls;
    expect(calls).toHaveLength(1);
    expect(dtls.cookie).toEqual(cookie);
    expect(dtls.externallyVerifiedClientHello.cookie).toEqual(cookie);
    expect(dtls.externallyVerifiedClientHello.clientHello).toEqual(
      ch2.serialize(),
    );
    expect(
      (server as any).cipher.remoteRandom.serialize().equals(Buffer.alloc(32)),
    ).toBe(false);
    expect(sentHandshakeTypes(transport.sent.slice(sentAfterCommit))).toContain(
      HandshakeType.server_hello_2,
    );

    await server.close();
  });

  test("a ClientHello handed over from inside the verifier is dropped and the outer one commits", async () => {
    // Arrange: 呼ばれるたびに、同じ CH2 を同じサーバーへ同期で渡し直す検証器を用意する
    const cookies = createListenerCookies();
    const { ch2 } = createCookieClientHello(cookies, peerA);
    const nested: Promise<void>[] = [];
    let remaining = 3;
    const { server, transport, calls } = createExternalModeServer({
      cookies,
      verifier: (cookie, context) => {
        if (remaining-- > 0) {
          nested.push(deliverClientHello(server, ch2, peerA));
        }
        return cookies.verify(cookie, context);
      },
    });

    // Act: CH2 を 1 回渡す
    await deliverClientHello(server, ch2, peerA);
    await Promise.all(nested);

    // Assert: 検証器は 1 回だけ呼ばれ、外側の CH2 が commit されて Flight4 は 1 回だけ送られる
    expect(calls).toHaveLength(1);
    expect(nested).toHaveLength(1);
    expect((server as any).dtls.clientHelloCommitted).toBe(true);
    expect(
      sentTypes(transport).filter((t) => t === HandshakeType.server_hello_2),
    ).toHaveLength(1);

    await server.close();
  });

  test("a ClientHello after close(), from an old RX generation, or while the verifier closes the server changes nothing", async () => {
    // Arrange: close 済み、generation 2 を期待する、検証器の中で close する、検証器の中で generation を進めるサーバー
    const generation = { current: 1 };
    const closed = createExternalModeServer();
    await closed.server.close();
    const stale = createExternalModeServer();
    stale.server.setExpectedRxGeneration(() => generation.current);
    const selfClosing = createExternalModeServer({
      verifier: (cookie, context) => {
        void selfClosing.server.close();
        return selfClosing.cookies.verify(cookie, context);
      },
    });
    const bumping = createExternalModeServer({
      verifier: (cookie, context) => {
        generation.current = 3;
        return bumping.cookies.verify(cookie, context);
      },
    });
    bumping.server.setExpectedRxGeneration(() => generation.current);
    const deliver = (
      target: ReturnType<typeof createExternalModeServer>,
      rxGeneration?: number,
    ) =>
      deliverClientHello(
        target.server,
        createCookieClientHello(target.cookies, peerA).ch2,
        peerA,
        { rxGeneration },
      );

    // Act: 各サーバーに正しい cookie 付きの CH2 を渡す（例外が出ないこと）
    await expect(deliver(closed)).resolves.toBe(undefined);
    generation.current = 2;
    await expect(deliver(stale, 1)).resolves.toBe(undefined);
    await expect(deliver(selfClosing)).resolves.toBe(undefined);
    await expect(deliver(bumping, 2)).resolves.toBe(undefined);

    // Assert: どのサーバーも commit / pin / Flight4 をしない
    for (const target of [closed, stale, selfClosing, bumping]) {
      expect(target.transport.sent).toEqual([]);
      expect((target.server as any).dtls.clientHelloCommitted).toBe(false);
      expect((target.server as any).transport.pinnedPeer).toBeUndefined();
    }
    // Assert: close 済み / 古い generation では検証器を呼ばず、検証中の close / generation 変更は 1 回の呼び出しで止まる
    expect(closed.calls).toEqual([]);
    expect(stale.calls).toEqual([]);
    expect(selfClosing.calls).toHaveLength(1);
    expect(bumping.calls).toHaveLength(1);

    await closeAll(stale.server, bumping.server);
  });

  test("a dual-stack server applies the verifier to a DTLS 1.2 ClientHello", async () => {
    // Arrange: [V1_3, V1_2] の外部モードサーバーと DTLS 1.2 の CH2 を用意する
    const { server, transport, cookies, calls } = createExternalModeServer({
      options: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
    });
    const { ch1, ch2 } = createCookieClientHello(cookies, peerA);

    // Act: cookie なしの CH1、続いて cookie 付きの CH2 を渡す
    await deliverClientHello(server, ch1, peerA);
    await deliverClientHello(server, ch2, peerA);

    // Assert: HVR は送らず、検証器が受理した CH2 で Flight4 を送る
    expect(calls).toHaveLength(1);
    expect(sentTypes(transport)).not.toContain(
      HandshakeType.hello_verify_request_3,
    );
    expect(sentTypes(transport)).toContain(HandshakeType.server_hello_2);

    await server.close();
  });

  test.each(
    forgedBeforeCommit.flatMap((c) => serverModes.map((m) => ({ ...c, ...m }))),
  )(
    "before the commit $name is dropped and the genuine ClientHello commits ($mode)",
    async ({ datagram, options }) => {
      // Arrange: 正規の ClientHello を待つ、未 commit のサーバーを用意する
      const { server, transport, cookies, calls } = createExternalModeServer({
        options,
      });
      const errors: Error[] = [];
      server.onError.subscribe((error) => errors.push(error));
      const { ch2 } = createCookieClientHello(
        cookies,
        peerA,
        {},
        cookieKeyOf(options),
      );
      const before = externalModeState(server);

      // Act: 偽装データグラムを 1 つ渡す
      transport.onData(datagram(), peerA);
      await settle();

      // Assert: 検証器を呼ばず、Alert も含め何も送らず、サーバーは終了しない
      expect(calls).toEqual([]);
      expect(transport.sent).toEqual([]);
      expect(errors).toEqual([]);
      expect(externalModeState(server)).toEqual(before);

      // Act: 正規の cookie 付き ClientHello を渡す
      transport.onData(clientHelloDatagram(ch2, { recordSequence: 3 }), peerA);
      await settle();

      // Assert: 検証器が 1 回呼ばれて commit し、Flight4 を送る
      expect(calls).toHaveLength(1);
      expect(externalModeState(server)).toMatchObject({
        clientHelloCommitted: true,
        tornDown: false,
      });
      expect(sentTypes(transport)).toContain(HandshakeType.server_hello_2);

      await server.close();
    },
  );

  test.each(
    serverModes.map((m) => ({
      ...m,
      // unpinned / 単一ピアでは交渉の失敗は致命的、datagram-address では待ち受けを続ける
      keepsWaiting: m.mode.endsWith("datagram-address"),
    })),
  )(
    "an accepted ClientHello whose negotiation fails is not committed ($mode)",
    async ({ options, keepsWaiting }) => {
      // Arrange: 正しい cookie を持つが共通の暗号スイートがない ClientHello を用意する
      const { server, transport, cookies, calls } = createExternalModeServer({
        options,
      });
      const errors: Error[] = [];
      server.onError.subscribe((error) => errors.push(error));
      const cookieKey = cookieKeyOf(options);
      const { ch2: unnegotiable } = createCookieClientHello(
        cookies,
        peerA,
        unnegotiableParameters.cipherSuite,
        cookieKey,
      );
      const before = externalModeState(server);

      // Act: 同じ ClientHello を 3 回渡す
      for (const recordSequence of [1, 2, 3]) {
        transport.onData(
          clientHelloDatagram(unnegotiable, { recordSequence }),
          peerA,
        );
        await settle();
      }

      if (!keepsWaiting) {
        // Assert: 検証器は 1 回だけ呼ばれ、handshake_failure で終了する
        expect(calls).toHaveLength(1);
        expect(errors).toHaveLength(1);
        expect(server.terminated).toBe(true);
        expect(externalModeState(server).clientHelloCommitted).toBe(false);
        expect(sentTypes(transport)).toEqual([]);
        await server.close();
        return;
      }
      // Assert: 検証器は毎回呼ばれ、何も送らず、エラーも通知せず、状態も変わらない
      expect(calls).toHaveLength(3);
      expect(transport.sent).toEqual([]);
      expect(errors).toEqual([]);
      expect(externalModeState(server)).toEqual(before);

      // Act: 交渉できる正規の ClientHello を渡す
      const { ch2 } = createCookieClientHello(cookies, peerA, {}, cookieKey);
      transport.onData(clientHelloDatagram(ch2, { recordSequence: 4 }), peerA);
      await settle();

      // Assert: commit して Flight4 を送る
      expect(calls).toHaveLength(4);
      expect(externalModeState(server).clientHelloCommitted).toBe(true);
      expect(sentTypes(transport)).toContain(HandshakeType.server_hello_2);

      await server.close();
    },
  );

  test("a dual-stack server starts DTLS 1.3 for a ClientHello that selects it before the commit, without the verifier", async () => {
    // Arrange: 未 commit のデュアルスタックの外部モードサーバーを用意する
    const { server, transport, calls } = createExternalModeServer({
      options: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
    });

    // Act: DTLS 1.3 を提示する ClientHello を渡す
    transport.onData(
      clientHelloDatagram(
        build12ClientHello({ supportedVersions: wireVersions.dtls13And12 }),
      ),
      peerA,
    );
    await settle();

    // Assert: 検証器を呼ばずに DTLS 1.3 のエンジンへ渡す
    expect(calls).toEqual([]);
    expect(externalModeState(server).engine13Started).toBe(true);

    await server.close();
  });

  test.each(
    interferingClientHellos.flatMap((c) =>
      serverModes.map((m) => ({ ...c, ...m })),
    ),
  )(
    "after the commit $name is dropped and the committed handshake goes on ($mode)",
    async ({ make, truncate, options }) => {
      // Arrange: 正規の CH2 を受信経路から受理させ、Flight4 を送信済みのサーバーを用意する
      const { server, transport, cookies, calls } = createExternalModeServer({
        options,
      });
      const { ch2, cookie } = createCookieClientHello(
        cookies,
        peerA,
        {},
        cookieKeyOf(options),
      );
      transport.onData(clientHelloDatagram(ch2), peerA);
      await settle();
      const flight4 = sentTypes(transport);
      expect(flight4).toContain(HandshakeType.server_hello_2);
      const committed = externalModeState(server);
      const sent = transport.sent.length;

      // Act: 同じ送信元から別の ClientHello を渡す
      transport.onData(
        clientHelloDatagram(make(cookie), { recordSequence: 2, truncate }),
        peerA,
      );
      await settle();

      // Assert: 検証器も DTLS 1.3 エンジンも動かず、Alert も含め何も送らず、状態は変わらない
      expect(calls).toHaveLength(1);
      expect(transport.sent).toHaveLength(sent);
      expect(externalModeState(server)).toEqual(committed);

      // Act: 正規の CH2 を再送する
      transport.onData(clientHelloDatagram(ch2, { recordSequence: 3 }), peerA);
      await settle();

      // Assert: キャッシュ済み Flight4 が再送される
      expect(sentHandshakeTypes(transport.sent.slice(sent))).toEqual(flight4);
      expect(externalModeState(server)).toEqual(committed);

      await server.close();
    },
  );

  test.each(
    interferingClientHellos.flatMap((c) =>
      serverModes.map((m) => ({ ...c, ...m })),
    ),
  )(
    "$name handed over from inside the verifier is dropped and the outer ClientHello commits ($mode)",
    async ({ make, truncate, options }) => {
      // Arrange: 呼ばれると別の ClientHello を同じ受信経路へ同期で渡してから受理する検証器を用意する
      const cookies = createListenerCookies();
      const { ch2, cookie } = createCookieClientHello(
        cookies,
        peerA,
        {},
        cookieKeyOf(options),
      );
      const { server, transport, calls } = createExternalModeServer({
        cookies,
        options,
        verifier: () => {
          transport.onData(
            clientHelloDatagram(make(cookie), { recordSequence: 2, truncate }),
            peerA,
          );
          return true;
        },
      });

      // Act: 正規の CH2 を渡す
      transport.onData(clientHelloDatagram(ch2), peerA);
      await settle();

      // Assert: 外側の CH2 だけが commit され、DTLS 1.3 エンジンは起動せず Flight4 が送られる
      expect(calls).toHaveLength(1);
      expect(externalModeState(server)).toMatchObject({
        clientHelloCommitted: true,
        cookie,
        engine13Started: false,
        tornDown: false,
        alertSent: false,
      });
      expect(sentTypes(transport)).toContain(HandshakeType.server_hello_2);

      await server.close();
    },
  );

  test.each([
    [
      "protocolVersions [V1_3]",
      {
        protocolVersions: [DtlsVersion.V1_3],
        verifyHelloVerifyCookie: () => true,
      },
      /DTLS 1\.2 only/,
    ],
    [
      "not a function",
      { verifyHelloVerifyCookie: true as unknown as () => boolean },
      /must be a function/,
    ],
  ])(
    "verifyHelloVerifyCookie is rejected in the constructor when it cannot apply (%s)",
    (_, options, message) => {
      // Act / Assert: コンストラクタで throw する
      expect(
        () =>
          new DtlsServer({
            transport: new RecordingTransport(),
            cert: certPem,
            key: keyPem,
            ...options,
          }),
      ).toThrow(message);
    },
  );

  test("normalizeDtls12ClientHelloForCookie maps the first and the cookie-bearing ClientHello to the same bytes", () => {
    // Arrange: cookie と random だけが異なる CH1 / CH2 と、パラメータが異なる CH を用意する
    const ch1 = build12ClientHello({ random: fixedClientRandom() });
    const ch2 = build12ClientHello({
      random: fixedClientRandom(),
      cookie: Buffer.alloc(32, 7),
    });
    const other = build12ClientHello({ ems: true });

    // Act: 正規化する
    const [n1, n2, n3] = [ch1, ch2, other].map((ch) =>
      normalizeDtls12ClientHelloForCookie(ch.serialize()),
    );

    const trailing = normalizeDtls12ClientHelloForCookie(
      Buffer.concat([ch1.serialize(), Buffer.from([0])]),
    );

    // Assert: CH1 と CH2 は一致し、パラメータが異なる CH は一致しない。壊れた入力は throw する
    expect(n1).toEqual(n2);
    expect(n3.equals(n1)).toBe(false);
    // Assert: cookie と random 以外の受信バイトはそのまま残る（末尾の余分なバイトも区別する）
    expect(n1).toEqual(clientHelloBodyForDtls12Cookie(ch1.serialize()));
    expect(trailing).toEqual(Buffer.concat([n1, Buffer.from([0])]));
    expect(() =>
      normalizeDtls12ClientHelloForCookie(Buffer.from([1, 2, 3])),
    ).toThrow();
  });
});
