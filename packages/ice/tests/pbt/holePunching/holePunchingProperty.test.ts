import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import type { Connection } from "../../../src/ice";
import { CandidatePairState, type IceOptions } from "../../../src/iceBase";
import { classes } from "../../../src/stun/const";
import type { Protocol } from "../../../src/types/model";
import {
  createLoopbackCheckPair,
  delayOutgoingStun,
  filterUntilSent,
} from "../../utils";

/**
 * UDP hole punching, RTT, seeded random loss and unreachable-path property.
 *
 * Every seed scales the default RTO schedule by 0.1 (500/1000/2000/2000/2000
 * ms becomes 50/100/200/200/200 ms, total lifetime 750 ms). Seeds cycle
 * through every mode, so the default CI seeds cover each one:
 * - S1 delayed answer: an address-dependent NAT filter on the offerer, the
 *   answerer starts first and the offerer starts later within its check
 *   lifetime;
 * - S3 high RTT (1.0 / 1.5 / 2.5 s scaled): both directions delayed by half
 *   the RTT;
 * - S4 seeded random loss: each attempt-dropping pattern is drawn from the
 *   seed (at least one drop before the surviving attempt), applied
 *   symmetrically to both sides' outgoing Binding Requests, and the
 *   connection still succeeds through retransmissions;
 * - S5 unreachable paths: every Binding Request is dropped, both sides'
 *   pairs fail and `connect()` rejects in finite time after the lifetime and
 *   the 1 s grace.
 *
 * The fixed deterministic S1/S3/S4 burst-length tests live in
 * `tests/ice/connectivity-check-scenarios.test.ts`; this property draws the
 * random drop pattern and exercises all modes with the default seeds.
 *
 * CI runs `WERIFT_ICE_HOLE_PUNCHING_SEEDS` (default 8) seeds from
 * `WERIFT_ICE_HOLE_PUNCHING_SEED` (default 1). A failing title prints the
 * replay environment. Real sockets and real time, so the package's retry
 * applies (`packages/pbt/README.md`); the timing after the path opens is
 * checked in virtual time by `tests/pbt/triggeredCheck/`.
 */
const SCALE = 0.1;
const SCALED_RTO: IceOptions["connectivityCheckRto"] = {
  initialMs: 500 * SCALE,
  maxMs: 2000 * SCALE,
  retransmissions: 4,
};

const MODES = ["delay", "rtt", "loss", "unreachable"] as const;
type Mode = (typeof MODES)[number];

/**
 * Drop outgoing Binding Requests according to `pattern` at each
 * transaction's attempt index (0 = initial check, 1.. = retransmissions).
 * Both agents get the same pattern, so a surviving attempt lets both
 * original transactions complete.
 */
function applyLossPattern(connection: Connection, pattern: boolean[]) {
  for (const protocol of (connection as unknown as { protocols: Protocol[] })
    .protocols) {
    const attempts = new Map<string, number>();
    const original = protocol.sendStun.bind(protocol);
    protocol.sendStun = async (...args: Parameters<Protocol["sendStun"]>) => {
      const [message, addr] = args;
      if (message.messageClass === classes.REQUEST) {
        const count = attempts.get(message.transactionIdHex) ?? 0;
        attempts.set(message.transactionIdHex, count + 1);
        if (pattern[count % pattern.length]) return;
      }
      return original(message, addr);
    };
  }
}

