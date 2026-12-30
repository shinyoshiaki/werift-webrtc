import { afterEach, describe, expect, test, vi } from "vitest";

import {
  type Chunk,
  CookieEchoChunk,
  type DataChunk,
  SackChunk,
  serializePacket,
} from "../src/chunk";
import { SCTP_STATE } from "../src/const";
import { SctpSendResult } from "../src/sctp";
import { SCTP } from "../src/socket";
import {
  buildSack,
  createControlledTransport,
  createDataChunk,
  createEstablishedMockSctp,
  createForwardTsnChunk,
  createHoldableTransport,
  createZeroWindowMockSctp,
  disposeMockSctp,
  internalsOf,
  outboundQueueOf,
  receiveCookieAck,
  receiveInitAck,
  receiveInitAndTakeCookie,
  sentChunkTypes,
  sentPacketChunkTypes,
  settle,
} from "./utils";

/** Arrange: `chunks` を 1 パケットにまとめる。 */
const packetFor = (sctp: SCTP, ...chunks: Chunk[]) =>
  serializePacket(5001, 5000, internalsOf(sctp).localVerificationTag, chunks);

/** Arrange: 順序付きの完結した DATA。TSN 101 が SSN 0。 */
const messageChunk = (tsn: number) =>
  createDataChunk({ tsn, ssn: tsn - 101, data: `m${tsn}` });

/** Arrange: 1 件受けるたびに購読し直す受信側。再購読までに microtask を `depth` 回使う。 */
const receiveOneByOne = (sctp: SCTP, depth: number) => {
  const received: string[] = [];
  void (async () => {
    for (;;) {
      const [, , data] = await sctp.onReceive.asPromise();
      received.push(data.toString());
      for (let i = 0; i < depth; i++) await undefined;
    }
  })();
  return received;
};

