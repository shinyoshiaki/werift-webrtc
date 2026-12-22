import { describe, expect, test, vi } from "vitest";

import { CandidatePairState } from "../../src/iceBase";
import {
  createLoopbackCheckPair,
  delayOutgoingStun,
  developConnectivityCheckRto,
  dropIncomingChecks,
  dropOutgoingStunFor,
  filterUntilSent,
  runBothFilteredLossBurst,
  waitUntil,
} from "../utils";

/**
 * Regression scenarios S1-S8 of the connectivity check RTO/lifetime change.
 *
 * S1-S5 (except S2) run with the default schedule scaled by 0.1 (500/1000/2000/2000/2000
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
 * the grace while this change connects. The S2 pair of tests below runs that
 * exact condition with both the develop schedule (must deadlock, measured
 * values: requestsSent 1 / 1, retransmissionsSent 8) and the new schedule
 * (must connect, without a FAILED pair); the real-time develop / branch measurements are in the
 * design doc section "S2 develop vs this change".
 */
const SCALE = 0.1;
const RTO = {
  initialMs: 500 * SCALE,
  maxMs: 2000 * SCALE,
  retransmissions: 4,
};

describe("connectivity check lifetime scenarios", () => {
  test.each([0.5, 1.6, 3, 5])(
    "S1: delayed answer of %s s connects as soon as the offerer checks, not at the next retransmission",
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

        // Assert: a の check が b の triggered check を起こし、b は元の
        // transaction の次の再送を待たずに 2 本目で接続する。所要時間は既定値の
        // まま仮想時計で検証する (tests/ice/triggered-check.test.ts)。
        expect(a.state).toBe("connected");
        expect(b.state).toBe("connected");
        expect(b.candidatePairs[0]!.requestsSent).toBe(2);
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

  // develop (`7ec2895b`) の実測と同じ S2 条件 (両側 NAT フィルタ + 開始 0.2 s
  // ずれ + 全送信を覆う 1 s の初期損失、grace 3 s) を 0.5 倍スケールで再現する。
  // 最後の送信と損失終了の差が 0.1 倍では 5 ms しかなく、負荷で順序が逆転する。
  const S2_SCALE = 0.5;
  const S2_CONDITION = { offsetMs: 200 * S2_SCALE, burstMs: 1000 * S2_SCALE };
  const S2_GRACE_SECONDS = 3 * S2_SCALE;

  test("S2 baseline: the develop schedule deadlocks both sides under NAT filters, offset and an initial loss burst", async () => {
    // Arrange: develop の 50/100/200/400/800 ms スケジュール (0.5 倍) を注入する。
    const options = {
      connectivityCheckRto: developConnectivityCheckRto(S2_SCALE),
      incomingCheckTimeout: S2_GRACE_SECONDS,
    };

    // Act: S2 条件で両側が connect する。
    const result = await runBothFilteredLossBurst(options, S2_CONDITION);

    // Assert: develop の実測どおり、全送信がバーストに落ちて両側の pair が FAILED に
    // なり、triggered check の起点がないまま grace で両側とも失敗する。
    expect(result.statuses).toEqual(["rejected", "rejected"]);
    expect(result.states).toEqual(["failed", "failed"]);
    expect(
      result.pairStates.every((state) => state === CandidatePairState.FAILED),
    ).toBe(true);
    // Assert: develop 実測と同じく各側 1 transaction (5 送信、再送 4 回ずつ) で尽きる。
    expect(result.requestsSent).toEqual([1, 1]);
    expect(result.retransmissionsSent).toBe(8);
    // Assert: 失敗は寿命 (0.775 s) ではなく grace (1.5 s) の満了で起きる。
    expect(result.elapsedMs).toBeGreaterThanOrEqual(S2_GRACE_SECONDS * 1000);
    expect(result.elapsedMs).toBeLessThan(S2_GRACE_SECONDS * 1000 + 1000);
  });

  test("S2: the same condition connects with the new default schedule", async () => {
    // Arrange: 新しい既定スケジュール (0.5 倍) と baseline と同じ grace を使う。
    const options = {
      connectivityCheckRto: {
        ...RTO,
        initialMs: 500 * S2_SCALE,
        maxMs: 2000 * S2_SCALE,
      },
      incomingCheckTimeout: S2_GRACE_SECONDS,
    };

    // Act: baseline と同一の S2 条件で両側が connect する。
    const result = await runBothFilteredLossBurst(options, S2_CONDITION);

    // Assert: バースト後の再送が NAT を開き、両側が接続する。
    expect(result.statuses).toEqual(["fulfilled", "fulfilled"]);
    expect(result.states).toEqual(["connected", "connected"]);
    expect(result.nominated.every((pair) => pair !== undefined)).toBe(true);
    expect(
      result.pairStates.every(
        (state) => state === CandidatePairState.SUCCEEDED,
      ),
    ).toBe(true);
    // Assert: b の再送が a に届いて pair が開き、FAILED を経ずに成立している
    // (a は In-Progress のまま triggered check を送るので 2 本になりうる)。
    expect(Math.max(...result.requestsSent)).toBeLessThanOrEqual(2);
    expect(result.retransmissionsSent).toBeGreaterThan(0);
    // Assert: 接続は最初の transaction の寿命 (7.5 s の 0.5 倍) 内に収まる。
    expect(result.elapsedMs).toBeLessThan(
      S2_CONDITION.offsetMs + 7500 * S2_SCALE,
    );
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

  describe("develop schedule baseline (same conditions, develop schedule injected)", () => {
    // develop の 50/100/200/400/800 ms スケジュール (0.1 倍) を注入し、設計文書の
    // develop 実測表 (docs/design/connectivity-check-rto.md) の結果を同じ条件で固定する。
    const DEVELOP_RTO = developConnectivityCheckRto(SCALE);
    const BASELINE_GRACE_SECONDS = 2 * SCALE;

    test("S1 baseline: a 1.6 s delayed answer needs a triggered check on develop", async () => {
      // Arrange: S1 と同じく a の NAT フィルタを閉じ、b が先に check を始める。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckRto: DEVELOP_RTO,
      });
      try {
        filterUntilSent(a);
        const bConnecting = b.connect();
        bConnecting.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 1600 * SCALE));

        // Act: 寿命 (1.55 s 相当) を過ぎてから a が check を始める。
        await expect(Promise.all([a.connect(), bConnecting])).resolves.toEqual([
          undefined,
          undefined,
        ]);

        // Assert: develop では b の元 transaction が尽き、triggered check (2 本目) で
        // 復帰する。
        expect(b.state).toBe("connected");
        expect(b.candidatePairs[0]!.requestsSent).toBeGreaterThanOrEqual(2);
      } finally {
        await close();
      }
    });

    test("S3 baseline: an RTT of 2.5 s fails on develop", async () => {
      // Arrange: 片道 RTT/2 の遅延を両方向に入れ、grace を 0.2 s (2 s 相当) にする。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckRto: DEVELOP_RTO,
        incomingCheckTimeout: BASELINE_GRACE_SECONDS,
      });
      try {
        const oneWayMs = (2500 * SCALE) / 2;
        delayOutgoingStun(a, oneWayMs);
        delayOutgoingStun(b, oneWayMs);

        // Act: 両側から同時に check する。
        const results = await Promise.allSettled([a.connect(), b.connect()]);

        // Assert: 応答が 1.55 s の寿命の後に届き、両側とも失敗する。
        expect(results.map((result) => result.status)).toEqual([
          "rejected",
          "rejected",
        ]);
        expect(a.state).toBe("failed");
        expect(b.state).toBe("failed");
      } finally {
        await close();
      }
    });

    test.each([0.8, 2, 4])(
      "S4 baseline: an initial loss burst of %s s fails on develop",
      async (burstSeconds) => {
        // Arrange: 両方向の送信をバーストの間落とし、grace を 0.2 s (2 s 相当) にする。
        const { a, b, close } = await createLoopbackCheckPair({
          connectivityCheckRto: DEVELOP_RTO,
          incomingCheckTimeout: BASELINE_GRACE_SECONDS,
        });
        try {
          // 最後の送信 (75 ms) と最短の損失終了 (80 ms) の差はわずか 5 ms。
          // 全送信が落ちる条件なので、実ソケットの受信を待たず仮想時計で進める。
          vi.useFakeTimers();
          const burstMs = burstSeconds * 1000 * SCALE;
          dropOutgoingStunFor(a, burstMs);
          dropOutgoingStunFor(b, burstMs);

          // Act: 両側から同時に check する。
          const connecting = Promise.allSettled([a.connect(), b.connect()]);
          await vi.advanceTimersByTimeAsync(BASELINE_GRACE_SECONDS * 1000 + 50);
          const results = await connecting;

          // Assert: 5 送信 (最後は 0.75 s) がすべてバーストに落ち、両側の pair が
          // FAILED になって grace で失敗する (develop 実測: 再送 4 回ずつ)。
          expect(results.map((result) => result.status)).toEqual([
            "rejected",
            "rejected",
          ]);
          const pairs = [...a.candidatePairs, ...b.candidatePairs];
          expect(
            pairs.every((pair) => pair.state === CandidatePairState.FAILED),
          ).toBe(true);
          expect(
            pairs.reduce((sum, pair) => sum + pair.retransmissionsSent, 0),
          ).toBe(8);
        } finally {
          vi.useRealTimers();
          await close();
        }
      },
    );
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
