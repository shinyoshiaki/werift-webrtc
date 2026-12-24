import { describe, expect, test } from "vitest";

import type { Connection } from "../../src/ice";
import { CandidatePairState } from "../../src/iceBase";
import {
  createLoopbackCheckPair,
  delayOutgoingStun,
  dropIncomingChecks,
  dropOutgoingStunFor,
  filterUntilSent,
  runBothFilteredLossBurst,
  waitUntil,
} from "../utils";

/**
 * Regression scenarios S1-S5 of the connectivity check timing.
 *
 * They run with the default timing scaled by 0.1 (a check every 20 ms,
 * failure after 750 ms), so the ratios match production without slow tests.
 * The default values themselves are checked by
 * `tests/ice/connectivity-check-timing.test.ts`.
 *
 * develop (`7ec2895b`) sent at 0 / 0.05 / 0.15 / 0.35 / 0.75 s and failed at
 * 1.55 s; its measured outcome of every scenario is in
 * `docs/design/connectivity-check-timing.md`. The "develop timeout" tests
 * below keep that 1.55 s with the new interval: they must fail (or need a
 * check of the FAILED pair), so the scenarios do depend on the timeout.
 */
const SCALE = 0.1;
const TIMING = { intervalMs: 200 * SCALE, timeoutMs: 7500 * SCALE };

/** Whether a pair of `connection` has been FAILED since this call. */
function observeFailure(connection: Connection) {
  let failed = false;
  for (const pair of connection.candidatePairs) {
    const updateState = pair.updateState.bind(pair);
    pair.updateState = (state) => {
      failed ||= state === CandidatePairState.FAILED;
      updateState(state);
    };
  }
  return () => failed;
}

