import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import {
  raceTurnTcpFallback,
  type TurnRaceResult,
} from "../../../src/internal/turnTcpFallback";

/**
 * The race of a TURN server's UDP allocation and its delayed TCP fallback
 * (`raceTurnTcpFallback`), for any delay, any outcome and time of both
 * attempts (also one that ignores its cancellation, as a DNS lookup does)
 * and any time of the abort, with and without UDP going on after TCP:
 * - F1: the race settles exactly once. At most two allocations are taken, and
 *   two only when TCP was first and UDP goes on (`continueUdp`).
 * - F2: TCP is attempted at most once, not before its delay unless UDP
 *   failed, and never without a delay.
 * - F3: a success that is not taken is always released, and an attempt not
 *   taken is aborted unless it failed; an allocation taken is neither.
 *   Nothing is taken after the abort.
 * - F4: when no two events share a time, the result, its time, the end of
 *   the UDP attempt after TCP and the TCP start are those of the model.
 * - F5: no timer is left and no rejection is unhandled.
 *
 * CI runs `WERIFT_ICE_TURN_TCP_FALLBACK_SEEDS` (default 500) seeds from
 * `WERIFT_ICE_TURN_TCP_FALLBACK_SEED` (default 1). Fake timers: no retry.
 */
const { cases, title, seedSelected } = propertySeeds(
  "WERIFT_ICE_TURN_TCP_FALLBACK",
  { seeds: 500 },
);

type Transport = "udp" | "tcp";
type Plan = {
  outcome: "success" | "failure" | "never";
  /** Time (ms) from the start of the attempt to its outcome. */
  after: number;
  /** Ends at once when aborted; otherwise it runs to its outcome. */
  heedsAbort: boolean;
};

const HORIZON = 5_000;
const drawPlan = (rng: SeededRandom): Plan => ({
  outcome: rng.pick(["success", "success", "failure", "failure", "never"]),
  // 短い範囲からも引き、同時刻の決着も作る
  after: rng.chance(0.3) ? rng.int(1, 4) : rng.int(1, 1_000),
  heedsAbort: rng.chance(0.7),
});

function drawScene(rng: SeededRandom) {
  const plans = { udp: drawPlan(rng), tcp: drawPlan(rng) };
  const delayMs = rng.pick([
    () => undefined,
    () => 0,
    () => rng.int(1, 4),
    () => rng.int(1, 1_000),
  ])();
  const abortAt = rng.chance(0.4) ? rng.int(1, 1_500) : undefined;
  const continueUdp = rng.chance(0.7);
  return { plans, delayMs, abortAt, continueUdp };
}

/** What the race should do, and whether two of its events share a time. */
function model({
  plans,
  delayMs,
  abortAt,
  continueUdp,
}: ReturnType<typeof drawScene>) {
  const never = Number.POSITIVE_INFINITY;
  const endOf = (transport: Transport, startedAt: number) =>
    plans[transport].outcome === "never"
      ? never
      : startedAt + plans[transport].after;
  const udpEnd = endOf("udp", 0);
  const tcpStart =
    delayMs === undefined
      ? never
      : plans.udp.outcome === "failure"
        ? Math.min(delayMs, udpEnd)
        : delayMs;
  const tcpEnd = endOf("tcp", tcpStart);
  const outcomes: [string, number][] = [
    ["udp", plans.udp.outcome === "success" ? udpEnd : never],
    ["tcp", plans.tcp.outcome === "success" ? tcpEnd : never],
    [
      "failed",
      plans.udp.outcome !== "failure"
        ? never
        : delayMs === undefined
          ? udpEnd
          : plans.tcp.outcome === "failure"
            ? Math.max(udpEnd, tcpEnd)
            : never,
    ],
    ["cancelled", abortAt ?? never],
  ];
  const [result, at] = outcomes.reduce((first, other) =>
    other[1] < first[1] ? other : first,
  );
  const times = [udpEnd, delayMs ?? never, tcpEnd, abortAt ?? never].filter(
    (time) => time !== never,
  );
  // TCP の後も続く UDP: 成功、失敗、中止のうち最初のもので終わる
  const goesOn = result === "tcp" && continueUdp && udpEnd > at;
  const udpAt = Math.min(udpEnd, abortAt ?? never);
  return {
    result: at === never ? "pending" : result,
    at,
    later: goesOn
      ? {
          result:
            udpAt === never
              ? "pending"
              : plans.udp.outcome === "success" && udpEnd === udpAt
                ? "udp"
                : undefined,
          at: udpAt,
        }
      : undefined,
    tcpStart: tcpStart < at ? tcpStart : undefined,
    tied: new Set(times).size !== times.length,
  };
}

const exercised = new Map<string, number>();
const count = (key: string) =>
  exercised.set(key, (exercised.get(key) ?? 0) + 1);

