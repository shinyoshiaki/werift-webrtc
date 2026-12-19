import { describe, expect, test } from "vitest";

import { CandidatePairState } from "../../src/iceBase";
import {
  createLoopbackCheckPair,
  dropIncomingChecks,
  filterUntilSent,
  waitUntil,
} from "../utils";

/**
 * Regression scenarios S1-S8 of the connectivity check RTO/lifetime change.
 *
 * S1-S5 run with the default schedule scaled by 0.1 (500/1000/2000/2000/2000
 * ms -> 50/100/200/200/200 ms, lifetime 750 ms) so the ratios and retry
 * positions match production without slow tests. The default schedule itself
 * is checked in real time by
 * `tests/ice/connectivity-check-rto.test.ts` ("real time: the default UDP
 * policy ...").
 *
 * Baseline recorded on develop (`5b5a3a8`, source identical to the HEAD
 * `fb6773cb` before this change): default UDP checks send at 0 / 0.05 / 0.15
 * / 0.35 / 0.75 s and fail at 1.55 s after 5 sends (4 retransmissions).
 * With an initial loss burst longer than 0.75 s both sides' checks fail at
 * 1.55 s (S4), an RTT above about 1.55 s fails the pair (S3), and with
 * `incomingCheckTimeout: 0` the connection fails at 1.55 s. A one-sided NAT
 * filter / start offset can recover through a triggered check within the
 * 30 s grace on develop (S1/S2), but both sides' pairs failing before either
 * sends a recoverable check leaves no trigger (S2 with loss / S5). See
 * `docs/design/connectivity-check-rto.md`.
 */
const SCALE = 0.1;
const RTO = {
  initialMs: 500 * SCALE,
  maxMs: 2000 * SCALE,
  retransmissions: 4,
};

describe("connectivity check lifetime scenarios", () => {
  test.each([0.5, 1.6, 3, 5])(
    "S1: delayed answer of %s s succeeds in the original transaction behind an offerer NAT filter",
    async (delaySeconds) => {
      // Arrange: answerer (b) が先に check を始め、offerer (a) の NAT フィルタは
      // a が送るまで b からの受信を落とす。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckRto: RTO,
      });
      try {
        filterUntilSent(a);
        const bConnecting = b.connect();
        bConnecting.catch(() => {});
        await new Promise((resolve) =>
          setTimeout(resolve, delaySeconds * 1000 * SCALE),
        );

        // Act: 遅延した answer のように a が check を始める。
        await expect(Promise.all([a.connect(), bConnecting])).resolves.toEqual([
          undefined,
          undefined,
        ]);

        // Assert: 元の transaction のまま接続し、triggered check を増やさない。
        expect(a.state).toBe("connected");
        expect(b.state).toBe("connected");
        expect(b.candidatePairs[0]!.requestsSent).toBe(1);
      } finally {
        await close();
      }
    },
  );

  test("S1: a delayed answer beyond the check lifetime still connects within grace", async () => {
    // Arrange: 10 s (scaled 1 s) は 0.75 s の寿命を超える。
    const { a, b, close } = await createLoopbackCheckPair({
      connectivityCheckRto: RTO,
    });
    try {
      filterUntilSent(a);
      const bConnecting = b.connect();
      bConnecting.catch(() => {});
      await waitUntil(() =>
        b.candidatePairs.some(
          (pair) => pair.state === CandidatePairState.FAILED,
        ),
      );

      // Act: grace の内に a が check を始める。
      await expect(Promise.all([a.connect(), bConnecting])).resolves.toEqual([
        undefined,
        undefined,
      ]);

      // Assert: b の失敗 pair への triggered check で復帰する。
      expect(b.state).toBe("connected");
      expect(b.candidatePairs[0]!.requestsSent).toBeGreaterThanOrEqual(2);
    } finally {
      await close();
    }
  });

  test("S2: both sides behind NAT filters with a start offset connect", async () => {
    // Arrange: 両側に address-dependent NAT フィルタを置き、b を先に始める。
    const { a, b, close } = await createLoopbackCheckPair({
      connectivityCheckRto: RTO,
    });
    try {
      filterUntilSent(a);
      filterUntilSent(b);
      const bConnecting = b.connect();
      bConnecting.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 300));

      // Act: 少し遅れて a も check を始める。
      await expect(Promise.all([a.connect(), bConnecting])).resolves.toEqual([
        undefined,
        undefined,
      ]);

      // Assert: 新しい寿命の中で両側の pair が成立する。
      expect(a.state).toBe("connected");
      expect(b.state).toBe("connected");
      expect(a.nominated).toBeDefined();
      expect(b.nominated).toBeDefined();
    } finally {
      await close();
    }
  });

  test("S5: unreachable paths fail in finite time after lifetime and grace", async () => {
    // Arrange: 全経路で相手の check を落とし、grace を 1 秒にする。
    const { a, b, close } = await createLoopbackCheckPair({
      connectivityCheckRto: RTO,
      incomingCheckTimeout: 1,
    });
    try {
      // dropIncomingChecks は接続前の protocol に適用する。
      const { a: aWithDrop, b: bWithDrop } = { a, b };
      // Arrange 時点で protocol は gather 済みなので、ここで受信を落とす。
      const dropA = dropIncomingChecks(aWithDrop);
      const dropB = dropIncomingChecks(bWithDrop);
      const startedAt = Date.now();

      // Act: 両側が end-of-candidates 済みで connect する。
      const results = await Promise.allSettled([a.connect(), b.connect()]);
      const elapsed = Date.now() - startedAt;

      // Assert: 寿命 (0.75 s) + grace の範囲で有限時間に failed になる。
      expect(results.map((result) => result.status)).toEqual([
        "rejected",
        "rejected",
      ]);
      expect(a.state).toBe("failed");
      expect(b.state).toBe("failed");
      expect(elapsed).toBeGreaterThanOrEqual(600);
      expect(elapsed).toBeLessThan(3000);
      dropA.release();
      dropB.release();
    } finally {
      await close();
    }
  });
});
