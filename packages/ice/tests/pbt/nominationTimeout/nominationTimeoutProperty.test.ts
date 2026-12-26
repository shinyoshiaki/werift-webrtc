import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { classes } from "../../../src/stun/const";
import { createVirtualCheckPair } from "../../utils";

/**
 * Each unanswered regular nomination costs one UDP check timeout, for up to
 * three transactions regardless of grace. WERIFT_ICE_NOMINATION_TIMEOUT_SEEDS
 * defaults to 50 cases from WERIFT_ICE_NOMINATION_TIMEOUT_SEED (default 1).
 *
 * Virtual time with the real STUN transactions: with a short timeout, a late
 * event loop would fail the ordinary check before any nomination. `tests/ice/nomination.test.ts` measures the default settings
 * over real sockets.
 */
function draw(seed: number) {
  const random = seededRandom(seed);
  return {
    // A third sends once: the interval is not shorter than the timeout.
    timing: random.chance(1 / 3)
      ? { intervalMs: 2_000, timeoutMs: random.int(30, 2_000) }
      : {
          intervalMs: random.int(20, 1_000),
          timeoutMs: random.int(1_001, 10_000),
        },
    oneWayMs: random.int(1, 10),
    earlyControlling: random.chance(0.5),
  };
}

describe(
  "nomination timeout property: check timing × RTT × role",
  propertyOptions(),
  () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const { cases, title, replay, seedSelected } = propertySeeds(
      "WERIFT_ICE_NOMINATION_TIMEOUT",
      { seeds: 50 },
    );

    test.each(cases)(
      title("regular nomination exhausts exactly three UDP transactions"),
      async ({ seed }) => {
        // Arrange: 仮想のネットワークで、指名の応答だけを全損させる。
        const c = draw(seed);
        const why = `${replay(seed)} ${JSON.stringify(c)}`;
        const { intervalMs, timeoutMs } = c.timing;
        const nominations = new Map<string, number>();
        let nominationSends = 0;
        const h = await createVirtualCheckPair({
          oneWayMs: c.oneWayMs,
          filtered: { early: false, late: false },
          earlyControlling: c.earlyControlling,
          drop: ({ message }) => {
            const id = message.transactionIdHex;
            if (message.messageClass !== classes.REQUEST) {
              return nominations.has(id);
            }
            if (message.attributesKeys.includes("USE-CANDIDATE")) {
              nominationSends++;
              if (!nominations.has(id)) nominations.set(id, Date.now());
            }
            return false;
          },
          options: { nomination: "regular", connectivityCheckTiming: c.timing },
        });
        const controlling = c.earlyControlling ? "early" : "late";
        try {
          // Act: 両端の接続を開始し、指名側が失敗するまで進める。
          h.connect("early");
          h.connect("late");
          await h.advance(
            3 * timeoutMs + 5_000,
            () => h[controlling].state === "failed",
          );
          const failedAt = Date.now();

          // Assert: 指名は 3 トランザクションちょうどで、最初の指名から
          // 期限の 3 倍で失敗する (既定の 30 秒の grace を待たない)。
          expect(h[controlling].state, why).toBe("failed");
          expect(nominations.size, why).toBe(3);
          // Assert: 各トランザクションは、期限まで固定間隔で送り直している。
          expect(nominationSends, why).toBe(
            3 * Math.ceil(timeoutMs / intervalMs),
          );
          const elapsed = failedAt - [...nominations.values()][0];
          expect(elapsed, why).toBeGreaterThanOrEqual(3 * timeoutMs - 5);
          expect(elapsed, why).toBeLessThanOrEqual(3 * timeoutMs + 20);

          // Assert: connect() も grace を待たずに reject する (結果は実際の
          // イベントループを 1 周してから届く)。
          await vi.waitFor(() =>
            expect(h.outcomes[controlling], why).toBe("failed"),
          );
          expect(Date.now() - failedAt, why).toBeLessThan(2_000);
        } finally {
          await h.close();
        }
      },
    );

    test.skipIf(seedSelected)("the default seeds cover every dimension", () => {
      // Assert: 1 回だけ送る設定と送り直す設定、両方のロールを引いている。
      const drawn = cases.map(({ seed }) => draw(seed));
      expect(
        new Set(drawn.map(({ timing }) => timing.intervalMs < timing.timeoutMs))
          .size,
      ).toBe(2);
      expect(new Set(drawn.map((c) => c.earlyControlling)).size).toBe(2);
    });
  },
);
