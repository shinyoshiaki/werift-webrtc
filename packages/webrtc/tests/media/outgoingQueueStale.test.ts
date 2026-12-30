import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { mockMonotonicClock } from "../fixture";
import { budgetStateOf, FixedEstimator } from "./retransmissionBudgetTestUtils";
import { nack, sendMediaRange } from "./retransmissionHistoryTestUtils";
import { prepareConnectedSender } from "./twccTestUtils";

// キューの時計 (`milliTime`) を、テストが進める `performance.now()` に載せる
vi.mock("../../src/utils", async (original) => ({
  ...(await original<object>()),
  milliTime: () => performance.now(),
}));

/** 送信キューで長く待った項目。キュー全体の動作は `sendQueue.test.ts`。 */
describe("送信キューでの長い待ちと再送の期限", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  test("キューで期限を過ぎた再送は、次のメディアを積んだときに expiredPackets に入る", async () => {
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

    // Act: 510 ms 後に次のメディアを積む (期限を調べる契機)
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
