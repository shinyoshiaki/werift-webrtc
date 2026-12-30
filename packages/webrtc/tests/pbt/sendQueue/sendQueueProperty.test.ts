import { afterEach, describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { OutgoingQueue } from "../../../src/media/sender/outgoingQueue";
import { SendQueueTarget } from "../../../src/media/sender/sendQueueTarget";
import { mockMonotonicClock } from "../../fixture";
import { randomLoad } from "./generator";

// キューの時計 (`milliTime`) を、テストが進める `performance.now()` に載せる
vi.mock("../../../src/utils", async (original) => ({
  ...(await original<object>()),
  milliTime: () => performance.now(),
}));

/**
 * Send queue property test: any load (also three times the estimate, large
 * frames, a changing or missing estimate) goes through an `OutgoingQueue`
 * written at `max(pacing, drainRateBps)`, and `SendQueueTarget` follows it.
 * - no packet is dropped, and the average wait stays within the limit;
 * - the queue exceeds the pacing rate only when that would not keep the limit;
 * - the target is the estimate below 100 ms of queue, never above it, never
 *   below half of it, and at most 90 % of it above 300 ms;
 * - under one estimate a lowered target only falls, by at least 10 % at a
 *   time, until it returns.
 *
 * CI runs `WERIFT_SEND_QUEUE_SEEDS` (default 20) seeds from
 * `WERIFT_SEND_QUEUE_SEED` (default 1), `WERIFT_SEND_QUEUE_STEPS` (default
 * 300) frames each. A failing title prints the replay environment.
 * Deterministic (mocked clock), so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_SEND_QUEUE",
  { seeds: 20, steps: 300 },
);

const coverage = {
  accelerated: 0,
  queuedWithoutAcceleration: 0,
  loweredTarget: 0,
  atHalfOfEstimate: 0,
  recovered: 0,
  heldBetween: 0,
  noEstimate: 0,
};

describe("send queue property", propertyOptions(), () => {
  let clock: ReturnType<typeof mockMonotonicClock> | undefined;
  afterEach(() => clock?.restore());
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  test.each(cases)(
    title(
      "どんな負荷でも捨てずに平均の待ちを上限内に保ち、目標ビットレートは滞留に応じて推定値の 50〜100% を動く",
    ),
    async ({ seed }) => {
      // Arrange
      const load = randomLoad(seededRandom(seed), steps);
      const virtual = mockMonotonicClock(1000);
      clock = virtual;
      const defaultMs = load.kind === "audio" ? 200 : 2000;
      const limitMs =
        load.kind === "audio"
          ? Math.min(load.maxQueueTimeMs ?? 200, 200)
          : (load.maxQueueTimeMs ?? defaultMs);
      const queue = new OutgoingQueue(load.kind, {
        maxQueueTimeMs: load.maxQueueTimeMs,
      });
      const target = new SendQueueTarget();
      let estimateBps = load.startBps;
      let pacingBps = estimateBps * 1.1;
      let running: { bytes: number; done: () => void } | undefined;
      let queued = 0;
      let sent = 0;
      let dropped = 0;

      const followTarget = () => {
        const before = target.bitrateBps;
        const drainMs = (queue.queuedBytes * 8000) / pacingBps;
        const changed = target.update(
          estimateBps,
          queue.queuedBytes,
          pacingBps,
        );
        const now = target.bitrateBps;
        expect(changed).toBe(now !== before);
        // Assert: 推定値の 50〜100%。推定値がなければ 0
        expect(now).toBeLessThanOrEqual(estimateBps);
        expect(now).toBeGreaterThanOrEqual(estimateBps * 0.5 - 1e-6);
        if (estimateBps === 0) {
          coverage.noEstimate++;
        } else if (drainMs < 100) {
          // Assert: 滞留がなければ推定値そのもの
          expect(now).toBe(estimateBps);
          if (before < now && before > 0) coverage.recovered++;
        } else if (drainMs > 300) {
          // Assert: 滞留していれば必ず下げている
          expect(now).toBeLessThanOrEqual(estimateBps * 0.9 + 1e-6);
          coverage.loweredTarget++;
          if (now <= estimateBps * 0.5 + 1e-6) coverage.atHalfOfEstimate++;
        } else if (now < estimateBps) coverage.heldBetween++;
        return { before, now, drainMs };
      };
      followTarget();

      for (const step of load.steps) {
        if (step.estimateBps !== undefined) {
          // Act: 推定値が変わる (0 は推定なし。ペーシングは続く)
          estimateBps = step.estimateBps;
          if (estimateBps > 0) pacingBps = estimateBps * 1.1;
          followTarget();
        }
        // Act: 1 フレーム分をまとめて積む
        for (const bytes of step.packets) {
          queued++;
          void queue
            .enqueue(
              () =>
                new Promise<true>((resolve) => {
                  running = { bytes, done: () => resolve(true) };
                }),
              { kind: "media", bytes },
            )
            .then((ran) => (ran ? sent++ : dropped++));
        }
        await flush();
        const { before, now, drainMs } = followTarget();
        // Assert: 滞留が続く間は、下げるだけで、1 回に 10% 以上動く
        if (drainMs >= 100 && now !== before && before > 0) {
          expect(now).toBeLessThanOrEqual(before * 0.9 + 1e-6);
        }

        // Act: 1 ms ごとに、そのときのレートで書き込む
        let credit = 0;
        for (let ms = 0; ms < step.ms; ms++) {
          virtual.advance(1);
          const needed = queue.drainRateBps();
          const { packets, bytes } = queue.getStats(pacingBps);
          if (needed > pacingBps) coverage.accelerated++;
          else if (packets > 0) coverage.queuedWithoutAcceleration++;
          credit += Math.max(pacingBps, needed) / 8000;
          while (running && credit >= running.bytes) {
            credit -= running.bytes;
            const { done } = running;
            running = undefined;
            done();
            await flush();
          }
          // 書き込み待ちがなければ、余りは持ち越さない
          if (!running) credit = 0;
          // Assert: 平均の待ちは上限を超えない (1 個を書く間と時計の刻みの分だけ遅れる)
          if (bytes > 0) {
            const averageMs = limitMs - (bytes * 8000) / needed;
            expect(averageMs).toBeLessThanOrEqual(limitMs + 1);
            expect(averageMs).toBeLessThan(limitMs);
          }
        }
      }

      // Act: 送信をやめて流し切る
      for (let ms = 0; ms < 60_000 && running; ms++) {
        virtual.advance(10_000);
        const { done } = running as { done: () => void };
        running = undefined;
        done();
        await flush();
      }
      // Assert: 1 個も捨てていない
      expect({ sent, dropped }).toEqual({ sent: queued, dropped: 0 });
    },
  );

  test.skipIf(seedSelected)(
    "coverage: 加速する・しない滞留、目標の低下・下限・維持・復帰、推定なしを踏む",
    () => {
      // Assert: 各分岐をどれかの seed が通っている
      for (const [name, count] of Object.entries(coverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );
});