describe("one packet with several DATA chunks", () => {
  test.each([0, 1, 5, 50])(
    "a receiver that waits for one message at a time gets all of them (%i microtasks between)",
    async (depth) => {
      // Arrange: 1 件ずつ待つ受信側
      const { sctp, internal } = createEstablishedMockSctp();
      const received = receiveOneByOne(sctp, depth);

      // Act: DATA 3 件入りの 1 パケットを、ソケットの通知と同じく同期で渡す
      void internal.handleData(
        packetFor(sctp, ...[101, 102, 103].map(messageChunk)),
      );
      await settle();

      // Assert: 1 件も失わず、順番どおりに届く
      expect(received).toEqual(["m101", "m102", "m103"]);
      expect(internal.lastReceivedTsn).toBe(103);
      await disposeMockSctp(sctp);
    },
  );

  test("a message a FORWARD-TSN releases and the DATA after it both reach that receiver", async () => {
    // Arrange: TSN 101 が欠けて m102 が待たされている
    const { sctp, internal, inject } = createEstablishedMockSctp();
    const received = receiveOneByOne(sctp, 5);
    await inject(messageChunk(102));

    // Act: 101 を飛ばす FORWARD-TSN と、次の DATA を 1 パケットで受ける
    void internal.handleData(
      packetFor(sctp, createForwardTsnChunk(101, [[1, 0]]), messageChunk(103)),
    );
    await settle();

    // Assert: どちらも届く
    expect(received).toEqual(["m102", "m103"]);
    await disposeMockSctp(sctp);
  });

  test("a packet handed over in the same tick does not overtake the rest of the previous one", async () => {
    // Arrange: 常時購読。TCP の 1 回の読み取りのように 2 パケットが続けて届く
    const { sctp, internal } = createEstablishedMockSctp();
    const received: string[] = [];
    sctp.onReceive.subscribe((_s, _p, data) => received.push(data.toString()));
    const unordered = (tsn: number) =>
      createDataChunk({ tsn, unordered: true, data: `m${tsn}` });

    // Act: 順序なしの DATA を 2 件と 1 件に分けて、同じ tick で渡す
    void internal.handleData(packetFor(sctp, unordered(101), unordered(102)));
    void internal.handleData(packetFor(sctp, unordered(103)));
    await settle();

    // Assert: 受け取ったパケットの順に通知される
    expect(received).toEqual(["m101", "m102", "m103"]);
    await disposeMockSctp(sctp);
  });

  test("a chunk that throws while a paused packet is finished costs neither the chunks behind it nor the next packet", async () => {
    // Arrange: 2 件目の DATA の処理だけが例外になる受信側
    const { sctp, internal } = createEstablishedMockSctp();
    const received: string[] = [];
    sctp.onReceive.subscribe((_s, _p, data) => received.push(data.toString()));
    const unordered = (tsn: number) =>
      createDataChunk({ tsn, unordered: true, data: `m${tsn}` });
    const process = internal.receiveDataChunk.bind(internal);
    let failures = 0;
    internal.receiveDataChunk = (chunk: DataChunk) => {
      if (chunk.tsn === 102 && failures++ === 0) throw new Error("broken");
      return process(chunk);
    };

    // Act: 3 件の 1 パケットが 1 件目で待つ間に、同じ tick で次のパケットを渡す
    void internal.handleData(
      packetFor(sctp, ...[101, 102, 103].map(unordered)),
    );
    await internal.handleData(packetFor(sctp, unordered(104)))?.catch(() => {});
    await settle();

    // Assert: 失敗したチャンクは 1 回だけ処理され、後ろの DATA も次のパケットも順に届く
    expect(failures).toBe(1);
    expect(received).toEqual(["m101", "m103", "m104"]);
    await disposeMockSctp(sctp);
  });

  test("messages after the one whose handler stops the association are not delivered", async () => {
    // Arrange: 1 件目で止める受信側
    const { sctp, internal } = createEstablishedMockSctp();
    const received: string[] = [];
    sctp.onReceive.subscribe((_s, _p, data) => {
      received.push(data.toString());
      void sctp.stop();
    });

    // Act: DATA 2 件の 1 パケットを受ける
    void internal.handleData(packetFor(sctp, ...[101, 102].map(messageChunk)));
    await settle();

    // Assert: 別々のパケットで届いた場合と同じく、停止後の DATA は捨てる
    expect(received).toEqual(["m101"]);
  });

  test("DATA behind a SACK is delivered while the send that SACK allowed is still pending", async () => {
    // Arrange: cwnd を使い切り、次のメッセージが SACK を待っている
    const { transport, hold, release, heldCount } = createHoldableTransport();
    const sctp = SCTP.client(transport, 5000);
    sctp.setRemotePort(5001);
    const internal = internalsOf(sctp);
    internal.associationState = SCTP_STATE.ESTABLISHED;
    internal.lastReceivedTsn = 100;
    internal.peerAdvertisedRwnd = 1024 * 1024;
    internal.ssthresh = 1024 * 1024;
    const received: string[] = [];
    sctp.onReceive.subscribe((_s, _p, data) => received.push(data.toString()));
    try {
      const firstTsn = internal.localTsn as number;
      void sctp.send(1, 51, Buffer.alloc(20_000));
      await settle();
      expect(outboundQueueOf(sctp).length).toBeGreaterThan(0);

      // Act: 下位層の送信が終わらない状態で、SACK と DATA の 1 パケットを受ける
      hold();
      void internal.handleData(
        packetFor(sctp, buildSack(firstTsn), messageChunk(101)),
      );
      await settle();

      // Assert: SACK が起こした送信の完了を待たずに届く
      expect(heldCount()).toBeGreaterThan(0);
      expect(received).toEqual(["m101"]);
    } finally {
      release();
      await sctp.stop();
    }
  });

  test("a packet with one DATA chunk is finished synchronously", () => {
    // Arrange: 確立済みの受信側
    const { sctp, internal } = createEstablishedMockSctp();
    const received: string[] = [];
    sctp.onReceive.subscribe((_s, _p, data) => received.push(data.toString()));

    // Act: SACK と DATA 1 件の、よくあるパケットを受ける
    internal.lastSackedTsn = 500;
    void internal.handleData(
      packetFor(sctp, buildSack(500), messageChunk(101)),
    );

    // Assert: 待ち時間なしで通知される
    expect(received).toEqual(["m101"]);
    void sctp.stop();
  });
});

