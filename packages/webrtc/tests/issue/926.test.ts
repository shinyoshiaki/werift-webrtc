import { vi } from "vitest";

import type { Connection } from "../../../ice/src";
import { connectionDatagramEvent } from "../../../ice/src/internal/datagram";
import { RTCDtlsFingerprint, RTCDtlsParameters } from "../../src";
import {
  EARLY_CLIENT_HELLO_LIMITS,
  EarlyClientHelloCache,
  isClientHelloDatagram,
} from "../../src/transport/dtls-early-handshake";
import { createDtlsTransport } from "../fixture";
import {
  authenticatedContext,
  CLIENT_SIDES,
  clientHelloRecord,
  connectInOrder,
  createPeers,
  DTLS_VARIANTS,
  dtlsOf,
  fakePair,
  holdStart,
  negotiate,
  recordFirstClientHelloSends,
  START_ORDERS,
} from "./926.helpers";

/**
 * Issue #926: 通常 (非 SPED) の DTLS client は ICE connected 後すぐに
 * ClientHello を送る (固定 100ms 待機なし)。DTLS server の socket ができる
 * 前に届いた ClientHello は RTCDtlsTransport が保持し、server の開始時に
 * 処理する (libwebrtc の cached_client_hello_ と同じ考え方)。
 * 判定は時間しきい値ではなく、ClientHello の送信回数 (再送がないこと) と
 * 保持・注入の統計で行う。
 */
describe("issue 926: the first ClientHello is not lost when the DTLS server starts late", () => {
  const matrix = DTLS_VARIANTS.flatMap((variant) =>
    CLIENT_SIDES.flatMap((side) =>
      START_ORDERS.map((startOrder) => ({
        ...side,
        variant: variant.name,
        dtls: variant.dtls,
        startOrder,
      })),
    ),
  );

  test.each(matrix)(
    "$variant, DTLS client = $clientSide, $startOrder: the handshake completes without a ClientHello retransmission",
    async ({ dtls, answerSetup, startOrder }) => {
      // Arrange / Act: startOrder の順で DTLS を開始させ、DataChannel を開いて往復させる。
      const result = await connectInOrder({ dtls, answerSetup, startOrder });

      // Assert: メッセージが往復し、最初の ClientHello の各断片は 1 回だけ送られた (再送なし)。
      expect(result.echoed).toBe("ping");
      expect(result.serverRole).toBe("server");
      expect(result.clientHelloSends.length).toBeGreaterThan(0);
      for (const [, count] of result.clientHelloSends) {
        expect(count).toBe(1);
      }
      if (startOrder === "server-late") {
        // Assert: server の開始前に ClientHello を保持し、開始時に保持分をすべて注入した
        // (断片化された ClientHello の後続断片は、開始後なら通常経路で届く)。
        expect(result.heldBeforeStart).toBeGreaterThanOrEqual(1);
        expect(result.serverCache).toMatchObject({
          datagrams: 0,
          injected: result.serverCache.stored,
          discarded: 0,
          droppedDatagrams: 0,
          closed: true,
        });
        expect(result.serverCache.injected).toBeGreaterThanOrEqual(1);
      } else {
        // Assert: server が先に開始したので何も保持せず、通常の受信経路で処理した。
        expect(result.serverCache).toMatchObject({
          stored: 0,
          injected: 0,
          closed: true,
        });
      }
    },
    20_000,
  );

  test.each(DTLS_VARIANTS)(
    "$name: a ClientHello delivered again through the live path right after the injection does not break the handshake",
    async ({ dtls }) => {
      // Arrange / Act: server を遅らせて ClientHello を保持させ、注入の直後に同じ
      // ClientHello を ICE の通常経路からもう一度届ける (二重配送)。
      const result = await connectInOrder({
        dtls,
        answerSetup: "active",
        startOrder: "server-late",
        replayClientHelloAfterStart: true,
      });

      // Assert: 重複した ClientHello は冪等に扱われ、再送なしで接続してメッセージが往復する。
      expect(result.echoed).toBe("ping");
      expect(result.serverCache.injected).toBeGreaterThanOrEqual(1);
      for (const [, count] of result.clientHelloSends) {
        expect(count).toBe(1);
      }
    },
    20_000,
  );

  test("the DTLS client sends its ClientHello without waiting for a timer", async () => {
    // Arrange: DTLS client (answerer) の開始を保留し、DTLS server (offerer) を先に開始させる。
    const peers = createPeers();
    const { offerer, answerer } = peers;
    try {
      offerer.createDataChannel("926");
      let sends!: ReturnType<typeof recordFirstClientHelloSends>;
      let releaseHeldStart!: () => void;
      let held!: ReturnType<typeof holdStart>;
      await negotiate(offerer, answerer, {
        answerSetup: "active",
        beforeConnect: () => {
          sends = recordFirstClientHelloSends(answerer);
          held = holdStart(
            dtlsOf(answerer),
            new Promise<void>((resolve) => {
              releaseHeldStart = resolve;
            }),
          );
        },
      });
      // ICE connected で transport activation が client の start() を呼ぶまで待つ。
      await held.startRequested;
      const server = dtlsOf(offerer);
      if (server.state !== "connecting") {
        await server.onStateChange.watch((state) => state === "connecting");
      }

      // Act: ICE connected 済みの DTLS client の handshake を開始する。
      const started = held.original();
      const sentSynchronously = sends.counts();
      releaseHeldStart();
      await started;

      // Assert: start() の同期部分で ClientHello が ICE へ渡っている
      // (タイマーも他のイベントループの順番も待たない)。再送もない。
      expect(sentSynchronously).toEqual([[0, 1]]);
      expect(dtlsOf(answerer).state).toBe("connected");
      expect(sends.counts()).toEqual([[0, 1]]);
    } finally {
      await peers.close();
    }
  }, 20_000);
});

