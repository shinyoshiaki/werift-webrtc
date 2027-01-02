import { setTimeout } from "timers/promises";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { IceRestartedError } from "../../src";
import {
  type ConnectWaitPhase,
  createNominationHarness,
  exchangeGeneration,
  recordConnect,
  restartGeneration,
  startConnectWaitingIn,
} from "../utils";

vi.mock(
  "node:timers/promises",
  () =>
    // hoist-imports-allow: mock factory lazy-loads the timer replacement
    import("./virtualTimersPromises"),
);

// Invariant: when the generation connect() checks ends (local restart,
// remote-only restart, close), that connect() settles at once with the
// error of the end, checks none of the next generation's pairs, and the next
// generation connects on its own.

type Harness = ReturnType<typeof createNominationHarness>;

const phases: ConnectWaitPhase[] = [
  "empty",
  "scheduling",
  "completion",
  "lite",
];

describe("connect() when its generation ends", () => {
  describe.each(phases)("waiting in %s", (phase) => {
    test.each(["local", "remote"] as const)(
      "a %s restart cancels it and the next generation connects",
      async (end) => {
        // Arrange: b の connect() が phase の待ちに入っている。
        const { a, b, connecting, cleanup } =
          await startConnectWaitingIn(phase);
        try {
          // Act: 待機中に ICE restart する (新しい世代の候補はまだ届いていない)。
          const checkStart = vi.spyOn(b as any, "checkStart");
          await restartGeneration(a, b, end);
          const old = await connecting;

          // Assert: 旧世代の connect() は 1 秒以内に IceRestartedError で決着する。
          expect(old.error).toBeInstanceOf(IceRestartedError);
          expect(old.elapsedMs).toBeLessThan(1000);

          // Act: 新しい世代の候補と認証情報を交換し、connect() を始める前に少し待つ。
          exchangeGeneration(a, b);
          await setTimeout(200);

          // Assert: 旧世代の connect() は新しい世代の pair に check を送らない。
          expect(checkStart).not.toHaveBeenCalled();

          // Act: 新しい世代で両側が connect する。
          await Promise.all([a.connect(), b.connect()]);

          // Assert: 新しい世代は接続する。
          expect(a.state).toBe("connected");
          expect(b.state).toBe("connected");
        } finally {
          await cleanup();
        }
      },
    );

    test("close() fails it at once", async () => {
      // Arrange: b の connect() が phase の待ちに入っている。
      const { connecting, cleanup } = await startConnectWaitingIn(phase);

      // Act: 待機中に close する。
      await cleanup();
      const old = await connecting;

      // Assert: connect() は 1 秒以内に従来どおり "ICE negotiation failed" で決着する。
      expect(old.error).not.toBeInstanceOf(IceRestartedError);
      expect((old.error as Error).message).toBe("ICE negotiation failed");
      expect(old.elapsedMs).toBeLessThan(1000);
    });
  });
});

