import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { CandidatePair } from "../../src";
import {
  createFailoverHarness,
  FAILOVER_HIGH,
  FAILOVER_LOW,
  type FailoverRequest,
} from "../utils";

/**
 * Failover without negotiated renomination: once the selection leaves a pair
 * that stopped working, the controlling agent nominates with NOMINATION
 * values next to USE-CANDIDATE, so that a controlled peer which follows
 * USE-CANDIDATE only to a higher-priority pair (Pion) moves too.
 */

type Harness = Awaited<ReturnType<typeof createFailoverHarness>>;

const nominates = (request: FailoverRequest) =>
  request.useCandidate || request.nomination !== undefined;

/** Arrange: the host pair is selected and its relay backup answers. */
async function createStableHarness(
  options: Parameters<typeof createFailoverHarness>[0] = {},
) {
  const h = await createFailoverHarness(options);
  await vi.advanceTimersByTimeAsync(10_000);
  return { h, host: h.selection, relay: h.pairOf(1) };
}

/**
 * The pair a Pion (pion/ice v4.2.3 and later) controlled agent has selected after the
 * checks that reached it: a NOMINATION value larger than the last one moves
 * it to any pair (another value is ignored); USE-CANDIDATE alone only to a
 * higher-priority pair.
 */
function pionSelection(h: Harness, pairs: CandidatePair[]) {
  let selected: CandidatePair | undefined;
  let last = 0;
  const reached = pairs
    .flatMap((pair) => h.requestsTo(pair).map((request) => ({ pair, request })))
    .filter(({ request }) => request.answered)
    .sort((a, b) => a.request.at - b.request.at);
  for (const { pair, request } of reached) {
    if (request.nomination !== undefined) {
      if (request.nomination <= last) continue;
      last = request.nomination;
      selected = pair;
    } else if (
      request.useCandidate &&
      (!selected ||
        pair.localCandidate.priority > selected.localCandidate.priority)
    ) {
      selected = pair;
    }
  }
  return selected;
}

