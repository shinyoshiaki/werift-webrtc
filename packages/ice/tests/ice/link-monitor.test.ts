import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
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
