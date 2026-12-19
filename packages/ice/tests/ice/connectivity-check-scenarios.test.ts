import { describe, expect, test } from "vitest";

import { CandidatePairState } from "../../src/iceBase";
import {
  createLoopbackCheckPair,
  delayOutgoingStun,
  dropIncomingChecks,
  dropOutgoingStunFor,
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
 * Baseline measured on a temporary worktree of develop (`7ec2895b`, same
 * old schedule): default UDP checks send at 0 / 0.05 / 0.15 / 0.35 / 0.75 s
 * and fail at 1.55 s after 5 sends (4 retransmissions). See
 * `docs/design/connectivity-check-rto.md` for the measured outcome, elapsed
 * time and retransmission counts of each NAT-filter scenario. In particular,
 * both address-dependent NAT filters with a start offset alone recover via a
 * triggered check on develop; both sides exhausting their pairs (all pairs
 * FAILED, no check to trigger recovery) happens with both filters + offset +
 * an initial loss burst covering every send (1 s), and develop then fails at
 * the grace while this change connects.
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

  test("S2: both sides behind NAT filters with an offset and an initial loss burst connect (develop fails)", async () => {
    // Arrange: develop で両側の全 pair が FAILED になった条件 (両側 NAT フィルタ +
    // 開始 0.2 s ずれ + 全送信を覆う 1 s の初期損失。テストでは 0.1 倍にスケール)。
    const { a, b, close } = await createLoopbackCheckPair({
      connectivityCheckRto: RTO,
    });
    try {
      filterUntilSent(a);
      filterUntilSent(b);
      dropOutgoingStunFor(a, 1000 * SCALE);
      dropOutgoingStunFor(b, 1000 * SCALE);
      const bConnecting = b.connect();
      bConnecting.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 200 * SCALE));

      // Act: 少し遅れて a も check を始める。
      await expect(Promise.all([a.connect(), bConnecting])).resolves.toEqual([
        undefined,
        undefined,
      ]);

      // Assert: 新しい寿命の中ではバースト後の再送が NAT を開き、両側の pair が成立する。
      expect(a.state).toBe("connected");
      expect(b.state).toBe("connected");
      expect(a.nominated).toBeDefined();
      expect(b.nominated).toBeDefined();
      expect(
        [...a.candidatePairs, ...b.candidatePairs].every(
          (pair) => pair.state === CandidatePairState.SUCCEEDED,
        ),
      ).toBe(true);
    } finally {
      await close();
    }
  });

  test.each([1.0, 1.5, 2.5])(
    "S3: high RTT of %s s over the UDP path succeeds within the check lifetime",
    async (rttSeconds) => {
      // Arrange: 両方向に片道 RTT/2 の遅延を入れる (0.1 倍スケール)。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckRto: RTO,
      });
      try {
        const oneWayMs = (rttSeconds * 1000 * SCALE) / 2;
        delayOutgoingStun(a, oneWayMs);
        delayOutgoingStun(b, oneWayMs);

        // Act: 両側から同時に check する。
        await expect(Promise.all([a.connect(), b.connect()])).resolves.toEqual([
          undefined,
          undefined,
        ]);

        // Assert: 寿命内の RTT では両側が接続し、pair が成功している。
        expect(a.state).toBe("connected");
        expect(b.state).toBe("connected");
        expect(
          b.candidatePairs.every(
            (pair) => pair.state === CandidatePairState.SUCCEEDED,
          ),
        ).toBe(true);
      } finally {
        await close();
      }
    },
  );

  test.each([0.8, 2, 4])(
    "S4: an initial loss burst of %s s still connects with a later retransmission",
    async (burstSeconds) => {
      // Arrange: バースト時間を 0.1 倍し、両方向の送信をその間落とす。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckRto: RTO,
      });
      try {
        const burstMs = burstSeconds * 1000 * SCALE;
        dropOutgoingStunFor(a, burstMs);
        dropOutgoingStunFor(b, burstMs);

        // Act: バースト中も再送を続ける。
        await expect(Promise.all([a.connect(), b.connect()])).resolves.toEqual([
          undefined,
          undefined,
        ]);

        // Assert: バースト後に送られた再送で接続し、再送が発生している。
        expect(a.state).toBe("connected");
        expect(b.state).toBe("connected");
        const retransmissions = [
          ...a.candidatePairs,
          ...b.candidatePairs,
        ].reduce((sum, pair) => sum + pair.retransmissionsSent, 0);
        expect(retransmissions).toBeGreaterThan(0);
      } finally {
        await close();
      }
    },
  );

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
