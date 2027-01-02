import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { CandidatePair } from "../../src";
import {
  consentRunning,
  createNominationHarness,
  createVirtualCheckPair,
  recordConnect,
} from "../utils";

vi.mock(
  "node:timers/promises",
  () =>
    // hoist-imports-allow: mock factory lazy-loads the timer replacement
    import("./virtualTimersPromises"),
);

/**
 * connect() ends as soon as the checklist is settled, not at the end of the
 * running check slot (Ta, 20 ms), and the checks before the selection keep
 * their spacing. In virtual time. What else ends the wait:
 * `generation-end.test.ts`.
 */
describe("connect() once a pair is selected", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const MODES = [
    { mode: "semi-aggressive", options: {} },
    { mode: "regular", options: { nomination: "regular" as const } },
    { mode: "renomination", options: { renomination: true } },
    { mode: "ICE-lite peer", options: {}, lateIsLite: true },
  ];

  test.each(
    MODES.flatMap((mode) =>
      [true, false].map((endOfCandidates) => ({ ...mode, endOfCandidates })),
    ),
  )(
    "$mode, end-of-candidates $endOfCandidates: both agents connect at the time of their selection",
    async ({ options, lateIsLite, endOfCandidates }) => {
      // Arrange: 片道 3 ms なので、選択は 20 ms のスロットの途中で成立する。
      const h = await createVirtualCheckPair({
        oneWayMs: 3,
        filtered: { early: false, late: false },
        earlyControlling: true,
        endOfCandidates,
        lateIsLite,
        options,
      });
      if (options.renomination) {
        h.early.remoteRenomination = true;
        h.late.remoteRenomination = true;
      }

      try {
        // Act: 両側で接続する。
        const startedAt = Date.now();
        const records = [recordConnect(h.early), recordConnect(h.late)];
        await h.advance(
          5_000,
          () => !records.some((record) => record.outcome === "pending"),
        );

        for (const [index, agent] of [h.early, h.late].entries()) {
          const record = records[index];
          // Assert: 選択はスロットの境界と重ならず (待機が残っている)、connect() は選択と同じ時刻に完了する。
          expect(record.outcome).toBe("connected");
          expect((record.selectedAt! - startedAt) % 20).not.toBe(0);
          expect(record.settledAt).toBe(record.selectedAt);
          // Assert: 完了処理も済んでいる (ICE-lite 側は consent を送らない)。
          expect(agent.state).toBe("connected");
          expect(consentRunning(agent)).toBe(!agent.iceLite);
        }
      } finally {
        await h.close();
      }
    },
  );

  test.each([
    { role: "controlling", nomination: "semi-aggressive" as const },
    { role: "controlling", nomination: "regular" as const },
    { role: "controlled", nomination: "semi-aggressive" as const },
  ])(
    "$role, $nomination: checks start 20 ms apart until the selection, and the loop starts none after it",
    async ({ role, nomination }) => {
      // Arrange: 優先度の高い順に 6 つの pair があり、どれもまだ応答しない。
      const h = createNominationHarness({
        nomination,
        nominationDelayMs: 0,
        nominationReply: () => (nomination === "regular" ? "success" : "hold"),
      });
      if (role === "controlled") h.switchRole(false);
      const pairs: CandidatePair[] = [];
      for (const priority of [600, 500, 400, 300, 200, 100]) {
        pairs.push(await h.addRemote(priority));
      }
      const loop = vi.spyOn(h.connection as any, "schedulingChecks");
      const startedAt = Date.now();

      try {
        // Act: 3 つ目の check を送った 5 ms 後まで進める。
        const record = recordConnect(h.connection);
        await vi.advanceTimersByTimeAsync(45);

        // Assert: check は優先度順に、ちょうど 20 ms 間隔で 1 つずつ始まった。
        expect(h.requests().map((request) => request.at - startedAt)).toEqual([
          0, 20, 40,
        ]);
        expect(record.outcome).toBe("pending");

        // Act: 最優先の pair が選択される (controlled 側は相手の指名を受けてから成功する)。
        if (role === "controlled") h.receiveNomination(pairs[0]);
        await h.release(pairs[0]);

        // Assert: 同じ時刻に connect() が完了する。
        expect(h.connection.nominated).toBe(pairs[0]);
        expect(record.outcome).toBe("connected");
        expect(record.settledAt).toBe(startedAt + 45);
        // Assert: 選択を置き換えない残りの check は取り消され、未送信の pair へまとめて送られることもない。
        expect(h.requestsTo(pairs[1])[0].done).toBe(true);
        expect(h.requestsTo(pairs[2])[0].done).toBe(true);
        for (const pair of pairs.slice(3)) {
          expect(h.requestsTo(pair)).toHaveLength(0);
        }

        // Act: 元の待機が終わる時刻を過ぎる。
        const rounds = loop.mock.calls.length;
        await vi.advanceTimersByTimeAsync(100);

        // Assert: 選択後に loop は回らない。
        expect(loop).toHaveBeenCalledTimes(rounds);
      } finally {
        await h.connection.close();
      }
    },
  );
});
