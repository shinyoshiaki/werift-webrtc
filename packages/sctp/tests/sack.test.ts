import { vi } from "vitest";
import { type DataChunk, InitChunk, SackChunk } from "../src/chunk";
import {
  buildSack,
  createBundlingSctp,
  createDataChunk,
  createMockSctp,
  disposeMockSctp,
  fireT3,
  internalsOf,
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
  /** SCTP_PACKET_SACKS in src/association/receiver.ts */
  const PACKET_SACKS = 2000;
  /** SCTP_PACKET_SACKS_AFTER_LOSS in src/association/receiver.ts */
  const PACKET_SACKS_AFTER_LOSS = 200;

  afterEach(() => {
    vi.restoreAllMocks();
  });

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
    /** Arrange: 開始直後の「毎パケット SACK」が終わるまで DATA を受け、次の TSN を返す */
    const reachSteadyState = async () => {
      let tsn = 101;
      while (tsn <= 101 + PACKET_SACKS) await receive(tsn++);
      await settle(1);
      return tsn;
    };
    /** 同じ周回で count パケットを受け、その周回の中と終わりに返した SACK の数を返す */
    const burst = async (from: number, count: number) => {
      const before = sacks().length;
      for (let i = 0; i < count; i++) await receive(from + i);
      const inTurn = sacks().length - before;
      await settle(1);
      return [inTurn, sacks().length - before - inTurn];
    };
    return { ...setup, sacks, receive, reachSteadyState, burst };
  };

  test("a steady stream is acknowledged every second packet, the odd one at the end of the turn", async () => {
    // Arrange
    const { sacks, receive, reachSteadyState, dispose } = createReceiver();
    try {
      const first = await reachSteadyState();
      const before = sacks().length;
      const acked = () =>
        sacks()
          .slice(before)
          .map((s) => s.cumulativeTsn - first);

      // Act: 同じ周回で 5 パケットの DATA を受ける
      for (let i = 0; i < 5; i++) await receive(first + i);

      // Assert: 2 パケットごとに、すぐ SACK を返している
      expect(acked()).toEqual([1, 3]);

      // Act: 周回を終える
      await settle(1);

      // Assert: 端数の 1 パケットも、200 ms を待たずに確認する
      expect(acked()).toEqual([1, 3, 4]);
    } finally {
      await dispose();
    }
  });

  test("every packet gets its own SACK at the start of an association, after a pause, a loss and a duplicate", async () => {
    // Arrange: 時計を止め、受信の間隔をテストが決める
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { sacks, receive, reachSteadyState, burst, dispose } =
      createReceiver();
    try {
      // Act: 関連付けの最初の DATA から、毎パケット SACK の回数を使い切るまで受ける
      let tsn = await reachSteadyState();

      // Assert: どのパケットにも 1 つずつ、その TSN までの SACK を返している
      expect(sacks().map((s) => s.cumulativeTsn)).toEqual(
        Array.from({ length: PACKET_SACKS + 1 }, (_, i) => 101 + i),
      );
      // Assert: その後は 2 パケットに 1 回になる
      expect(await burst(tsn, 4)).toEqual([2, 0]);
      tsn += 4;

      // Act: 299 ms の間隔では変わらず、300 ms の間隔で毎パケットに戻る
      now += 299;
      const shortPause = await burst(tsn, 4);
      now += 300;
      const longPause = await burst(tsn + 4, 4);
      tsn += 8;

      // Assert
      expect(shortPause).toEqual([2, 0]);
      expect(longPause).toEqual([3, 1]);

      // Act: 使い切ってから、1 パケットの欠落と、その再送を受ける
      const spend = async (count: number) => {
        for (let i = 0; i < count; i++) await receive(tsn++);
        await settle(1);
        const spent = await burst(tsn, 4);
        tsn += 4;
        return spent;
      };
      const beforeLoss = await spend(PACKET_SACKS);
      await receive(tsn + 1);
      await receive(tsn);
      tsn += 2;
      const afterLoss = await burst(tsn, 4);
      tsn += 4;

      // Assert: 欠落の後は、しばらく毎パケットに戻る
      expect(beforeLoss).toEqual([2, 0]);
      expect(afterLoss).toEqual([3, 1]);

      // Act: 損失後の回数（開始時より少ない）を使い切ってから、受信済みの DATA をもう一度受ける
      const beforeDuplicate = await spend(PACKET_SACKS_AFTER_LOSS);
      await receive(tsn - 1);
      const afterDuplicate = await burst(tsn, 4);

      // Assert: 重複（相手の再送）の後も毎パケットに戻る
      expect(beforeDuplicate).toEqual([2, 0]);
      expect(afterDuplicate).toEqual([3, 1]);
    } finally {
      await dispose();
    }
  });

  test("lone packets do not use up the SACKs of their own", async () => {
    // Arrange
    const { internal, burst, dispose } = createReceiver();
    try {
      await burst(101, 1);
      const left = internal.packetSacksLeft;

      // Act: 1 周回に 1 パケットずつ受ける（まばらな通信）
      for (let i = 0; i < 20; i++) await burst(102 + i, 1);

      // Assert: 回数は減らず、続く大量転送の開始も毎パケットで確認する
      expect(left).toBe(PACKET_SACKS);
      expect(internal.packetSacksLeft).toBe(PACKET_SACKS);
      expect(await burst(122, 4)).toEqual([3, 1]);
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

      // Act: 新しい TSN 空間の DATA を受ける
      await receive(5000);

      // Assert: 相手はスロースタートからやり直すので、毎パケット SACK も最初から
      expect(internal.packetSacksLeft).toBe(PACKET_SACKS);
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
    expect(internal.sackAtTurnEnd).toBe(false);
    expect(sacks()).toEqual([]);
  });
});

describe("slow start with a peer that acknowledges every second packet", () => {
  test("slow start grows cwnd by two packets per SACK, by one after a T3 expiry", async () => {
    // Arrange: cwnd を使い切ったまま送り続ける送信側
    const { sctp } = createMockSctp({ established: true });
    const internal = internalsOf(sctp);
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