describe("UDP hole punching property", () => {
  const { cases, replay, title, seedSelected } = propertySeeds(
    "WERIFT_ICE_HOLE_PUNCHING",
    { seeds: 8 },
  );
  const exercised = {
    modes: new Set<Mode>(),
    lossPatterns: new Set<string>(),
    unreachableFailures: 0,
  };

  test.each(cases)(
    title(
      "delayed answer, high RTT, seeded random loss and unreachable paths behave as the RTO policy allows",
    ),
    async ({ seed }) => {
      const random = seededRandom(seed);
      const mode = MODES[(seed - 1) % MODES.length]!;
      exercised.modes.add(mode);
      const extra = mode === "unreachable" ? { incomingCheckTimeout: 1 } : {};

      // Arrange: 両側を loopback で集め、credential と候補を交換する。
      const { a, b, close } = await createLoopbackCheckPair(
        { connectivityCheckRto: SCALED_RTO, ...extra },
        {},
      );
      try {
        if (mode === "delay") {
          // Arrange S1: offerer (a) の NAT フィルタを閉じ、answerer (b) だけ先に開始する。
          const offsetSeconds = random.pick([0.5, 1.6, 3, 5]);
          filterUntilSent(a);
          const bConnecting = b.connect();
          bConnecting.catch(() => {});
          await new Promise((resolve) =>
            setTimeout(resolve, offsetSeconds * 1000 * SCALE),
          );

          // Act: 遅延した answer 相当で a も check を始める。
          await Promise.all([a.connect(), bConnecting]);

          // Assert: 元の transaction / 遅れて開いた経路で接続する。
          expect(a.state, replay(seed)).toBe("connected");
          expect(b.state, replay(seed)).toBe("connected");
          expect(a.nominated, replay(seed)).toBeDefined();
        } else if (mode === "rtt") {
          // Arrange S3: 1.0 / 1.5 / 2.5 s を 0.1 倍した片道遅延を両方向に入れる。
          const rttSeconds = random.pick([1.0, 1.5, 2.5]);
          const oneWayMs = (rttSeconds * 1000 * SCALE) / 2;
          delayOutgoingStun(a, oneWayMs);
          delayOutgoingStun(b, oneWayMs);

          // Act: 両側から同時に check する。
          await Promise.all([a.connect(), b.connect()]);

          // Assert: 寿命内の RTT では両側が接続する。
          expect(a.state, replay(seed)).toBe("connected");
          expect(b.state, replay(seed)).toBe("connected");
          expect(
            b.candidatePairs.every(
              (pair) => pair.state === CandidatePairState.SUCCEEDED,
            ),
          ).toBe(true);
        } else if (mode === "loss") {
          // Arrange S4: seed ごとに 5 回の試行の drop パターンを引き、
          // 最初の試行は落とし、1〜4 回目の中に必ず 1 回は届く試行を残す。
          const dropProbability = random.pick([0.25, 0.5, 0.75]);
          const survivor = random.int(1, 4);
          const pattern = Array.from({ length: 5 }, (_, index) =>
            index === survivor
              ? false
              : index === 0
                ? true
                : random.chance(dropProbability),
          );
          exercised.lossPatterns.add(
            pattern.map((d) => (d ? "x" : "o")).join(""),
          );
          applyLossPattern(a, pattern);
          applyLossPattern(b, pattern);

          // Act: ランダムな drop の中でも再送を続ける。
          await Promise.all([a.connect(), b.connect()]);

          // Assert: 生き残った試行と再送で接続する。
          expect(a.state, replay(seed)).toBe("connected");
          expect(b.state, replay(seed)).toBe("connected");
          const retransmissions = [
            ...a.candidatePairs,
            ...b.candidatePairs,
          ].reduce((sum, pair) => sum + pair.retransmissionsSent, 0);
          expect(retransmissions, replay(seed)).toBeGreaterThan(0);
        } else {
          // Arrange S5: すべての Binding Request を落とし、到達不能にする。
          const pattern = [true, true, true, true, true];
          applyLossPattern(a, pattern);
          applyLossPattern(b, pattern);
          const startedAt = Date.now();
          const pa = a.connect();
          const pb = b.connect();
          pa.catch(() => {});
          pb.catch(() => {});

          // Act: 寿命 + grace の後に両側が失敗するまで待つ。
          const results = await Promise.allSettled([pa, pb]);
          const elapsed = Date.now() - startedAt;

          // Assert: 有限時間で両側が failed になる。
          exercised.unreachableFailures++;
          expect(
            results.map((result) => result.status),
            replay(seed),
          ).toEqual(["rejected", "rejected"]);
          expect(a.state, replay(seed)).toBe("failed");
          expect(b.state, replay(seed)).toBe("failed");
          expect(elapsed, replay(seed)).toBeGreaterThanOrEqual(600);
          expect(elapsed, replay(seed)).toBeLessThan(3000);
        }
      } finally {
        await close();
      }
    },
  );

  test.skipIf(seedSelected)(
    "default seeds exercised every mode and random loss",
    () => {
      // Assert: 既定 seed で S1/S3/S4/S5 と seed 付きランダム損失を網羅した。
      expect([...exercised.modes].sort()).toEqual([...MODES].sort());
      expect(exercised.lossPatterns.size).toBeGreaterThanOrEqual(1);
      expect(exercised.unreachableFailures).toBeGreaterThan(0);
    },
  );
});