describe("COOKIE ECHO", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each(["invalid", "stale"] as const)(
    "DATA behind a COOKIE ECHO refused as %s is discarded without a SACK",
    async (kind) => {
      // Arrange: cookie を発行した応答側
      const control = createControlledTransport();
      const sctp = SCTP.server(control.transport, 5000);
      await sctp.start(5001);
      const cookie = await receiveInitAndTakeCookie(sctp, control.sent);
      const received: string[] = [];
      sctp.onReceive.subscribe((_s, _p, data) =>
        received.push(data.toString()),
      );
      const echo = new CookieEchoChunk();
      echo.body = Buffer.from(cookie);
      if (kind === "invalid") echo.body[10] ^= 0xff;
      else {
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 3_600_000);
      }
      const internal = internalsOf(sctp);
      const lastReceivedTsn = internal.lastReceivedTsn as number;
      const before = control.sent.length;

      // Act: 拒否される COOKIE ECHO と DATA を 1 パケットで受ける
      await internal.handleData(
        packetFor(
          sctp,
          echo,
          createDataChunk({ tsn: (lastReceivedTsn + 1) >>> 0 }),
        ),
      );
      await settle();

      // Assert: DATA を配送も確認応答もせず、期限切れのときだけ ERROR を返す
      expect(received).toEqual([]);
      expect(internal.lastReceivedTsn).toBe(lastReceivedTsn);
      expect(sentChunkTypes(control.sent.slice(before))).not.toContain(
        SackChunk.type,
      );
      expect(sentPacketChunkTypes(control.sent.slice(before))).toEqual(
        kind === "stale" ? [[9]] : [],
      );
      await sctp.stop();
    },
  );

  test("T1 resends the COOKIE ECHO while the send of the first one is still pending", async () => {
    // Arrange: COOKIE ECHO（DATA 同梱）の送信が下位層で終わらない開始側
    const { transport, sent, hold, release, heldCount } =
      createHoldableTransport();
    const sctp = SCTP.client(transport, 5000);
    await sctp.start(5001);
    try {
      void sctp.send(1, 51, Buffer.from("early"));
      await settle();
      hold();
      void receiveInitAck(sctp);
      await settle();
      expect(sentPacketChunkTypes(sent.slice(1))).toEqual([[10, 0]]);
      expect(heldCount()).toBe(1);

      // Act: T1 が満了する
      internalsOf(sctp).timer1Expired();
      await settle();

      // Assert: 前の送信を待たず、同じ DATA を同梱して再送する
      expect(sentPacketChunkTypes(sent.slice(1))).toEqual([
        [10, 0],
        [10, 0],
      ]);

      // Act: 送信が保留のまま COOKIE ACK を受け、次のメッセージを送る
      await receiveCookieAck(sctp);
      void sctp.send(1, 51, Buffer.from("later"));
      await settle();

      // Assert: 確立後の DATA も、保留中の COOKIE ECHO を待たない
      expect(sentPacketChunkTypes(sent.slice(3))).toEqual([[0]]);
    } finally {
      release();
      await sctp.stop();
    }
  });
});

describe("expired messages in the send queue", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("moving messages the expiry timer already settled does not search the waiting sends again", async () => {
    // Arrange: 送れない相手に、期限なし・期限つき（分割を含む）・期限なしの順に積む
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { sctp } = createZeroWindowMockSctp();
    const internal = internalsOf(sctp);
    const results: (SctpSendResult | undefined)[] = [];
    const queue = (size: number, lifetime?: number) => {
      const at = results.push(undefined) - 1;
      sctp
        .send(1, 51, Buffer.alloc(size, 1), {
          ordered: true,
          expiry: lifetime && Date.now() + lifetime,
        })
        .then((result) => {
          results[at] = result;
        });
    };
    const count = 50;
    queue(10);
    for (let i = 0; i < count; i++) queue(i % 2 ? 10 : 3_000, 100);
    queue(10);
    const search = vi.spyOn(internal, "resolveSendWaiterOutOfOrder");

    // Act: 期限切れにしてから、ウィンドウを開けて全部を送信処理に通す
    await vi.advanceTimersByTimeAsync(200);
    const expired = results.slice(1, -1);
    internal.peerAdvertisedRwnd = 1024 * 1024;
    await internal.transmit();
    await vi.advanceTimersByTimeAsync(0);

    // Assert: 期限切れは先に確定し、前後のメッセージは送られる
    expect(expired).toEqual(Array(count).fill(SctpSendResult.abandoned));
    expect(results[0]).toBe(SctpSendResult.sent);
    expect(results.at(-1)).toBe(SctpSendResult.sent);
    expect(outboundQueueOf(sctp)).toHaveLength(0);
    expect(internal.sendWaiters).toHaveLength(0);
    // Assert: 待機中の send() を 1 件ごとに探し直さない
    expect(search).not.toHaveBeenCalled();
    vi.useRealTimers();
    await disposeMockSctp(sctp);
  });
});
