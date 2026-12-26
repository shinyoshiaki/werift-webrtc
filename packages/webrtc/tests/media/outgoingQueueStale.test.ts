import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { OutgoingQueue } from "../../src/media/sender/outgoingQueue";
import { mockMonotonicClock } from "../fixture";
import { budgetStateOf, FixedEstimator } from "./retransmissionBudgetTestUtils";
import { nack, sendMediaRange } from "./retransmissionHistoryTestUtils";
import { prepareConnectedSender } from "./twccTestUtils";

// キューの時計 (`milliTime`) を、テストが進める `performance.now()` に載せる
vi.mock("../../src/utils", async (original) => ({
  ...(await original<object>()),
  milliTime: () => performance.now(),
}));

/** 送信キューの時間超過 (映像 500 ms)。他の優先順位は `retransmissionBudget.test.ts`。 */
describe("送信キューの時間超過と再送", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  test.each([
    { first: "media" as const },
    { first: "rtx" as const },
    { first: undefined },
  ])(
    "先に出す種別 $first: 500 ms を超えたメディアだけを捨て、後から来た再送は残す",
    async ({ first }) => {
      // Arrange: 実行中の 1 個の後ろに、510 ms 待ったメディア 3 個と 40 ms 待った再送 5 個
      const clock = mockMonotonicClock();
      cleanups.push(clock.restore);
      const queue = new OutgoingQueue(
        "video",
        () => true,
        () => first,
      );
      const started: string[] = [];
      let release!: () => void;
      const running = queue.enqueue(
        () => new Promise<void>((resolve) => (release = resolve)),
        { kind: "media", bytes: 100 },
      );
      const add = (kind: "media" | "rtx", count: number) =>
        Array.from({ length: count }, () =>
          queue.enqueue(async () => void started.push(kind), {
            kind,
            bytes: 100,
          }),
        );
      const waiting = add("media", 3);
      clock.advance(470);
      waiting.push(...add("rtx", 5));
      clock.advance(40);

      // Act: 新規メディアを積み、キューを流す
      waiting.push(...add("media", 1));
      release();
      await running;
      await Promise.all(waiting);

      // Assert: 古いメディア 3 個だけが消え、再送 5 個と新規メディアは送られる
      expect(started.filter((kind) => kind === "rtx")).toHaveLength(5);
      expect(started.filter((kind) => kind === "media")).toHaveLength(1);
      expect(started[0]).toBe(first === "media" ? "media" : "rtx");
    },
  );

  test("期限を過ぎてからキューの時間超過で捨てられた再送は expiredPackets に入る", async () => {
    // Arrange: 期限 300 ms。DTLS の書き込みを止め、4 個の再送をキューで待たせる
    const clock = mockMonotonicClock();
    cleanups.push(clock.restore);
    const { sender, dtls } = await prepareConnectedSender(
      new FixedEstimator(0, { paced: true }),
      { retransmissionBudget: { maxBitrateBps: 80_000, maxPacketAgeMs: 300 } },
    );
    cleanups.push(() => sender.stop());
    await sendMediaRange(sender, 0, 4);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const write = dtls.sendRtp;
    dtls.sendRtp = vi.fn(async (...args: Parameters<typeof write>) => {
      await gate;
      return write(...args);
    }) as typeof write;
    const sending = [sendMediaRange(sender, 4, 1)];
    nack(sender, [0, 1, 2, 3]);

    // Act: 510 ms 後に次のメディアを積む (キューの上限を調べる契機)
    clock.advance(510);
    sending.push(sendMediaRange(sender, 5, 1));
    await setTimeout(0);

    // Assert: 4 個とも期限切れとして 1 回だけ数え、予算を返す
    const counted = {
      expiredPackets: 4,
      discardedPackets: 0,
      droppedPackets: 0,
    };
    expect(sender.getRetransmissionBudgetStats()).toMatchObject(counted);
    expect(budgetStateOf(sender).outstanding).toBe(0);
    // Act / Assert: キューが流れた後も増えない
    release();
    await Promise.all(sending);
    expect(sender.getRetransmissionBudgetStats()).toMatchObject(counted);
  });
});
