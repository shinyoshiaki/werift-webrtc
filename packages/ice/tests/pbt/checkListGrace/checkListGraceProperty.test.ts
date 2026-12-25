import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { propertySeeds, seededRandom } from "../../../../pbt/src";
import { arrangeLateCheckingPeer, waitUntil } from "../../utils";

/**
 * The failure grace of an exhausted check list (`incomingCheckTimeout`,
 * counted from `connect()`, in the role of the RFC 8863 PAC timer) for any
 * grace and any time a seed draws for the peer to start checking: the
 * controlled agent `a` checks a peer `b` that drops every check (a peer
 * behind a NAT before it applied the answer), so every pair of `a` fails
 * quickly with the test-injected short RTO while both sides already ended
 * their candidates.
 * - K1: when `b` starts checking (from the address `a` already checked, so
 *   a triggered check of a failed pair, no new pair) before the grace ends,
 *   `connect()` of `a` resolves and `a` is connected.
 * - K2: when `b` starts after the grace or never, `connect()` rejects with
 *   "ICE negotiation failed", not before the grace ended, and `a` is failed.
 * Draws keep 0.5 s from the deadline either way (real sockets and time).
 * The former example tests stay as `fixed:` cases.
 *
 * CI runs `WERIFT_ICE_CHECK_LIST_GRACE_SEEDS` (default 6) seeds from
 * `WERIFT_ICE_CHECK_LIST_GRACE_SEED` (default 1); each takes about the grace
 * (2–3.5 s). Real sockets and time: no retry in this package, and the deep
 * search runs it with `--retry=0`.
 */
const { cases, title, seedSelected } = propertySeeds(
  "WERIFT_ICE_CHECK_LIST_GRACE",
  { seeds: 6 },
);

const exercised = { recovered: 0, failed: 0 };

describe("check list failure grace property", () => {
  test.each(cases)(
    title(
      "猶予の内に相手が check を始めれば接続し、猶予の後か始めなければ猶予の後に失敗する",
    ),
    async ({ seed }) => {
      // Arrange: seed が選ぶ猶予と、相手が check を始める時刻 (connect() からの ms、undefined は始めない)
      const rng = seededRandom(seed);
      const grace = rng.between(2, 3.5);
      const start = rng.pick([
        () => rng.between(1.8, grace - 0.5) * 1000,
        () => rng.between(grace + 0.5, grace + 1) * 1000,
        () => undefined,
      ])();
      const recovers = start !== undefined && start < grace * 1000;
      const peer = await arrangeLateCheckingPeer(grace);
      try {
        // Act: a の全 pair が失敗するまで待ち、相手が check を始める時刻まで待つ
        await waitUntil(peer.allPairsFailed);
        const failedPair = peer.a.candidatePairs[0]!;
        if (start !== undefined) {
          const wait = peer.startedAt + start - Date.now();
          if (wait > 0) await delay(wait);
          if (recovers) {
            // Assert: 猶予の内は connect() を失敗にしていない
            expect(peer.settled()).toBe(false);
          }
          peer.drop.release();
          void peer.b.connect().catch(() => {});
        }

        if (recovers) {
          // Assert K1: 失敗した pair への triggered check で a が接続する
          exercised.recovered++;
          await expect(peer.connecting).resolves.toBeUndefined();
          expect(peer.a.state).toBe("connected");
          expect(peer.a.nominated).toBe(failedPair);
        } else {
          // Assert K2: 猶予が過ぎてから reject し、failed になる
          exercised.failed++;
          await expect(peer.connecting).rejects.toThrow(
            "ICE negotiation failed",
          );
          expect(Date.now() - peer.startedAt).toBeGreaterThanOrEqual(
            grace * 1000 - 100,
          );
          expect(peer.a.state).toBe("failed");
        }
      } finally {
        await peer.close();
      }
    },
    30_000,
  );

  test("fixed: a late check from the peer recovers a check list whose every pair failed", async () => {
    // Arrange: b が a の check を捨てる間に a が connect する
    const peer = await arrangeLateCheckingPeer(10);
    try {
      // Act: a の全 pair が check timeout で失敗し、両側の candidate も尽きるまで待つ
      await waitUntil(peer.allPairsFailed);
      await delay(300);

      // Assert: 猶予の間は connect() を失敗にしない
      expect(peer.settled()).toBe(false);
      expect(peer.a.state).not.toBe("failed");

      // Act: b が answer を適用したとして check を始める (既知の pair と同じアドレスから届く)
      peer.drop.release();
      await peer.b.connect();

      // Assert: 失敗した pair への triggered check で a も接続する
      await expect(peer.connecting).resolves.toBeUndefined();
      expect(peer.a.state).toBe("connected");
    } finally {
      await peer.close();
    }
  }, 30_000);

  test("fixed: connect() rejects once the grace ends when the peer never checks", async () => {
    // Arrange: b が a の check を捨て続ける。猶予は 3 秒
    const peer = await arrangeLateCheckingPeer(3);
    try {
      // Act: 全 pair が失敗するまで待つ
      await waitUntil(peer.allPairsFailed);

      // Assert: 全 pair の失敗だけでは connect() はまだ失敗しない
      expect(peer.settled()).toBe(false);

      // Act / Assert: 猶予 (connect() から 3 秒) が過ぎたところで reject し、failed になる
      await expect(peer.connecting).rejects.toThrow("ICE negotiation failed");
      expect(Date.now() - peer.startedAt).toBeGreaterThanOrEqual(2_900);
      expect(peer.a.state).toBe("failed");
    } finally {
      await peer.close();
    }
  }, 30_000);

  test.skipIf(seedSelected)("seeds drew a recovery and a failure", () => {
    // Assert: 猶予の内の回復と、猶予の後の失敗の両方を調べた
    expect(exercised.recovered).toBeGreaterThan(0);
    expect(exercised.failed).toBeGreaterThan(0);
  });
});