describe("failover nominates with NOMINATION next to USE-CANDIDATE (renomination not negotiated)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // consent と退避先の check の間隔を揺らさない (5 s と 2.5 s)。
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test.each([
    { cause: "stops receiving", oneWay: false },
    { cause: "becomes unwritable while data still arrives", oneWay: true },
  ])(
    "a controlled peer that follows USE-CANDIDATE only to a higher-priority pair (Pion) moves to the backup and back with the agent (the selection $cause)",
    async ({ oneWay }) => {
      const { h, host, relay } = await createStableHarness();
      const stopReceiving = oneWay ? h.keepReceiving(host) : () => {};

      try {
        // Assert: 切り替え前は、従来どおり NOMINATION を送らない。
        expect(
          h.requests().every(({ nomination }) => nomination === undefined),
        ).toBe(true);
        expect(pionSelection(h, [host, relay])).toBe(host);

        // Act: host の経路を切り、relay へ退避させる。
        h.cut(0);
        await h.advanceUntil(() => h.connection.nominated === relay, 20_000);
        stopReceiving();

        // Assert: 指名は USE-CANDIDATE と、USE-CANDIDATE (1 相当) より大きい NOMINATION の両方を持つ。
        expect(h.connection.nominated).toBe(relay);
        const nomination = h.requestsTo(relay).find(nominates);
        expect(nomination?.useCandidate).toBe(true);
        expect(nomination?.nomination).toBeGreaterThan(1);
        // Assert: 優先度の低い relay へ、相手も一緒に移る。
        expect(pionSelection(h, [host, relay])).toBe(relay);

        // Act: host の経路を戻し、host へ戻るまで進めた後、consent check が続く間も待つ。
        h.restore(0);
        await h.advanceUntil(() => h.connection.nominated === host, 30_000);
        await vi.advanceTimersByTimeAsync(15_000);

        // Assert: 両端とも host に戻り、そのまま留まる。
        expect(h.connection.nominated).toBe(host);
        expect(pionSelection(h, [host, relay])).toBe(host);
        expect(h.connection.state).toBe("connected");
      } finally {
        stopReceiving();
        await h.connection.close();
      }
    },
  );

  test("consent checks of the old pair sent while the failover nomination is in flight carry a smaller NOMINATION value", async () => {
    const { h, host, relay } = await createStableHarness();
    h.protocols[1].holdNominations = true;

    try {
      // Act: host を切り、relay への指名を応答待ちのまま止めてから、host だけを戻す。
      h.cut(0);
      await h.advanceUntil(() => h.nominatingPair() === relay, 20_000);
      h.restore(0);
      const restoredAt = Date.now();
      await h.advanceUntil(
        () =>
          h
            .requestsTo(host)
            .some(({ at, answered }) => at >= restoredAt && answered),
        10_000,
      );
      const nomination = h.requestsTo(relay).find(nominates)!;
      const consent = h
        .requestsTo(host)
        .filter(({ at, answered }) => at >= restoredAt && answered);

      // Assert: 旧経路の consent は届いているが、値は指名より小さく、相手を引き戻さない。
      expect(consent.length).toBeGreaterThan(0);
      for (const request of consent) {
        expect(request.nomination).toBeLessThan(nomination.nomination!);
      }

      // Act: 指名の応答を届ける。
      h.protocols[1].releaseNominations();
      await vi.advanceTimersByTimeAsync(0);

      // Assert: 両端とも relay を選ぶ。
      expect(h.connection.nominated).toBe(relay);
      expect(pionSelection(h, [host, relay])).toBe(relay);
    } finally {
      await h.connection.close();
    }
  });

  test("a failover nomination that goes unanswered: the consent checks of the kept selection outbid it", async () => {
    const { h, host, relay } = await createStableHarness();
    // 指名は相手に届くが、その応答だけが失われる。
    h.protocols[1].dropRequest = nominates;

    try {
      // Act: host を切って relay を指名させ、直後に host を戻して、指名が期限切れになるまで進める。
      h.cut(0);
      await h.advanceUntil(() => h.nominatingPair() === relay, 20_000);
      h.restore(0);
      const nomination = h.requestsTo(relay).find(nominates)!;
      await h.advanceUntil(() => nomination.done, 60_000);
      const failedAt = Date.now();
      await vi.advanceTimersByTimeAsync(10_000);

      // Assert: 選択は host のまま。以後の consent は失敗した指名より大きい値を持ち、相手を host へ戻す。
      expect(nomination.answered).toBe(false);
      expect(h.connection.nominated).toBe(host);
      const consent = h
        .requestsTo(host)
        .filter(({ at, answered }) => at > failedAt && answered);
      expect(consent.length).toBeGreaterThan(0);
      for (const request of consent) {
        expect(request.useCandidate).toBe(true);
        expect(request.nomination).toBeGreaterThan(nomination.nomination!);
      }
    } finally {
      await h.connection.close();
    }
  });

  test("after an ICE restart that follows a failover, the nomination carries USE-CANDIDATE and a still larger NOMINATION value", async () => {
    const { h, relay } = await createStableHarness();
    h.cut(0);
    await h.advanceUntil(() => h.connection.nominated === relay, 20_000);
    const before = Math.max(
      ...h.requests().map(({ nomination }) => nomination ?? 0),
    );
    h.restore(0);

    try {
      // Act: ICE restart し、相手の新しい認証情報と候補で check をやり直す。
      await h.connection.restart();
      h.connection.remoteUsername = "remote2";
      h.connection.remotePassword = "remote-password-1111111111";
      await h.addRemote(FAILOVER_HIGH);
      const pair = h.connection.checkList.find(
        ({ protocol }) => protocol === h.protocols[0],
      )!;
      pair.handle = h.connection.checkStart(pair);
      await h.advanceUntil(() => h.connection.nominated === pair, 5000);

      // Assert: 値を知らない相手にも、以前の値を覚えている相手にも伝わる指名で選択される。
      expect(h.connection.nominated).toBe(pair);
      const nomination = h
        .requestsTo(pair)
        .find(({ nomination }) => nomination !== undefined);
      expect(nomination?.useCandidate).toBe(true);
      expect(nomination?.nomination).toBeGreaterThan(before);
    } finally {
      await h.connection.close();
    }
  });

  test("negotiated renomination: a failover nominates with NOMINATION only, as before", async () => {
    const { h, relay } = await createStableHarness({ renomination: true });

    try {
      // Act: host を切り、relay へ退避させる。
      h.cut(0);
      await h.advanceUntil(() => h.connection.nominated === relay, 20_000);

      // Assert: relay への指名は NOMINATION だけで、USE-CANDIDATE を伴わない。
      const nominations = h.requestsTo(relay).filter(nominates);
      expect(nominations.length).toBeGreaterThan(0);
      for (const request of nominations) {
        expect(request.nomination).toBeGreaterThan(0);
        expect(request.useCandidate).toBe(false);
      }
    } finally {
      await h.connection.close();
    }
  });

  test("a move to a higher-priority pair without a failover keeps nominating with USE-CANDIDATE only", async () => {
    // Arrange: 低優先度の経路を先に選択し、上位の経路も届く。
    const h = await createFailoverHarness({
      locals: [
        { type: "turn", candidateType: "relay", priority: FAILOVER_LOW },
        { type: "stun", candidateType: "host", priority: FAILOVER_HIGH },
      ],
    });

    try {
      // Act: 上位の経路へ移るまで進め、consent check が続く間も待つ。
      await h.advanceUntil(
        () => h.connection.nominated === h.pairOf(1),
        30_000,
      );
      await vi.advanceTimersByTimeAsync(10_000);

      // Assert: 上位へ移っても NOMINATION は一度も送られない。
      expect(h.connection.nominated).toBe(h.pairOf(1));
      expect(
        h.requests().every(({ nomination }) => nomination === undefined),
      ).toBe(true);
    } finally {
      await h.connection.close();
    }
  });
});
