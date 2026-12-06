import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { CandidatePair } from "../../src/iceBase";
import {
  createConsentCandidate,
  createConsentNetworkHarness,
  createFailoverHarness,
  createLinkMonitorHarness,
  LINK_MONITOR_CONFIGS,
  type LinkMonitorConfig,
} from "../utils";

/**
 * The selected pair's liveness and `disconnected` in every mode that sends
 * consent checks (ticket 6bbd76d2): semi-aggressive nomination,
 * renomination and regular nomination; a full or an ICE-lite peer; a UDP or
 * an ICE-TCP selected pair; controlling or controlled. Failover (moving to a
 * backup) applies only to some of them; the detection applies to all, with
 * the same thresholds (unwritable: 5 unanswered checks and 5 s since the
 * last response). RFC 7675's 30 s consent expiry stays as it is, and media
 * or data silence is never taken for a lost path.
 */
const label = (config: LinkMonitorConfig) =>
  `${config.nomination} / ${config.peer} peer / ${config.transport} / ${config.role}`;

const cases = LINK_MONITOR_CONFIGS.map((config) => ({
  name: label(config),
  config,
}));

/** The time of the last answered request to the selected pair. */
const lastAnsweredAt = (
  h: Awaited<ReturnType<typeof createLinkMonitorHarness>>,
) =>
  h
    .requestsTo(h.selection)
    .filter((request) => request.answered)
    .at(-1)!.at;