describe("TURN TCP fallback race property", propertyOptions(), () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each(cases)(
    title(
      "採用は最大 2 つ (2 つは TCP が先のときだけ) で、採用しない側は必ず中止または close される",
    ),
    async ({ seed }) => {
      // Arrange: 遅延、両試行の成否と時刻、中止時刻を seed から引く
      const scene = drawScene(seededRandom(seed));
      const startedAt = Date.now();
      const elapsed = () => Date.now() - startedAt;
      const ending = new AbortController();
      const starts: {
        transport: Transport;
        at: number;
        signal: AbortSignal;
      }[] = [];
      const succeeded: Transport[] = [];
      const released: Transport[] = [];
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      const attempt = (transport: Transport, signal: AbortSignal) => {
        starts.push({ transport, at: elapsed(), signal });
        const plan = scene.plans[transport];
        return new Promise<Transport>((resolve, reject) => {
          const timer =
            plan.outcome === "never"
              ? undefined
              : setTimeout(() => {
                  if (plan.outcome === "failure") {
                    reject(new Error(transport));
                    return;
                  }
                  succeeded.push(transport);
                  resolve(transport);
                }, plan.after);
          if (!plan.heedsAbort) return;
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          });
        });
      };

      try {
        // Act: 競争を始め、引いた時刻に中止し、全ての出来事が終わるまで進める
        const settled: { result: TurnRaceResult<Transport>; at: number }[] = [];
        const later: { result: Transport | undefined; at: number }[] = [];
        void raceTurnTcpFallback({
          attempt,
          release: (transport) => released.push(transport),
          tcpDelayMs: scene.delayMs,
          continueUdp: scene.continueUdp,
          signal: ending.signal,
        }).then((result) => {
          settled.push({ result, at: elapsed() });
          if (result.type !== "allocated") return;
          void result.udp?.then((udp) =>
            later.push({ result: udp, at: elapsed() }),
          );
        });
        if (scene.abortAt !== undefined) {
          setTimeout(() => ending.abort(), scene.abortAt);
        }
        await vi.advanceTimersByTimeAsync(HORIZON);
        const expected = model(scene);
        // 決着しない場面 (応答も中止もない) は、最後に中止して必ず確定させる
        const pending =
          expected.result === "pending" || expected.later?.result === "pending";
        if (pending) {
          expect(expected.result === "pending" ? settled : later).toEqual([]);
          ending.abort();
          await vi.advanceTimersByTimeAsync(0);
        }

        // Assert F1: 結果は 1 回で確定する
        expect(settled).toHaveLength(1);
        const [{ result, at }] = settled;
        const first =
          result.type === "allocated" ? result.allocation : undefined;
        const goesOn = result.type === "allocated" && result.udp !== undefined;
        expect(later).toHaveLength(goesOn ? 1 : 0);
        const taken = [first, later[0]?.result].filter(
          (transport) => transport !== undefined,
        );
        // Assert F1: 2 つ採用するのは、TCP が先で UDP を続けるときだけ
        if (goesOn) {
          expect(scene.continueUdp).toBe(true);
          expect(first).toBe("tcp");
          expect(["udp", undefined]).toContain(later[0].result);
        }

        // Assert F2: TCP は最大 1 回で、遅延の前に始まるのは UDP の失敗後だけ
        const tcpStarts = starts.filter(({ transport }) => transport === "tcp");
        expect(starts.length - tcpStarts.length).toBe(1);
        expect(tcpStarts.length).toBeLessThanOrEqual(1);
        if (scene.delayMs === undefined) expect(tcpStarts).toEqual([]);
        for (const tcp of tcpStarts) {
          const udp = scene.plans.udp;
          const earliest =
            udp.outcome === "failure"
              ? Math.min(scene.delayMs!, udp.after)
              : scene.delayMs!;
          expect(tcp.at).toBeGreaterThanOrEqual(earliest);
        }

        // Assert F3: 中止の後に採用しない
        if (scene.abortAt !== undefined) {
          if (first) expect(at).toBeLessThanOrEqual(scene.abortAt);
          if (later[0]?.result) {
            expect(later[0].at).toBeLessThanOrEqual(scene.abortAt);
          }
        }
        // Assert F3: 採用しなかった成功は必ず release し、採用した側は中止も release もしない
        expect([...released].sort()).toEqual(
          succeeded.filter((transport) => !taken.includes(transport)).sort(),
        );
        for (const { transport, signal } of starts) {
          if (taken.includes(transport)) {
            expect(signal.aborted).toBe(false);
          } else if (result.type !== "failed") {
            const failedBefore =
              scene.plans[transport].outcome === "failure" && !signal.aborted;
            expect(signal.aborted || failedBefore).toBe(true);
          }
        }

        // Assert F4: 同時刻の出来事がなければ、結果と時刻はモデルどおり
        if (!expected.tied && expected.result !== "pending") {
          expect(first ?? result.type).toBe(expected.result);
          expect(at).toBe(expected.at);
          expect(goesOn).toBe(expected.later !== undefined);
          if (expected.later && expected.later.result !== "pending") {
            expect(later).toEqual([expected.later]);
          }
          expect(tcpStarts.map((tcp) => tcp.at)).toEqual(
            expected.tcpStart === undefined ? [] : [expected.tcpStart],
          );
          if (result.type === "failed") {
            // 完了順によらず、エラーは試行ごとに返る
            expect((result.udp as Error).message).toBe("udp");
            expect((result.tcp?.error as Error | undefined)?.message).toBe(
              scene.delayMs === undefined ? undefined : "tcp",
            );
          }
        }

        // Assert F5: timer も unhandled rejection も残らない
        expect(vi.getTimerCount()).toBe(0);
        expect(unhandled).toEqual([]);

        count(first ?? result.type);
        if (goesOn) count(later[0].result ? "tcp then udp" : "tcp, udp ended");
        if (expected.tied) count("tied");
        if (released.length > 0) count("released");
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
  );

  test.skipIf(seedSelected)("seeds drew every outcome", () => {
    // Assert: 各結果、同時刻の出来事、採用されない成功の release を調べた
    for (const key of [
      "udp",
      "tcp",
      "failed",
      "cancelled",
      "tied",
      "released",
      "tcp then udp",
      "tcp, udp ended",
    ]) {
      expect(exercised.get(key) ?? 0, key).toBeGreaterThan(0);
    }
  });
});
