import { type DataChunk, InitChunk, SackChunk } from "../src/chunk";
import {
  buildSack,
  createBundlingSctp,
  createDataChunk,
  createMockSctp,
  disposeMockSctp,
  fireT3,
  receiveSack,
  sentQueueOf,
  settle,
} from "./utils";

/**
 * When a SACK is sent (RFC 9260 §6.2): at once for the second packet with new
 * DATA and for anything the sender's loss recovery waits for, otherwise at the
 * end of the event-loop turn. Bundling with DATA is in bundling.test.ts.
 */
describe("SACK frequency", () => {
  const createReceiver = () => {
    const setup = createBundlingSctp();
    const sacks = () =>
      setup
        .packets()
        .flat()
        .filter((chunk): chunk is SackChunk => chunk instanceof SackChunk);
    const receive = async (tsn: number, flags = 0x07) => {
      const chunk: DataChunk = createDataChunk({ tsn, unordered: true });
      chunk.flags = flags;
      await setup.inject(chunk);
    };
    return { ...setup, sacks, receive };
  };

  test("a burst read in one turn is acknowledged every second packet, the odd one at the end of the turn", async () => {
    // Arrange
    const { sacks, receive, dispose } = createReceiver();
    try {
      // Act: 同じ周回で 5 パケットの DATA を受ける
      for (let tsn = 101; tsn <= 105; tsn++) await receive(tsn);

      // Assert: 2 パケットごとに、すぐ SACK を返している
      expect(sacks().map((s) => s.cumulativeTsn)).toEqual([102, 104]);

      // Act: 周回を終える
      await settle(1);

      // Assert: 端数の 1 パケットも、200 ms を待たずに確認する
      expect(sacks().map((s) => s.cumulativeTsn)).toEqual([102, 104, 105]);
    } finally {
      await dispose();
    }
  });

  test("a fragment of a message is acknowledged at the end of the turn too", async () => {
    // Arrange
    const { sacks, receive, dispose } = createReceiver();
    try {
      // Act: メッセージの先頭だけのフラグメント（E ビットなし）を受ける
      await receive(101, 0x02);
      const inTurn = sacks().length;
      await settle(1);

      // Assert: 周回の終わりに 1 回だけ返す
      expect(inTurn).toBe(0);
      expect(sacks().map((s) => s.cumulativeTsn)).toEqual([101]);
    } finally {
      await dispose();
    }
  });

  test("a gap, further DATA behind it, the DATA that fills it and a duplicate are acknowledged at once", async () => {
    // Arrange
    const { sacks, receive, dispose } = createReceiver();
    try {
      // Act: 101 が欠けたまま 102・103 を受け、101 で埋め、101 をもう一度受ける
      const counts: number[] = [];
      for (const tsn of [102, 103, 101, 101]) {
        await receive(tsn);
        counts.push(sacks().length);
      }

      // Assert: どのパケットにも、その場で SACK を返す
      expect(counts).toEqual([1, 2, 3, 4]);
      expect(sacks().map((s) => [s.cumulativeTsn, s.gaps])).toEqual([
        [100, [[2, 2]]],
        [100, [[2, 3]]],
        [103, []],
        [103, []],
      ]);
      expect(sacks()[3].duplicates).toEqual([101]);
    } finally {
      await dispose();
    }
  });

  test("DATA with the I bit (RFC 7053) is acknowledged at once", async () => {
    // Arrange
    const { sacks, receive, dispose } = createReceiver();
    try {
      // Act: I ビット（0x08）の付いた DATA を受ける
      await receive(101, 0x0f);

      // Assert: 周回の終わりを待たない
      expect(sacks().map((s) => s.cumulativeTsn)).toEqual([101]);
    } finally {
      await dispose();
    }
  });

  test("a peer restart drops the SACK owed at the end of the turn", async () => {
    // Arrange: SACK をまだ返していない DATA がある
    const { internal, sacks, receive, dispose } = createReceiver();
    await receive(101);
    const init = new InitChunk();
    init.initiateTag = 0x9999;
    init.initialTsn = 5000;
    init.advertisedRwnd = 100_000;
    init.outboundStreams = 10;
    init.inboundStreams = 10;
    try {
      // Act: 別の initiate tag の INIT で相手が再開始し、周回が終わる
      internal.isServer = true;
      await internal.receiveChunk(init);
      await settle(1);

      // Assert: 旧 TSN 空間の SACK は送らない
      expect(sacks()).toEqual([]);
      expect(internal.lastReceivedTsn).toBe(4999);
    } finally {
      await dispose();
    }
  });

  test("stop() leaves no scheduled SACK", async () => {
    // Arrange
    const { sctp, internal, sacks, receive } = createReceiver();
    await receive(101);

    // Act: SACK を返す前に停止する
    await sctp.stop();
    await settle(1);

    // Assert: 予定は取り消され、SACK は送られない
    expect(internal.sackAtTurnEnd).toBeUndefined();
    expect(sacks()).toEqual([]);
  });
});

describe("slow start with a peer that acknowledges every second packet", () => {
  test("slow start grows cwnd by two packets per SACK, by one after a T3 expiry", async () => {
    // Arrange: cwnd を使い切ったまま送り続ける送信側
    const { sctp } = createMockSctp({ established: true });
    const internal = sctp as any;
    const packet: number = internal.maxPayloadSize;
    internal.ssthresh = 1024 * 1024;
    /** 先頭 count 件を累積 ACK し、cwnd の増分をパケット数で返す */
    const growth = async (count: number) => {
      const before = internal.cwnd;
      await receiveSack(sctp, buildSack(sentQueueOf(sctp)[count - 1].tsn));
      await settle();
      return (internal.cwnd - before) / packet;
    };
    try {
      void sctp.send(0, 53, Buffer.alloc(100 * packet));
      await settle();

      // Act: 2 パケットをまとめて確認する SACK、3 パケットをまとめて確認する SACK
      const two = await growth(2);
      const three = await growth(3);

      // Assert: 確認された分だけ、ただし 2 パケット分まで増える（RFC 9260 §7.2.1 の L = 2）
      expect(two).toBeGreaterThan(1);
      expect(two).toBeLessThanOrEqual(2);
      expect(three).toBe(2);

      // Act: T3 の満了後に 1 パケット、続けて 2 パケットを確認する
      await fireT3(sctp);
      await growth(1);
      const afterTimeout = await growth(2);

      // Assert: 再送タイムアウト後のスロースタートは L = 1（RFC 3465 §2.3）
      expect(afterTimeout).toBe(1);

      // Act: ssthresh を超えて、そのスロースタートを終える
      internal.ssthresh = internal.cwnd;
      await growth(1);
      internal.ssthresh = 1024 * 1024;

      // Assert: 次のスロースタートは L = 2 に戻る
      expect(await growth(3)).toBe(2);
    } finally {
      await disposeMockSctp(sctp);
    }
  });
});