describe("link monitor: the selected pair's loss in every mode", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test("the matrix covers every nomination × peer × transport × role (an ICE-lite peer only against a controlling agent)", () => {
    // Assert: 3 × (full 2 × 2 + lite 2 × 1) = 18 通り。
    expect(LINK_MONITOR_CONFIGS).toHaveLength(18);
  });

  test.each(cases)(
    "sustained loss ($name): disconnected within 10 s of the cut, failed 30 s after the last consent response, no data afterwards",
    async ({ config }) => {
      const h = await createLinkMonitorHarness(config);
      await vi.advanceTimersByTimeAsync(10_000);

      try {
        // Act: 選択中の check が応答された直後に経路を切り、failed まで進める。
        const cutAt = await h.cutRightAfterAnswer(0);
        const lastResponseAt = lastAnsweredAt(h);
        await h.advanceUntil(() => h.connection.state === "failed", 40_000);

        // Assert: 最後の応答から 5 s 以上たち、経路断から 10 s 以内に disconnected になる。
        expect(h.states.map(({ state }) => state)).toEqual([
          "disconnected",
          "failed",
        ]);
        const [disconnected, failed] = h.states;
        expect(disconnected.at - lastResponseAt).toBeGreaterThanOrEqual(5000);
        expect(disconnected.at - cutAt).toBeLessThanOrEqual(10_000);
        // Assert: 最後の有効な consent 応答からちょうど 30 s で failed になる (RFC 7675)。
        expect(failed.at - lastResponseAt).toBe(30_000);
        // Assert: 失効後はアプリケーションデータを送らず、consent check も送らない。
        expect(h.connection.canSendApplicationData()).toBe(false);
        const sent = h.requestsTo(h.selection).length;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(h.requestsTo(h.selection)).toHaveLength(sent);
      } finally {
        await h.connection.close();
      }
    },
  );

  /**
   * The slowest detection: the cut comes right after an answer and the next
   * check waits the longest consent interval (1.2 × 5 s after the answered
   * check was sent, 6 s − RTT after the cut). From there the checks come
   * every 900 ms, so the fifth one is sent 3.6 s later (9.6 s − RTT after the
   * cut). No check counts when it is sent or before its answer could have
   * come back: the first at its RTT-based deadline D
   * (`consentResponseTimeoutMs`), the ones sent after a count at 2 × RTT (at
   * least 100 ms, at most D). The fifth counts 9.6 s + RTT after the cut at
   * the latest, within 10 s up to an RTT of 400 ms (ticket D4). Slower paths:
   * "slow path" below.
   */
  test.each(
    cases.flatMap((c) =>
      [0.001, 0.999].flatMap((random) =>
        [0, 150, 400].map((responseDelayMs) => ({
          name: `${c.name}, random ${random}, response ${responseDelayMs} ms`,
          config: c.config,
          random,
          responseDelayMs,
        })),
      ),
    ),
  )(
    "worst-case timing ($name): disconnected within 10 s of a cut right after an answer",
    async ({ config, random, responseDelayMs }) => {
      vi.spyOn(Math, "random").mockReturnValue(random);
      // Arrange: 指定の応答遅延 (RTT) で接続し、RTT の推定を落ち着かせる。
      const h = await createLinkMonitorHarness(config, { responseDelayMs });
      await vi.advanceTimersByTimeAsync(10_000);

      try {
        // Act: 応答の直後に経路を切り、disconnected まで進める。
        const cutAt = await h.cutRightAfterAnswer(0);
        await h.advanceUntil(
          () => h.connection.state === "disconnected",
          15_000,
        );

        // Assert: 最後の応答から 5 s 以上たち、乱数の上限でも RTT 400 ms までは経路断から 10 s 以内に disconnected になる。
        if (responseDelayMs > 0) {
          expect(h.selection.rtt).toBe(responseDelayMs / 1000);
        }
        expect(h.states[0]?.state).toBe("disconnected");
        expect(h.states[0].at - lastAnsweredAt(h)).toBeGreaterThanOrEqual(5000);
        expect(h.states[0].at - cutAt).toBeLessThanOrEqual(10_000);
      } finally {
        await h.connection.close();
      }
    },
  );

  /**
   * Above an RTT of 400 ms the 10 s target does not hold (ticket D4): the
   * fifth check is sent 9.6 s − RTT after the cut and counts no sooner than
   * its answer could come back (2 × RTT), 9.6 s + RTT after the cut at the
   * latest (inside failover's scope the first count, at 6.2 s + RTT, and
   * four more 900 ms apart bound it: 9.8 s + RTT). The path still becomes
   * `disconnected` long before consent expires.
   */
  test.each(
    cases.flatMap((c) =>
      [0.001, 0.999].flatMap((random) =>
        [700, 1200, 1700, 2000, 3000].map((responseDelayMs) => ({
          name: `${c.name}, random ${random}, response ${responseDelayMs} ms`,
          config: c.config,
          random,
          responseDelayMs,
        })),
      ),
    ),
  )(
    "slow path ($name): disconnected within 9.8 s + RTT of a cut right after an answer, before failed",
    async ({ config, random, responseDelayMs }) => {
      vi.spyOn(Math, "random").mockReturnValue(random);
      // Arrange: ハーネスが接続できる RTT (1.5 s まで) で接続し、それより大きい RTT は接続後に上げて推定を追いつかせる。
      const h = await createLinkMonitorHarness(config, {
        responseDelayMs: Math.min(responseDelayMs, 1500),
      });
      await vi.advanceTimersByTimeAsync(10_000);
      h.protocols[0].responseDelayMs = responseDelayMs;
      await vi.advanceTimersByTimeAsync(30_000);

      try {
        // Act: 応答の直後に経路を切り、disconnected まで進める。
        const cutAt = await h.cutRightAfterAnswer(0);
        await h.advanceUntil(
          () => h.connection.state === "disconnected",
          20_000,
        );

        // Assert: RTT の推定が追いつき、failed より先に disconnected になる。最後の応答から 5 s 以上で、経路断から 9.8 s + RTT (時計の刻み 300 ms を含む) 以内。
        expect(h.selection.rtt).toBe(responseDelayMs / 1000);
        expect(h.states[0]?.state).toBe("disconnected");
        expect(h.states[0].at - lastAnsweredAt(h)).toBeGreaterThanOrEqual(5000);
        expect(h.states[0].at - cutAt).toBeLessThanOrEqual(
          9800 + responseDelayMs + 300,
        );
      } finally {
        await h.connection.close();
      }
    },
  );

  test.each(cases)(
    "transient loss ($name): disconnected, then back to connected on the next valid response; the consent expiry starts again",
    async ({ config }) => {
      const h = await createLinkMonitorHarness(config);
      await vi.advanceTimersByTimeAsync(10_000);

      try {
        // Act: 経路を切って disconnected まで進め、経路を戻す。
        h.cut(0);
        await h.advanceUntil(
          () => h.connection.state === "disconnected",
          15_000,
        );
        h.restore(0);
        const restoredAt = Date.now();
        await h.advanceUntil(
          () => h.connection.state !== "disconnected",
          5_000,
        );

        // Assert: weak の間隔 (900 ms) の check の応答で、元の connected に戻る。
        expect(h.states.map(({ state }) => state)).toEqual([
          "disconnected",
          "connected",
        ]);
        expect(h.states[1].at - restoredAt).toBeLessThanOrEqual(1000);

        // Act: 40 s 進める。
        await vi.advanceTimersByTimeAsync(40_000);

        // Assert: 30 s の期限は回復で張り直され、その後も状態は変わらず、送信できる。
        expect(h.states).toHaveLength(2);
        expect(h.connection.canSendApplicationData()).toBe(true);
      } finally {
        await h.connection.close();
      }
    },
  );

  test.each(cases)(
    "a short loss below the threshold ($name) keeps the agent connected",
    async ({ config }) => {
      const h = await createLinkMonitorHarness(config);
      await vi.advanceTimersByTimeAsync(10_000);

      try {
        // Act: 応答直後に経路を 3 s だけ切って戻し、40 s 進める。
        await h.cutRightAfterAnswer(0);
        await vi.advanceTimersByTimeAsync(3000);
        h.restore(0);
        await vi.advanceTimersByTimeAsync(40_000);

        // Assert: 書き込み不可の判定 (5 回かつ 5 s) に届かず、connected のまま。
        expect(h.states).toEqual([]);
        expect(h.connection.state).toBe("connected");
      } finally {
        await h.connection.close();
      }
    },
  );

  test.each(cases)(
    "steady cadence of a silent but healthy pair ($name): the consent interval outside failover's scope, shortened by silence only inside it",
    async ({ config }) => {
      const h = await createLinkMonitorHarness(config);
      await vi.advanceTimersByTimeAsync(10_000);
      const inFailoverScope =
        config.nomination !== "regular" &&
        config.peer === "full" &&
        config.transport === "udp";

      try {
        // Act: 60 s 何も受信しない健全な pair の consent check の間隔を測る。
        const from = Date.now();
        await vi.advanceTimersByTimeAsync(60_000);
        const checks = h
          .requestsTo(h.selection)
          .filter(({ at }) => at >= from)
          .map(({ at }) => at);
        const gaps = checks.slice(1).map((at, i) => at - checks[i]);

        // Assert: 範囲外は従来どおり 4〜6 s (RFC 7675 の 5 s の 0.8〜1.2 倍)、範囲内は無音で 2.5 s 付近に短縮される。
        expect(gaps.length).toBeGreaterThan(5);
        if (inFailoverScope) {
          for (const gap of gaps) expect(gap).toBeLessThanOrEqual(3000);
        } else {
          for (const gap of gaps) {
            expect(gap).toBeGreaterThanOrEqual(4000);
            expect(gap).toBeLessThanOrEqual(6000);
          }
        }
        expect(h.states).toEqual([]);
      } finally {
        await h.connection.close();
      }
    },
  );

  test.each(cases)(
    "a silent but healthy pair ($name): no media or data for 60 s, consent answered, stays connected",
    async ({ config }) => {
      const h = await createLinkMonitorHarness(config);

      try {
        // Act: データもメディアも受信しないまま 60 s 進める (受信専用・ミュートの健全な接続)。
        await vi.advanceTimersByTimeAsync(60_000);

        // Assert: consent check は応答され続け、状態は connected のまま。
        const checks = h.requestsTo(h.selection);
        expect(checks.length).toBeGreaterThan(10);
        expect(checks.filter((request) => request.done)).toSatisfy(
          (done: typeof checks) => done.every((request) => request.answered),
        );
        expect(h.states).toEqual([]);
        expect(h.connection.canSendApplicationData()).toBe(true);
      } finally {
        await h.connection.close();
      }
    },
  );
});