describe("EarlyClientHelloCache", () => {
  test("only an epoch-0 ClientHello datagram is recognized", () => {
    // Arrange: ClientHello と、それ以外の DTLS / 非 DTLS datagram。
    const clientHello = clientHelloRecord();
    const serverHello = Buffer.from(clientHello);
    serverHello[13] = 2;
    const epoch1 = Buffer.from(clientHello);
    epoch1.writeUInt16BE(1, 3);
    const applicationData = Buffer.from(clientHello);
    applicationData[0] = 23;

    // Act / Assert: epoch 0 の handshake record で msg_type が client_hello のものだけ。
    expect(isClientHelloDatagram(clientHello)).toBe(true);
    expect(isClientHelloDatagram(serverHello)).toBe(false);
    expect(isClientHelloDatagram(epoch1)).toBe(false);
    expect(isClientHelloDatagram(applicationData)).toBe(false);
    expect(isClientHelloDatagram(clientHello.subarray(0, 20))).toBe(false);
    expect(isClientHelloDatagram(Buffer.from([0x80, 0x60, 0, 1]))).toBe(false);
  });

  test("a ClientHello from an unauthenticated pair, another 5-tuple, the previous selected pair or another generation is not held", () => {
    // Arrange: 現行世代 0 の cache。
    const cache = new EarlyClientHelloCache();
    const bytes = clientHelloRecord();
    const pair = fakePair(["192.0.2.1", 5000]);

    // Act: 条件を 1 つずつ外した ClientHello を渡す。
    const offered = [
      cache.offer(authenticatedContext(bytes, { authenticated: false }), 0),
      cache.offer(authenticatedContext(bytes, { pair: undefined }), 0),
      cache.offer(
        authenticatedContext(bytes, { pair, source: ["192.0.2.1", 5001] }),
        0,
      ),
      cache.offer(
        authenticatedContext(bytes, {
          authenticated: false,
          fromPreviousSelectedPair: true,
        }),
        0,
      ),
      cache.offer(authenticatedContext(bytes, { generation: 1 }), 0),
      cache.offer(authenticatedContext(Buffer.from([0x16, 0xfe])), 0),
    ];

    // Assert: どれも保持しない。
    expect(offered).toEqual([false, false, false, false, false, false]);
    expect(cache.snapshot()).toMatchObject({ datagrams: 0, stored: 0 });
  });

  test("a retransmission of a held datagram is not held twice", () => {
    // Arrange: 同じ ClientHello を record seq だけ変えて 2 回送る (再送)。
    const cache = new EarlyClientHelloCache();
    const first = authenticatedContext(clientHelloRecord({ recordSeq: 0 }));
    const retransmission = authenticatedContext(
      clientHelloRecord({ recordSeq: 1 }),
      { pair: first.pair, source: first.source },
    );

    // Act: 両方を渡す。
    cache.offer(first, 0);
    cache.offer(retransmission, 0);

    // Assert: 保持は 1 つで、再送は重複として数える。
    expect(cache.snapshot()).toMatchObject({
      datagrams: 1,
      stored: 1,
      duplicates: 1,
    });
  });

  test("the datagram and byte limits drop the newest datagrams and count them", () => {
    // Arrange: 断片 (fragment_offset 違い) を上限より 1 つ多く用意する。
    const count = EARLY_CLIENT_HELLO_LIMITS.maxDatagrams + 1;
    const contexts = Array.from({ length: count }, (_, i) =>
      authenticatedContext(clientHelloRecord({ fragmentOffset: i * 32 })),
    );
    const byBytes = new EarlyClientHelloCache({ maxBytes: 120 });
    const big = authenticatedContext(
      clientHelloRecord({ body: Buffer.alloc(80, 2) }),
    );
    const small = authenticatedContext(clientHelloRecord());

    // Act: 数の上限とバイト数の上限をそれぞれ超えるまで渡す。
    const byCount = new EarlyClientHelloCache();
    const offered = contexts.map((ctx) => byCount.offer(ctx, 0));
    byBytes.offer(big, 0);
    byBytes.offer(small, 0);

    // Assert: 古いものを残し、上限を超えた新しいものを落として数える。
    expect(offered).toEqual([...Array(count - 1).fill(true), false]);
    expect(byCount.snapshot()).toMatchObject({
      datagrams: EARLY_CLIENT_HELLO_LIMITS.maxDatagrams,
      droppedDatagrams: 1,
      droppedBytes: contexts[count - 1].bytes.length,
    });
    expect(byBytes.snapshot()).toMatchObject({
      datagrams: 1,
      bytes: big.bytes.length,
      droppedDatagrams: 1,
      droppedBytes: small.bytes.length,
    });
  });

  test("the retention timer drops what the cache holds", () => {
    vi.useFakeTimers();
    try {
      // Arrange: ClientHello を 1 つ保持した cache。
      const cache = new EarlyClientHelloCache();
      cache.offer(authenticatedContext(clientHelloRecord()), 0);

      // Act: 保持時間の上限まで進める。
      vi.advanceTimersByTime(EARLY_CLIENT_HELLO_LIMITS.retentionMs - 1);
      const beforeExpiry = cache.snapshot().datagrams;
      vi.advanceTimersByTime(1);

      // Assert: 期限で破棄し、タイマーも残らない。期限後に届いたものは再び保持できる。
      expect(beforeExpiry).toBe(1);
      expect(cache.snapshot()).toMatchObject({ datagrams: 0, discarded: 1 });
      expect(vi.getTimerCount()).toBe(0);
      expect(cache.offer(authenticatedContext(clientHelloRecord()), 0)).toBe(
        true,
      );
      cache.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("drain injects only datagrams of the live generation whose pair is still in the checklist", () => {
    // Arrange: 2 つの pair から 1 つずつ ClientHello 断片を保持する。
    const cache = new EarlyClientHelloCache();
    const live = authenticatedContext(clientHelloRecord());
    const retired = authenticatedContext(
      clientHelloRecord({ fragmentOffset: 32 }),
      { source: ["192.0.2.2", 5000] },
    );
    cache.offer(live, 0);
    cache.offer(retired, 0);
    const delivered: Buffer[] = [];

    // Act: retired の pair が checklist から消えた状態で注入する。
    cache.drain(
      0,
      (pair) => pair === live.pair,
      (ctx) => delivered.push(ctx.bytes),
    );

    // Assert: checklist に残る pair の分だけを注入し、cache は閉じる。
    expect(delivered).toEqual([live.bytes]);
    expect(cache.snapshot()).toMatchObject({
      datagrams: 0,
      injected: 1,
      discarded: 1,
      closed: true,
    });
    expect(cache.offer(live, 0)).toBe(false);
  });

  test("a held datagram is a copy of the received buffer", () => {
    // Arrange: ICE が受信バッファを再利用する想定で、保持後に元のバッファを書き換える。
    const cache = new EarlyClientHelloCache();
    const received = clientHelloRecord();
    const expected = Buffer.from(received);
    cache.offer(authenticatedContext(received), 0);
    const delivered: Buffer[] = [];

    // Act: バッファを上書きしてから注入する。
    received.fill(0);
    cache.drain(
      0,
      () => true,
      (ctx) => delivered.push(ctx.bytes),
    );

    // Assert: 注入されるのは保持した時点の内容。
    expect(delivered).toEqual([expected]);
  });

  test("drain does not inject a datagram whose pair is no longer authenticated", () => {
    // Arrange: 認証済みの pair から届いた ClientHello を保持する。
    const cache = new EarlyClientHelloCache();
    const ctx = authenticatedContext(clientHelloRecord());
    cache.offer(ctx, 0);
    const delivered: Buffer[] = [];

    // Act: 保持中に pair の認証根拠が失われた状態で注入する。
    (ctx.pair as unknown as { requestsReceived: number }).requestsReceived = 0;
    cache.drain(
      0,
      () => true,
      (held) => delivered.push(held.bytes),
    );

    // Assert: 到着時の認証結果を信用せず、何も注入しない。
    expect(delivered).toEqual([]);
    expect(cache.snapshot()).toMatchObject({ injected: 0, discarded: 1 });
  });

  test("drain injects nothing when the generation changed", () => {
    // Arrange: 世代 0 で保持した cache。
    const cache = new EarlyClientHelloCache();
    const ctx = authenticatedContext(clientHelloRecord());
    cache.offer(ctx, 0);
    const delivered: Buffer[] = [];

    // Act: 世代 1 で注入する。
    cache.drain(
      1,
      () => true,
      (held) => delivered.push(held.bytes),
    );

    // Assert: 何も注入しない。
    expect(delivered).toEqual([]);
    expect(cache.snapshot()).toMatchObject({ injected: 0, discarded: 1 });
  });
});

describe("RTCDtlsTransport keeps an early ClientHello only while it can become the non-SPED DTLS server", () => {
  /** transport の ICE connection に、認証済み pair から datagram が届いたことにする。 */
  function arrange() {
    const transport = createDtlsTransport();
    const connection = transport.iceTransport.connection as Connection;
    const deliver = (bytes = clientHelloRecord()) =>
      connectionDatagramEvent(connection).execute(
        authenticatedContext(bytes, { generation: connection.generation }),
      );
    return { transport, connection, deliver };
  }

  test("a ClientHello is held for role auto and server", async () => {
    // Arrange: role auto の transport。
    const { transport, deliver } = arrange();

    // Act: auto と server のときに 1 つずつ届く。
    deliver();
    transport.role = "server";
    deliver(clientHelloRecord({ fragmentOffset: 32 }));

    // Assert: 両方保持する。
    expect(transport.earlyClientHelloSnapshot()).toMatchObject({
      datagrams: 2,
    });
    await transport.stop();
  });

  test("the role becoming client drops what is held and holds nothing more", async () => {
    // Arrange: ClientHello を 1 つ保持した transport。
    const { transport, deliver } = arrange();
    deliver();

    // Act: role が client に確定し、さらに ClientHello が届く。
    transport.role = "client";
    deliver();

    // Assert: 保持していたものを破棄し、以後は保持しない。
    expect(transport.earlyClientHelloSnapshot()).toMatchObject({
      datagrams: 0,
      stored: 1,
      discarded: 1,
    });
    await transport.stop();
  });

  test("a held ClientHello is not injected when the ICE generation changed", async () => {
    // Arrange: 世代 g で ClientHello を保持した transport。
    const { transport, connection, deliver } = arrange();
    deliver();

    // Act: ICE restart で世代が進み、DTLS へ通知される。
    connection.generation += 1;
    transport.handleIceRestart();

    // Assert: 旧世代の ClientHello は破棄される。
    expect(transport.earlyClientHelloSnapshot()).toMatchObject({
      datagrams: 0,
      discarded: 1,
    });
    await transport.stop();
  });

  test("a ClientHello of a new generation replaces those of the old one", async () => {
    // Arrange: 世代 g で ClientHello を保持した transport。
    const { transport, connection, deliver } = arrange();
    deliver();

    // Act: DTLS へ通知のないまま世代が進み (answerer 側の restart)、新世代の ClientHello が届く。
    connection.generation += 1;
    deliver(clientHelloRecord({ fragmentOffset: 32 }));

    // Assert: 旧世代の分を破棄し、新世代の分だけを保持する。
    expect(transport.earlyClientHelloSnapshot()).toMatchObject({
      datagrams: 1,
      stored: 2,
      discarded: 1,
    });
    await transport.stop();
  });

  test("stop() drops what is held and clears the retention timer", async () => {
    // Arrange: ClientHello を 1 つ保持した transport。
    const { transport, deliver } = arrange();
    deliver();

    // Act: stop する。
    await transport.stop();
    deliver();

    // Assert: 破棄して閉じ、以後は保持しない。
    expect(transport.earlyClientHelloSnapshot()).toMatchObject({
      datagrams: 0,
      discarded: 1,
      closed: true,
    });
  });

  test("a SPED transport holds no ClientHello", async () => {
    // Arrange: SPED の transport。
    const { transport, deliver } = arrange();
    transport.sped = true;

    // Act: ClientHello が届く。
    deliver();

    // Assert: 保持しない。
    expect(transport.earlyClientHelloSnapshot()).toMatchObject({
      datagrams: 0,
      stored: 0,
    });
    await transport.stop();
  });

  test("the DTLS client of a start drops what is held", async () => {
    // Arrange: ClientHello を保持した role auto の transport (ICE は controlled なので client になる)。
    const { transport, deliver } = arrange();
    deliver();
    transport.setRemoteParams(
      new RTCDtlsParameters(
        [new RTCDtlsFingerprint("sha-256", "00".repeat(32))],
        "auto",
      ),
    );

    // Act: handshake を開始する (相手はいないので完了は待たない)。
    void transport.start().catch(() => {});

    // Assert: client になり、保持していたものは破棄されて注入されない。
    expect(transport.role).toBe("client");
    expect(transport.earlyClientHelloSnapshot()).toMatchObject({
      datagrams: 0,
      injected: 0,
      discarded: 1,
      closed: true,
    });
    await transport.stop();
  });
});
