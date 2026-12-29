import { afterEach, describe, expect, test, vi } from "vitest";

import { DataChunk, ForwardTsnChunk, serializePacket } from "../src/chunk";
import { SctpSendResult } from "../src/sctp";
import {
  createDataChunk,
  createEstablishedMockSctp,
  createZeroWindowMockSctp,
  disposeMockSctp,
  expectFlightSizeInvariant,
  internalsOf,
  type MockSctpTransport,
  sentChunks,
  settle,
} from "./utils";

const LIFETIME = 1_000;

/** Arrange: 以後の `Date.now()` を、`reads` 回だけ期限の前、その後は `after` にする。 */
const crossExpiryAfter = (reads: number, after = LIFETIME) => {
  const start = Date.now();
  let count = 0;
  vi.spyOn(Date, "now").mockImplementation(() =>
    count++ < reads ? start : start + after,
  );
};

const sentData = (transport: MockSctpTransport, from = 0) =>
  sentChunks(transport, from).filter((c) => c instanceof DataChunk);

/** 期限の判定が何回目の読み取りで変わっても成り立つことを確かめる。 */
const READS = Array.from({ length: 10 }, (_, i) => i);

describe("the lifetime runs out while a packet is being built", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test.each(READS)(
    "a fragmented message is never sent with an empty payload (clock crosses after %i reads)",
    async (reads) => {
      // Arrange: 送れない相手に、3 断片の寿命付きと信頼性ありのメッセージを積む
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { sctp, transport } = createZeroWindowMockSctp();
      const internal = internalsOf(sctp);
      const size = 2 * internal.maxPayloadSize + 100;
      const expiring = sctp.send(1, 51, Buffer.alloc(size, 7), {
        ordered: true,
        expiry: Date.now() + LIFETIME,
      });
      const reliable = sctp.send(1, 51, Buffer.from("next"), { ordered: true });

      // Act: ウィンドウを開け、送信処理の途中で時計が期限を越える
      internal.peerAdvertisedRwnd = 1024 * 1024;
      crossExpiryAfter(reads);
      await internal.transmit();
      await settle();

      // Assert: 空の DATA は出ず、後のメッセージは送られる
      const data = sentData(transport);
      expect(data.map((c) => c.userData.length)).not.toContain(0);
      expect(data.at(-1)?.userData.toString()).toBe("next");
      expect(await reliable).toBe(SctpSendResult.sent);
      // Assert: 全断片を送ったか、破棄して FORWARD-TSN で飛ばしたかのどちらか
      if ((await expiring) === SctpSendResult.abandoned) {
        const forward = sentChunks(transport).filter(
          (c) => c instanceof ForwardTsnChunk,
        );
        expect(forward.at(-1)?.cumulativeTsn).toBe(data.at(-1)!.tsn - 1);
      } else {
        expect(data).toHaveLength(4);
      }
      expectFlightSizeInvariant(sctp);
      await disposeMockSctp(sctp);
    },
  );

  test.each(READS)(
    "a retransmission bundled with the message's other fragments is never empty (clock crosses after %i reads)",
    async (reads) => {
      // Arrange: 先頭の断片だけを送り、残りの断片はキューで待っている
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { sctp, transport } = createZeroWindowMockSctp();
      const internal = internalsOf(sctp);
      // 小さい断片にして、再送と新しい DATA を同じパケットに入れる
      internal.maxPayloadSize = 100;
      void sctp.send(1, 51, Buffer.alloc(250, 7), {
        ordered: true,
        expiry: Date.now() + LIFETIME,
      });
      await settle();
      const before = transport.send.mock.calls.length;
      expect(sentData(transport)).toHaveLength(0);
      internal.peerAdvertisedRwnd = 150;
      await internal.transmit();
      expect(sentData(transport, before)).toHaveLength(1);

      // Act: 先頭の断片の再送を予約し、ウィンドウを開けて送る途中で時計が期限を越える
      const [first] = internal.sentQueue as Iterable<DataChunk>;
      internal.flightSizeDecrease(first);
      internal.setRetransmitPending(first, true);
      internal.peerAdvertisedRwnd = 1024 * 1024;
      internal.cwnd = 1024 * 1024;
      crossExpiryAfter(reads);
      await internal.transmit();
      await settle();

      // Assert: 空の DATA は出ない
      expect(sentData(transport).map((c) => c.userData.length)).not.toContain(
        0,
      );
      expectFlightSizeInvariant(sctp);
      await disposeMockSctp(sctp);
    },
  );

  test("the expiry timer abandons all queued fragments of a message or none, also when the wall clock steps back", async () => {
    // Arrange: 送れない相手に 3 断片の寿命付きメッセージを積む
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { sctp, transport } = createZeroWindowMockSctp();
    const internal = internalsOf(sctp);
    void sctp.send(1, 51, Buffer.alloc(2 * internal.maxPayloadSize + 100, 7), {
      ordered: true,
      expiry: Date.now() + LIFETIME,
    });
    await settle();

    // Act: タイマーが断片を調べる途中で時計が期限を越え、その後で戻る
    const start = Date.now();
    let reads = 0;
    vi.spyOn(Date, "now").mockImplementation(() => {
      const read = reads++;
      return read === 1 || read === 2 ? start + LIFETIME : start;
    });
    internal.outboundExpiryExpired();
    const abandoned = [...(internal.outboundQueue as Iterable<DataChunk>)].map(
      (c) => c.abandoned,
    );

    // Assert: 一部の断片だけが破棄されることはない
    expect(new Set(abandoned).size).toBeLessThanOrEqual(1);

    // Act: ウィンドウを開けて送信する
    vi.restoreAllMocks();
    internal.peerAdvertisedRwnd = 1024 * 1024;
    await internal.transmit();
    await settle();

    // Assert: 空の DATA は出ない
    expect(sentData(transport).map((c) => c.userData.length)).not.toContain(0);
    await disposeMockSctp(sctp);
  });

  test("DATA abandoned by any path after it was put into the packet is not sent, and the messages after it are", async () => {
    // Arrange: 2 断片のメッセージと後続を積み、2 断片目を選ぶときに破棄が起きるようにする
    const { sctp, transport } = createZeroWindowMockSctp();
    const internal = internalsOf(sctp);
    void sctp.send(1, 51, Buffer.alloc(internal.maxPayloadSize + 100, 7), {
      ordered: true,
    });
    void sctp.send(1, 51, Buffer.from("next"), { ordered: true });
    const [, second] = internal.outboundQueue as Iterable<DataChunk>;
    const isExpired = internal.isExpired.bind(sctp);
    internal.isExpired = (chunk: DataChunk, now: number) =>
      chunk === second || isExpired(chunk, now);

    // Act: ウィンドウを開けて送る
    internal.peerAdvertisedRwnd = 1024 * 1024;
    await internal.transmit();
    await settle();

    // Assert: 破棄した断片は出ず、後続だけが送られる
    expect(sentData(transport).map((c) => c.userData.toString())).toEqual([
      "next",
    ]);
    expectFlightSizeInvariant(sctp);
    await disposeMockSctp(sctp);
  });
});

test("no message is delivered after stop(), also from packets handed over in the same tick", async () => {
  // Arrange: 2 件目で止める受信側
  const { sctp, internal } = createEstablishedMockSctp();
  const received: string[] = [];
  sctp.onReceive.subscribe((_s, _p, data) => {
    received.push(data.toString());
    if (received.length === 2) void sctp.stop();
  });
  const packet = (...tsns: number[]) =>
    serializePacket(
      5001,
      5000,
      internal.localVerificationTag,
      tsns.map((tsn) =>
        createDataChunk({ tsn, ssn: tsn - 101, data: `${tsn}` }),
      ),
    );

  // Act: DATA 3 件と 1 件のパケットを同じ tick で渡す
  void internal.handleData(packet(101, 102, 103));
  void internal.handleData(packet(104));
  await settle();

  // Assert: 停止後のメッセージは届かない
  expect(received).toEqual(["101", "102"]);
});