describe("link monitor: out of failover's scope", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const OUT_OF_SCOPE: LinkMonitorConfig[] = [
    {
      nomination: "regular",
      peer: "full",
      transport: "udp",
      role: "controlling",
    },
    {
      nomination: "semi-aggressive",
      peer: "lite",
      transport: "udp",
      role: "controlling",
    },
    {
      nomination: "semi-aggressive",
      peer: "full",
      transport: "tcp",
      role: "controlling",
    },
  ];

  /** Arrange: an out-of-scope agent that became disconnected (the path stays cut). */
  const createDisconnected = async (config: LinkMonitorConfig) => {
    const h = await createLinkMonitorHarness(config);
    await vi.advanceTimersByTimeAsync(10_000);
    h.cut(0);
    await h.advanceUntil(() => h.connection.state === "disconnected", 15_000);
    expect(h.connection.state).toBe("disconnected");
    return h;
  };

  test.each(
    OUT_OF_SCOPE.flatMap((config) =>
      (["restart", "resetNominatedPair", "close"] as const).map(
        (operation) => ({ name: label(config), config, operation }),
      ),
    ),
  )(
    "$operation while disconnected ($name): no consent check, timer or late state change is left",
    async ({ config, operation }) => {
      const h = await createDisconnected(config);

      try {
        // Act: disconnected の間に restart / resetNominatedPair / close し、経路を戻して 60 s 進める。
        if (operation === "restart") await h.connection.restart();
        else if (operation === "resetNominatedPair") {
          h.connection.resetNominatedPair();
        } else await h.connection.close();
        await vi.advanceTimersByTimeAsync(0);
        const states = h.states.length;
        const sent = h.requests().length;
        h.restore(0);
        await vi.advanceTimersByTimeAsync(60_000);

        // Assert: 古い consent check は取り消され、その後は送られず、古い応答や失効で状態は書き換わらない。
        expect(h.pending()).toBe(0);
        expect(h.requests()).toHaveLength(sent);
        expect(h.states).toHaveLength(states);
        if (operation === "close") expect(vi.getTimerCount()).toBe(0);
      } finally {
        await h.connection.close();
      }
    },
  );

  test("an ICE-lite peer (controlling): the weak consent checks come every 900 ms and keep USE-CANDIDATE", async () => {
    const h = await createLinkMonitorHarness(OUT_OF_SCOPE[1]);
    await vi.advanceTimersByTimeAsync(10_000);

    try {
      // Act: 応答直後に経路を切り、disconnected まで進める。
      const cutAt = await h.cutRightAfterAnswer(0);
      await h.advanceUntil(() => h.connection.state === "disconnected", 15_000);

      // Assert: 切断後の consent check は 1 s 以下の間隔で送られ、すべて USE-CANDIDATE 付き。
      const after = h.requestsTo(h.selection).filter(({ at }) => at > cutAt);
      expect(after.length).toBeGreaterThanOrEqual(5);
      for (const request of after) expect(request.useCandidate).toBe(true);
      const gaps = after.slice(1).map((request, i) => request.at - after[i].at);
      for (const gap of gaps) expect(gap).toBeLessThanOrEqual(1000);
    } finally {
      await h.connection.close();
    }
  });

  test("a high-RTT path (1.2 s) with two checks lost in a row is not disconnected", async () => {
    const h = await createLinkMonitorHarness(OUT_OF_SCOPE[0], {
      responseDelayMs: 1200,
    });
    await vi.advanceTimersByTimeAsync(10_000);

    try {
      // Act: consent check を 2 回続けて落とし、経路を戻して 40 s 進める。
      const before = h.requestsTo(h.selection).length;
      h.cut(0);
      await h.advanceUntil(
        () => h.requestsTo(h.selection).length >= before + 2,
        15_000,
      );
      h.restore(0);
      await vi.advanceTimersByTimeAsync(40_000);

      // Assert: 書き込み不可の判定に届かず、connected のまま。
      expect(h.states).toEqual([]);
    } finally {
      await h.connection.close();
    }
  });

  test.each(cases)(
    "a lost check whose RTT-based deadline passes after a later check was answered ($name, RTT 6 s) is not counted as unanswered",
    async ({ config }) => {
      const h = await createLinkMonitorHarness(config);
      const liveness = () =>
        (
          h.connection as unknown as {
            failover: {
              livenessOf(
                pair: CandidatePair,
              ): { unanswered: number } | undefined;
            };
          }
        ).failover.livenessOf(h.selection);
      // Arrange: 接続後に RTT を段階的に 6 s まで上げる (応答期限 D = 12.2 s)。
      for (const step of [300, 500, 900, 1600, 2800, 4800, 6000]) {
        h.protocols[0].responseDelayMs = step;
        await vi.advanceTimersByTimeAsync(20_000);
      }

      try {
        // Act: 次の consent check を 1 回だけ落とし、100 ms ごとに未応答数を見ながら 40 s 進める。
        let index = 0;
        h.protocols[0].dropRequest = () => index++ === 0;
        let maxUnanswered = 0;
        for (let t = 0; t < 40_000; t += 100) {
          await vi.advanceTimersByTimeAsync(100);
          maxUnanswered = Math.max(maxUnanswered, liveness()?.unanswered ?? 0);
        }

        // Assert: 落とした check の後に送った check が期限より先に応答されるので、落とした check の期限切れは未応答に数えられない。
        expect(h.requestsTo(h.selection).at(-index)!.answered).toBe(false);
        expect(maxUnanswered).toBe(0);
        expect(h.states).toEqual([]);
      } finally {
        await h.connection.close();
      }
    },
  );

  test.each(
    cases.flatMap((c) =>
      [9000, 12_100].map((delayMs) => ({
        name: `${c.name}, response delay ${delayMs} ms`,
        config: c.config,
        delayMs,
      })),
    ),
  )(
    "the RTT rises above its estimate (6 s measured → $name) and the first check is lost: a later check is not counted before its own RTT-based deadline, no disconnected",
    async ({ config, delayMs }) => {
      const h = await createLinkMonitorHarness(config);
      // Arrange: RTT を段階的に 6 s まで上げ、推定 RTT を 6 s (応答期限 D = 12.2 s) にする。
      for (const step of [300, 500, 900, 1600, 2800, 4800, 6000]) {
        h.protocols[0].responseDelayMs = step;
        await vi.advanceTimersByTimeAsync(20_000);
      }
      expect(h.selection.rtt).toBe(6);
      expect(h.states).toEqual([]);

      try {
        // Act: consent 応答の直後に、実際の応答遅延を推定より大きく (D 以内に) 上げ、次の consent check (通常間隔で約 5 s 後) だけを落として 60 s 進める。
        const answered = () =>
          h.requestsTo(h.selection).filter((request) => request.answered)
            .length;
        const before = answered();
        while (answered() === before) await vi.advanceTimersByTimeAsync(10);
        h.protocols[0].responseDelayMs = delayMs;
        let index = 0;
        h.protocols[0].dropRequest = () => index++ === 0;
        await vi.advanceTimersByTimeAsync(60_000);

        // Assert: 先頭の check は失われ、後続の check は遅延して応答されている。
        const after = h.requestsTo(h.selection).slice(-index);
        expect(after[0].answered).toBe(false);
        expect(after.slice(1).some((request) => request.answered)).toBe(true);
        // Assert: 後続の check は自身の応答期限より前に未応答と数えられず、disconnected にならない。
        expect(h.states).toEqual([]);
        expect(h.connection.state).toBe("connected");
      } finally {
        await h.connection.close();
      }
    },
  );

  test.each(
    cases.flatMap((c) =>
      [0, 300, 1200].map((responseDelayMs) => ({
        name: `${c.name}, response ${responseDelayMs} ms`,
        config: c.config,
        responseDelayMs,
      })),
    ),
  )(
    "four lost checks, the fifth answered in time ($name): the fifth is not counted when it is sent or before its answer could come back, no disconnected",
    async ({ config, responseDelayMs }) => {
      vi.spyOn(Math, "random").mockReturnValue(0.999);
      const liveness = (
        h: Awaited<ReturnType<typeof createLinkMonitorHarness>>,
      ) =>
        (
          h.connection as unknown as {
            failover: {
              livenessOf(
                pair: CandidatePair,
              ): { unanswered: number } | undefined;
            };
          }
        ).failover.livenessOf(h.selection);
      // Arrange: 指定の応答遅延で接続し、RTT の推定を落ち着かせる。
      const h = await createLinkMonitorHarness(config, { responseDelayMs });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.states).toEqual([]);

      try {
        // Act: consent 応答の直後から、次の 4 回の check だけを落とし (5 回目以降は同じ遅延で応答される)、100 ms ごとに未応答数を見ながら 40 s 進める。
        const answered = () =>
          h.requestsTo(h.selection).filter((request) => request.answered)
            .length;
        const before = answered();
        while (answered() === before) await vi.advanceTimersByTimeAsync(10);
        const lastAnswerAt = Date.now();
        let index = 0;
        h.protocols[0].dropRequest = () => index++ < 4;
        let maxUnanswered = 0;
        for (let t = 0; t < 40_000; t += 100) {
          await vi.advanceTimersByTimeAsync(100);
          maxUnanswered = Math.max(maxUnanswered, liveness(h)?.unanswered ?? 0);
        }

        // Assert: 4 回の check は失われ、5 回目は最後の応答から 5 s 以上たってから送られて応答されている (判定の時間条件は満たしている)。
        const after = h.requestsTo(h.selection).slice(-index);
        expect(after.slice(0, 4).map((r) => r.answered)).toEqual([
          false,
          false,
          false,
          false,
        ]);
        expect(after[4].answered).toBe(true);
        expect(after[4].at - lastAnswerAt).toBeGreaterThanOrEqual(
          5000 - responseDelayMs,
        );
        // Assert: 未応答は数えられるが 5 回には届かず、disconnected → connected のばたつきが起きない。
        expect(maxUnanswered).toBeGreaterThan(0);
        expect(maxUnanswered).toBeLessThan(5);
        expect(h.states).toEqual([]);
        expect(h.connection.state).toBe("connected");
      } finally {
        await h.connection.close();
      }
    },
  );

  test.each(
    cases.flatMap((c) =>
      [1500, 3000, 6000].flatMap((rttMs) =>
        [
          [0, 7],
          [0, 2, 7],
          [0, 3, 5, 9],
          [0, 3, 4, 9],
          [0, 2, 4, 6, 9],
        ].map((drops) => ({
          name: `${c.name}, RTT ${rttMs} ms, lost checks ${drops.join(" / ")}`,
          config: c.config,
          rttMs,
          drops,
        })),
      ),
    ),
  )(
    "a few lost checks on a high-RTT path ($name), answered checks in between: a lost check's deadline after a later answer does not count, no disconnected",
    async ({ config, rttMs, drops }) => {
      const h = await createLinkMonitorHarness(config);
      // Arrange: 接続後に RTT を段階的に上げる (各段は直前の RTT による応答期限 2 × RTT + 200 ms より余裕をもって短いので、健全な経路として扱われる)。
      for (const step of [300, 500, 900, 1600, 2800, 4800, rttMs]) {
        h.protocols[0].responseDelayMs = Math.min(step, rttMs);
        await vi.advanceTimersByTimeAsync(20_000);
      }
      expect(h.selection.rtt! * 1000).toBeGreaterThanOrEqual(rttMs);
      expect(h.states).toEqual([]);

      try {
        // Act: 以降の consent check のうち指定した番目だけを落とし (その間の check は応答される)、90 s 進める。
        let index = 0;
        h.protocols[0].dropRequest = () => drops.includes(index++);
        await vi.advanceTimersByTimeAsync(90_000);

        // Assert: 落とした check は実際に失われ、後続の check は応答されている。
        const after = h.requestsTo(h.selection).slice(-index);
        expect(after.length).toBeGreaterThan(Math.max(...drops) + 3);
        for (const i of drops) expect(after[i].answered).toBe(false);
        expect(
          after.filter((request, i) => request.answered && i > drops[0]),
        ).not.toHaveLength(0);
        // Assert: 後続の応答より前に送った check の期限切れでは未応答が積み上がらず、disconnected にならない。
        expect(h.states).toEqual([]);
        expect(h.connection.state).toBe("connected");
      } finally {
        await h.connection.close();
      }
    },
  );

  test.each(
    cases.flatMap((c) =>
      [1200, 1500].map((responseDelayMs) => ({
        name: `${c.name}, response ${responseDelayMs} ms`,
        config: c.config,
        responseDelayMs,
      })),
    ),
  )(
    "a healthy high-RTT path ($name) stays connected; outside failover's scope it sends at most one check per 900 ms while one waits",
    async ({ config, responseDelayMs }) => {
      const h = await createLinkMonitorHarness(config, { responseDelayMs });
      await vi.advanceTimersByTimeAsync(10_000);

      try {
        // Act: 応答の遅い健全な経路で 60 s 進める。
        const from = Date.now();
        await vi.advanceTimersByTimeAsync(60_000);

        // Assert: 応答期限内にすべて応答されるので、状態は connected のまま。
        expect(h.states).toEqual([]);
        expect(h.connection.canSendApplicationData()).toBe(true);
        // Assert: check 間隔は 900 ms 以上で、通常間隔 (4〜6 s) あたりの追加は応答待ちの間の 900 ms ごとだけ。
        const checks = h
          .requestsTo(h.selection)
          .filter(({ at }) => at >= from)
          .map(({ at }) => at);
        const gaps = checks.slice(1).map((at, i) => at - checks[i]);
        for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(900);
        const perInterval = Math.ceil(responseDelayMs / 900) + 1;
        expect(checks.length).toBeLessThanOrEqual(
          Math.ceil(60_000 / 4000) * perInterval + 1,
        );
      } finally {
        await h.connection.close();
      }
    },
  );
});

