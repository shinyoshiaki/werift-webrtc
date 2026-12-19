import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { CandidatePairState, type IceOptions } from "../../../src/iceBase";
import {
  createLoopbackCheckPair,
  delayOutgoingStun,
  dropOutgoingStunFor,
  filterUntilSent,
} from "../../utils";

/**
 * UDP hole punching and lossy / delayed path property.
 *
 * Every seed scales the default RTO schedule by 0.1 (500/1000/2000/2000/2000
 * ms becomes 50/100/200/200/200 ms, total lifetime 750 ms) and draws one
 * real-socket loopback scenario:
 * - S1 delayed answer with an address-dependent NAT filter on the offerer:
 *   the answerer starts checking first and the offerer starts later within
 *   its check lifetime, so the connection still succeeds;
 * - S3 high RTT (scaled 1.0 / 1.5 / 2.5 s): both directions are delayed by
 *   half the RTT and the original check succeeds within its lifetime;
 * - S4 initial loss burst (scaled 0.8 / 2 / 4 s): outbound STUN is dropped
 *   for the burst, and a later retransmission after the policy's first send
 *   succeeds.
 *
 * CI runs `WERIFT_ICE_HOLE_PUNCHING_SEEDS` (default 6) seeds from
 * `WERIFT_ICE_HOLE_PUNCHING_SEED` (default 1). A failing title prints the
 * replay environment.
 */
const SCALE = 0.1;
const SCALED_RTO: IceOptions["connectivityCheckRto"] = {
  initialMs: 500 * SCALE,
  maxMs: 2000 * SCALE,
  retransmissions: 4,
};

describe("UDP hole punching property", propertyOptions(), () => {
  const { cases, replay, title } = propertySeeds("WERIFT_ICE_HOLE_PUNCHING", {
    seeds: 6,
  });

  test.each(cases)(
    title(
      "a delayed answer, high RTT or loss burst within the check lifetime still connects over NAT",
    ),
    async ({ seed }) => {
      const random = seededRandom(seed);
      const mode = random.pick(["delay", "rtt", "loss"] as const);

      // Arrange: 両側を loopback で集め、credential と候補を交換する。
      const { a, b, close } = await createLoopbackCheckPair({
        connectivityCheckRto: SCALED_RTO,
      });
      try {
        if (mode === "delay") {
          // Arrange S1: offerer (a) の NAT フィルタを閉じ、answerer (b) だけ先に開始する。
          const offsetSeconds = random.pick([0.5, 1.6, 3, 5]);
          filterUntilSent(a);
          const B = b.connect();
          B.catch(() => {});
          await new Promise((resolve) =>
            setTimeout(resolve, offsetSeconds * 1000 * SCALE),
          );

          // Act: 遅延した answer 相当で a も check を始める。
          await Promise.all([a.connect(), B]);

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
        } else {
          // Arrange S4: 0.8 / 2 / 4 s を 0.1 倍した初期損失バーストを両方向に入れる。
          const burstSeconds = random.pick([0.8, 2, 4]);
          const burstMs = burstSeconds * 1000 * SCALE;
          dropOutgoingStunFor(a, burstMs);
          dropOutgoingStunFor(b, burstMs);

          // Act: バースト中も再送を続ける。
          await Promise.all([a.connect(), b.connect()]);

          // Assert: バースト後に送られた再送で接続する。
          expect(a.state, replay(seed)).toBe("connected");
          expect(b.state, replay(seed)).toBe("connected");
          const retransmissions = [
            ...a.candidatePairs,
            ...b.candidatePairs,
          ].reduce((sum, pair) => sum + pair.retransmissionsSent, 0);
          expect(retransmissions, replay(seed)).toBeGreaterThan(0);
        }
      } finally {
        await close();
      }
    },
  );
});