/** The wait for the next check slot (Ta, 20 ms), in virtual time. */
describe("connect() waiting for the next check slot", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Let everything that needs no timer happen. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  test.each([
    {
      end: "restart()",
      act: (h: Harness) => h.connection.restart(),
      restarted: true,
    },
    {
      end: "restartRemote()",
      act: (h: Harness) => h.connection.restartRemote(),
      restarted: true,
    },
    {
      end: "close()",
      act: (h: Harness) => h.connection.close(),
      restarted: false,
    },
  ])(
    "$end settles it without waiting for the rest of the slot",
    async ({ act, restarted }) => {
      // Arrange: 応答のない pair が 3 つあり、2 つ目の check を送った 5 ms 後にいる。
      const h = createNominationHarness();
      for (const priority of [300, 200, 100]) await h.addRemote(priority);
      const record = recordConnect(h.connection);
      await vi.advanceTimersByTimeAsync(25);
      expect(h.requests()).toHaveLength(2);
      expect(record.outcome).toBe("pending");
      const endedAt = Date.now();

      try {
        // Act: 世代を終わらせる (仮想時間は進めない)。
        void act(h);
        await settle();

        // Assert: 同じ時刻に、世代の終わり方に応じたエラーで決着する。
        expect(record.outcome).toBe("rejected");
        expect(record.settledAt).toBe(endedAt);
        expect(record.error instanceof IceRestartedError).toBe(restarted);
        if (!restarted) {
          expect(record.error!.message).toBe("ICE negotiation failed");
        }

        // Act: 元の待機が終わる時刻を過ぎる。
        await vi.advanceTimersByTimeAsync(100);

        // Assert: 終わった世代の loop は 3 つ目の check を送らない。
        expect(h.requests()).toHaveLength(2);
      } finally {
        await h.connection.close();
      }
    },
  );

  test("an abandoned nomination fails it without waiting for the rest of the slot", async () => {
    // Arrange: end-of-candidates の前に唯一の pair が成功し、その指名は応答待ちになっている。
    const h = createNominationHarness({ nominationReply: () => "hold" });
    const pair = await h.addRemote(100);
    const record = recordConnect(h.connection);
    await settle();
    await h.succeed(pair);
    const abandoned = vi.spyOn(h.connection as any, "nominationAbandoned");

    try {
      // Act: 指名が断念されるまで、スロットの途中 (5 ms) で応答待ちの要求を失敗させ続ける。
      await vi.advanceTimersByTimeAsync(5);
      for (let i = 0; i < 500 && !abandoned.mock.calls.length; i++) {
        await h.timeOutPending();
        if (abandoned.mock.calls.length) break;
        await vi.advanceTimersByTimeAsync(20);
      }
      const abandonedAt = Date.now();
      await settle();

      // Assert: 断念と同じ時刻に、これまでと同じエラーで決着する。
      expect(abandoned).toHaveBeenCalledTimes(1);
      expect(record.outcome).toBe("rejected");
      expect(record.settledAt).toBe(abandonedAt);
      expect(record.error!.message).toBe("ICE negotiation failed");
      expect(h.connection.state).toBe("failed");
    } finally {
      await h.connection.close();
    }
  });

  test.each(["restart", "restartRemote"] as const)(
    "a late success of the generation %s() ended neither wakes nor connects the next one",
    async (end) => {
      // Arrange: 中断の signal を無視する socket で、旧世代の check が応答待ちになっている。
      const h = createNominationHarness({
        nomination: "semi-aggressive",
        nominationReply: () => "hold",
        honorSignal: false,
      });
      const oldPair = await h.addRemote(100);
      const old = h.connection.connect().catch((error) => error);
      await vi.advanceTimersByTimeAsync(5);
      const [oldRequest] = h.requestsTo(oldPair);

      try {
        // Act: restart し、新しい世代の pair 2 つで connect() を始める。
        await h.connection[end]();
        h.connection.localCandidatesEnd = true;
        h.connection.remoteUsername = "remote2";
        h.connection.remotePassword = "remote-password-1111111111";
        const high = await h.addRemote(300);
        const low = await h.addRemote(200);
        const startedAt = Date.now();
        const record = recordConnect(h.connection);
        await vi.advanceTimersByTimeAsync(5);

        // Act: 新しい世代の待機中に、旧世代の check が遅れて成功する。
        oldRequest.release("success");
        await settle();

        // Assert: 旧世代は IceRestartedError で終わり、新しい世代は待機を続けて次の check を早めない。
        expect(await old).toBeInstanceOf(IceRestartedError);
        expect(record.outcome).toBe("pending");
        expect(h.requestsTo(low)).toHaveLength(0);

        // Act: 次のスロットまで進める。
        await vi.advanceTimersByTimeAsync(20);

        // Assert: 2 つ目の check は 20 ms の間隔を保つ。
        expect(h.requestsTo(high)[0].at).toBe(startedAt);
        expect(h.requestsTo(low)[0].at).toBe(startedAt + 20);

        // Act: 新しい世代の pair が成功する。
        await h.release(high);

        // Assert: 新しい世代は自分の選択で、その時刻に接続する。
        expect(h.connection.nominated).toBe(high);
        expect(record.outcome).toBe("connected");
        expect(record.settledAt).toBe(record.selectedAt);
      } finally {
        await h.connection.close();
      }
    },
  );
});