describe("link monitor: a local ICE-lite agent", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test("sends no consent check and never becomes disconnected (out of scope, as before)", async () => {
    const h = await createFailoverHarness({
      iceControlling: false,
      iceLite: true,
      locals: [
        { type: "stun", candidateType: "host", priority: 2_000_000_000 },
      ],
    });

    try {
      // Act: 経路を切って 60 s 進める。
      const sent = h.requests().length;
      h.cut(0);
      await vi.advanceTimersByTimeAsync(60_000);

      // Assert: consent check は送らず、状態は connected のまま (相手の check で判断する)。
      expect(h.requests()).toHaveLength(sent);
      expect(h.states).toEqual([]);
      expect(h.connection.state).toBe("connected");
    } finally {
      await h.connection.close();
    }
  });
});

/**
 * Stale responses while disconnected (ticket 6bbd76d2, §4.4): with a real
 * StunProtocol and real transactions, responses that were in flight when the
 * agent became disconnected arrive after the session, pair or generation they
 * belong to ended, or from another source address. None of them may bring the
 * agent back to `connected` or renew the consent; a genuine response of the
 * current session still does (the control case).
 */
describe("link monitor: stale responses while disconnected", () => {
  const UDP_CONFIGS = LINK_MONITOR_CONFIGS.filter(
    ({ transport }) => transport === "udp",
  );
  const harnesses: ReturnType<typeof createConsentNetworkHarness>[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(async () => {
    await Promise.all(harnesses.splice(0).map((h) => h.dispose()));
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /**
   * Arrange: an agent in `config` that was healthy for 10 s, then the peer's
   * responses take 15 s (`from`: and come from another address). It returns
   * once the agent is `disconnected`, with those responses still in flight.
   */
  const createDisconnected = async (
    config: LinkMonitorConfig,
    from?: [string, number],
  ) => {
    const h = createConsentNetworkHarness(() => ({ delay: 10 }), {
      remoteIsLite: config.peer === "lite",
      iceControlling: config.role === "controlling",
      iceOptions: {
        nomination:
          config.nomination === "regular" ? "regular" : "semi-aggressive",
        renomination: config.nomination === "renomination",
      },
    });
    harnesses.push(h);
    const events: string[] = [];
    h.connection.stateChanged.subscribe((state) => events.push(state));
    // As the selection does: the selected pair's liveness is kept from now on.
    (h.connection as any).failover.selected(h.nominated);
    await vi.advanceTimersByTimeAsync(10_000);
    h.setScript(() => ({ delay: 15_000, from }));
    for (let i = 0; i < 150 && h.connection.state !== "disconnected"; i++) {
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(h.connection.state).toBe("disconnected");
    expect(events).toEqual(["disconnected"]);
    // 新しく送る check には応答しない (すでに飛んでいる古い応答だけが届く)。
    h.setScript(() => ({ delay: 0, drop: true }));
    return { h, events };
  };

  test.each(UDP_CONFIGS.map((config) => ({ name: label(config), config })))(
    "control ($name): the same delayed response of the current session restores connected",
    async ({ config }) => {
      const { h, events } = await createDisconnected(config);

      // Act: 15 s の応答が現在の session・pair・generation のまま届く。
      await vi.advanceTimersByTimeAsync(16_000);

      // Assert: 有効な応答なので connected に戻る (以降の古い応答のテストが空振りでないことの確認)。
      expect(h.deliveries.some((d) => d.accepted)).toBe(true);
      expect(events).toEqual(["disconnected", "connected"]);
    },
  );

  const STALE = [
    "another source address",
    "before an ICE restart",
    "before resetNominatedPair",
    "another selected pair",
    "another remote generation",
    "another consent session",
  ] as const;

  test.each(
    UDP_CONFIGS.flatMap((config) =>
      STALE.map((kind) => ({
        name: `${kind} / ${label(config)}`,
        config,
        kind,
      })),
    ),
  )(
    "$name: the response does not restore connected or renew the consent",
    async ({ config, kind }) => {
      const { h, events } = await createDisconnected(
        config,
        kind === STALE[0] ? ["198.51.100.9", 5000] : undefined,
      );
      const received = h.nominated.responsesReceived;
      const warmup = h.deliveries.length;
      let next: CandidatePair | undefined;

      // Act: 飛んでいる応答が届く前に、その応答の前提 (session / pair / generation) を変える。
      if (kind === "before an ICE restart") await h.connection.restart();
      else if (kind === "before resetNominatedPair") {
        h.connection.resetNominatedPair();
      } else if (kind === "another selected pair") {
        next = new CandidatePair(
          h.protocol,
          createConsentCandidate("192.0.2.3", 5001, "remote"),
          config.role === "controlling",
        );
        next.nominated = true;
        h.connection.nominated = next;
      } else if (kind === "another remote generation") {
        (h.connection as any).remoteGeneration++;
      } else if (kind === "another consent session") {
        (h.connection as any).consent.start();
      }
      events.length = 0;
      await vi.advanceTimersByTimeAsync(16_000);

      // Assert: 古い応答は実際に届いたが受理されず、connected には戻らず、consent も更新されない。
      const late = h.deliveries.slice(warmup);
      expect(late.length).toBeGreaterThan(0);
      expect(late.some((d) => d.accepted)).toBe(false);
      expect(h.nominated.responsesReceived).toBe(received);
      if (next) {
        // 選択を別の pair に移す操作そのものは、(consent が失効していない) 新しい pair では
        // 正当な回復なので状態は見ない。旧 pair の応答がどちらの pair にも数えられないことを確かめる。
        expect(next.responsesReceived).toBe(0);
      } else {
        expect(events).not.toContain("connected");
        expect(h.connection.state).not.toBe("connected");
      }
    },
  );
});