describe("connectivity check timing scenarios", () => {
  test.each([0.5, 1.6, 3, 5])(
    "S1: delayed answer of %s s connects once the offerer checks",
    async (delaySeconds) => {
      // Arrange: answerer (b) が先に check を始め、offerer (a) の NAT フィルタは
      // a が送るまで b からの受信を落とす。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckTiming: TIMING,
      });
      try {
        filterUntilSent(a);
        const bFailed = observeFailure(b);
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

        // Assert: 両側が接続し、b は最初の check のまま失敗を経ていない。
        // 所要時間は既定値のまま仮想時計で検証する
        // (tests/ice/triggered-check.test.ts)。
        expect(a.state).toBe("connected");
        expect(b.state).toBe("connected");
        expect(bFailed()).toBe(false);
      } finally {
        await close();
      }
    },
  );

  test("S1: a delayed answer beyond the check timeout still connects within grace", async () => {
    // Arrange: 10 s (scaled 1 s) は 0.75 s の期限を超える。
    const { a, b, close } = await createLoopbackCheckPair({
      connectivityCheckTiming: TIMING,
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

  test("S2: both sides behind NAT filters, with a start offset and an initial loss burst, connect after the burst", async () => {
    // Arrange: develop が両側とも失敗した条件 (開始 0.2 s ずれ + 1 s の初期損失)
    // を 0.5 倍で再現する。grace は 3 s 相当。
    const scale = 0.5;
    const condition = { offsetMs: 200 * scale, burstMs: 1000 * scale };
    const options = {
      connectivityCheckTiming: {
        intervalMs: 200 * scale,
        timeoutMs: 7500 * scale,
      },
      incomingCheckTimeout: 3 * scale,
    };

    // Act: 両側が connect する。
    const result = await runBothFilteredLossBurst(options, condition);

    // Assert: バースト後の check が NAT を開き、両側が接続する。
    expect(result.statuses).toEqual(["fulfilled", "fulfilled"]);
    expect(result.states).toEqual(["connected", "connected"]);
    expect(result.nominated.every((pair) => pair !== undefined)).toBe(true);
    expect(
      result.pairStates.every(
        (state) => state === CandidatePairState.SUCCEEDED,
      ),
    ).toBe(true);
    // Assert: 損失が終わってから 1 間隔 + 往復分で接続する (上限は負荷の余裕込み)。
    expect(result.elapsedMs).toBeGreaterThanOrEqual(condition.burstMs);
    expect(result.elapsedMs).toBeLessThan(condition.burstMs + 1000);
  });

  test.each([1.0, 1.5, 2.5])(
    "S3: high RTT of %s s over the UDP path succeeds within the check timeout",
    async (rttSeconds) => {
      // Arrange: 両方向に片道 RTT/2 の遅延を入れる (0.1 倍スケール)。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckTiming: TIMING,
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

        // Assert: 期限内の RTT では両側が接続し、pair が成功している。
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
    "S4: an initial loss burst of %s s still connects with a later check",
    async (burstSeconds) => {
      // Arrange: バースト時間を 0.1 倍し、両方向の送信をその間落とす。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckTiming: TIMING,
      });
      try {
        const burstMs = burstSeconds * 1000 * SCALE;
        dropOutgoingStunFor(a, burstMs);
        dropOutgoingStunFor(b, burstMs);

        // Act: バースト中も check を続ける。
        await expect(Promise.all([a.connect(), b.connect()])).resolves.toEqual([
          undefined,
          undefined,
        ]);

        // Assert: バースト後に送られた check で接続する。
        expect(a.state).toBe("connected");
        expect(b.state).toBe("connected");
        for (const pair of [...a.candidatePairs, ...b.candidatePairs]) {
          expect(pair.requestsSent).toBeGreaterThan(1);
        }
      } finally {
        await close();
      }
    },
  );

  describe("develop timeout (1.55 s) under the same conditions", () => {
    const DEVELOP_TIMEOUT = { ...TIMING, timeoutMs: 1550 * SCALE };
    const GRACE_SECONDS = 2 * SCALE;

    test("S1 control: a 1.6 s delayed answer only connects through a check of the FAILED pair", async () => {
      // Arrange: S1 と同じく a の NAT フィルタを閉じ、b が先に check を始める。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckTiming: DEVELOP_TIMEOUT,
      });
      try {
        filterUntilSent(a);
        const bFailed = observeFailure(b);
        const bConnecting = b.connect();
        bConnecting.catch(() => {});
        await waitUntil(bFailed);

        // Act: 期限 (1.55 s 相当) を過ぎてから a が check を始める。
        await expect(Promise.all([a.connect(), bConnecting])).resolves.toEqual([
          undefined,
          undefined,
        ]);

        // Assert: b は失敗した pair への triggered check で復帰する。
        expect(b.state).toBe("connected");
      } finally {
        await close();
      }
    });

    test.each([
      { name: "S3 control: an RTT of 2.5 s", rttMs: 2500, burstMs: 0 },
      { name: "S4 control: a loss burst of 2 s", rttMs: 0, burstMs: 2000 },
      { name: "S4 control: a loss burst of 4 s", rttMs: 0, burstMs: 4000 },
    ])("$name fails", async ({ rttMs, burstMs }) => {
      // Arrange: 遅延または初期損失を両方向に入れ、grace を 0.2 s (2 s 相当) にする。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckTiming: DEVELOP_TIMEOUT,
        incomingCheckTimeout: GRACE_SECONDS,
      });
      try {
        for (const agent of [a, b]) {
          delayOutgoingStun(agent, (rttMs * SCALE) / 2);
          if (burstMs > 0) dropOutgoingStunFor(agent, burstMs * SCALE);
        }

        // Act: 両側から同時に check する。
        const results = await Promise.allSettled([a.connect(), b.connect()]);

        // Assert: 応答が期限に間に合わず、両側とも失敗する。
        expect(results.map((result) => result.status)).toEqual([
          "rejected",
          "rejected",
        ]);
        expect([a.state, b.state]).toEqual(["failed", "failed"]);
      } finally {
        await close();
      }
    });
  });

  test("S5: unreachable paths fail in finite time after timeout and grace", async () => {
    // Arrange: 全経路で相手の check を落とし、grace を 1 秒にする。
    const { a, b, close } = await createLoopbackCheckPair({
      connectivityCheckTiming: TIMING,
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

      // Assert: 期限 (0.75 s) + grace の範囲で有限時間に failed になる。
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
