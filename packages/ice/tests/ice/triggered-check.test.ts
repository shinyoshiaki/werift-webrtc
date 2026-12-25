import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { CandidatePairState } from "../../src/iceBase";
import {
  createIncomingCheck,
  createVirtualCheckPair,
  provisionalGeneration,
} from "../utils";

/** RFC 8445 §7.3.1.4: the peer's check on an In-Progress pair (`PairCheck`), in virtual time. */
describe("triggered check of an In-Progress pair", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 既定では 200 ms ごとに送り、7.5 s で失敗する。最後の送信は 7.4 s。
  const STARTS = [
    100, 250, 600, 1000, 1600, 2000, 3000, 3600, 5700, 6000, 6500, 7000, 7450,
    7600,
  ];
  const OWD = 10;

  test.each(
    STARTS.flatMap((startMs) =>
      [true, false].flatMap((earlyControlling) =>
        [false, true].map((provisional) => ({
          startMs,
          earlyControlling,
          provisional,
        })),
      ),
    ),
  )(
    "a late peer check connects both agents at once, whenever it arrives in the check's lifetime (start $startMs ms, early controlling $earlyControlling, provisional $provisional)",
    async ({ startMs, earlyControlling, provisional }) => {
      // Arrange: 後から始める側の NAT は、自分が送るまで相手の check を落とす。
      const h = await createVirtualCheckPair({
        oneWayMs: OWD,
        filtered: { early: false, late: true },
        earlyControlling,
        provisional,
      });
      try {
        h.connect("early");
        await h.advance(startMs);
        expect(h.selected("early")).toBeUndefined();

        // Act: 遅延した answer のように、相手が check を始める。
        const startedAt = Date.now();
        h.connect("late");
        await h.advance(10_000, h.bothSelected);

        // Assert: 次の送信を待たず、数 RTT で両側とも選択する。
        expect(h.bothSelected()).toBe(true);
        expect(Date.now() - startedAt).toBeLessThanOrEqual(6 * OWD + 20);
        // Assert: 待ち時間を pair の RTT として記録しない。
        for (const name of ["early", "late"] as const) {
          const rtt = h.pairOf(name).rtt;
          if (rtt !== undefined) expect(rtt).toBeLessThanOrEqual(0.025);
        }
        if (!provisional) expect(h.pairOf("early").rtt).toBeDefined();
        // Assert: 決着した check のトランザクションは残らない。
        expect(h.transactions()).toBe(0);
      } finally {
        await h.close();
      }
    },
  );

  test("an RTT above the interval: both agents connect one RTT after the later start", async () => {
    // Arrange: RTT 3 s。双方の check が In-Progress の間に行き違う。
    const h = await createVirtualCheckPair({
      oneWayMs: 1500,
      filtered: { early: false, late: false },
      earlyControlling: true,
    });
    try {
      // Act: 両側が 200 ms 違いで check を始める。
      h.connect("early");
      await h.advance(200);
      const startedAt = Date.now();
      h.connect("late");
      await h.advance(20_000, h.bothSelected);

      // Assert: 後の要求を送り続けていても、最初の要求への応答で成立する。
      expect(h.bothSelected()).toBe(true);
      expect(Date.now() - startedAt).toBeLessThanOrEqual(3010);
      // Assert: RTT は応答された要求の送信から測る。
      expect(h.pairOf("early").rtt).toBeCloseTo(3, 1);
    } finally {
      await h.close();
    }
  });

  test.each([false, true])(
    "a peer that keeps checking but never answers: the triggered checks are bounded and the pair fails within twice the timeout (provisional %s)",
    async (provisional) => {
      // Arrange: 相手には何も届かず、相手の認証済みの check だけが届き続ける。
      const h = await createVirtualCheckPair({
        oneWayMs: OWD,
        filtered: { early: false, late: false },
        earlyControlling: true,
        provisional,
        drop: ({ from }) => from === "early",
      });
      try {
        const states: CandidatePairState[] = [];
        h.connect("early");
        const pair = h.pairOf("early");
        const startedAt = Date.now();

        // Act: 10 ms ごとに相手の check を届ける。
        const flood = setInterval(() => {
          if (pair.state === CandidatePairState.IN_PROGRESS) {
            pair.triggerCheck?.();
          }
          states.push(pair.state);
        }, 10);
        await h.advance(20_000, () => pair.state === CandidatePairState.FAILED);
        clearInterval(flood);

        // Assert: 期限 (7.5 s) の 2 倍以内に失敗する。
        expect(pair.state).toBe(CandidatePairState.FAILED);
        expect(Date.now() - startedAt).toBeLessThanOrEqual(15_000);
        // Assert: 最初の 20 / 40 / 80 / 160 ms を除けば、固定間隔より多くは送らない。
        expect(pair.requestsSent).toBeGreaterThan(38);
        expect(pair.requestsSent).toBeLessThanOrEqual(15_000 / 200 + 5);
        // Assert: 失敗後にトランザクションもトリガーも残らない。
        expect(pair.triggerCheck).toBeUndefined();
        expect(h.transactions()).toBe(0);
      } finally {
        await h.close();
      }
    },
  );

  test.each(["close", "restart", "replacement pranswer"])(
    "%s stops the requests in flight and a deferred trigger",
    async (how) => {
      // Arrange: 応答待ちの要求 2 つと、間隔待ちのトリガーがある状態にする。
      const provisional = how === "replacement pranswer";
      const h = await createVirtualCheckPair({
        oneWayMs: OWD,
        filtered: { early: false, late: false },
        earlyControlling: true,
        provisional,
        drop: () => true,
      });
      try {
        h.connect("early");
        await h.advance(100);
        const pair = h.pairOf("early");
        pair.triggerCheck!();
        await h.advance(10);
        pair.triggerCheck!();
        expect(h.transactions()).toBe(2);
        const sentBefore = h.sent.length;

        // Act: 世代を終わらせる。
        if (how === "close") await h.early.close();
        else if (how === "restart") await h.early.restart();
        else {
          h.early.setProvisionalRemoteParams({
            usernameFragment: "other",
            password: "other-password-000000000000",
          });
          expect(provisionalGeneration(h.early)!.pairs).toEqual([]);
        }
        await h.advance(20_000);

        // Assert: 以後は送信もトランザクションもない。
        expect(h.sent.length).toBe(sentBefore);
        expect(h.transactions()).toBe(0);
        expect(pair.triggerCheck).toBeUndefined();
      } finally {
        await h.close();
      }
    },
  );

  test("a nominating peer check on an In-Progress pair selects it as soon as the triggered check is answered", async () => {
    // Arrange: controlled 側の最初の check は失われている。
    let lost = 0;
    const h = await createVirtualCheckPair({
      oneWayMs: OWD,
      filtered: { early: false, late: false },
      earlyControlling: false,
      drop: ({ from }) => from === "early" && lost++ === 0,
    });
    try {
      h.connect("early");
      await h.advance(100);
      const pair = h.pairOf("early");

      // Act: USE-CANDIDATE を持つ check が届く。
      h.early.checkIncoming(
        createIncomingCheck(h.early, { useCandidate: true }),
        pair.remoteAddr,
        pair.protocol,
      );
      await h.advance(3 * OWD);

      // Assert: 次の送信 (200 ms) より前に選択する。
      expect(h.early.nominated).toBe(pair);
      expect(pair.requestsSent).toBe(2);
      expect(pair.retransmissionsSent).toBe(0);
    } finally {
      await h.close();
    }
  });
});
