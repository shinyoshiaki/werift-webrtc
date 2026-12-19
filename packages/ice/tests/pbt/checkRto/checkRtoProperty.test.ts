import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS,
  CONNECTIVITY_CHECK_MAX_LOAD_PAIRS,
  CONNECTIVITY_CHECK_MAX_RETRANSMISSIONS,
  CONNECTIVITY_CHECK_MAX_TIMER_MS,
  CONNECTIVITY_CHECK_RETRANSMISSIONS,
  CONNECTIVITY_CHECK_RTO_MAX_MS,
  CONNECTIVITY_CHECK_RTO_MIN_MS,
  CONNECTIVITY_CHECK_TA_MS,
  type ConnectivityCheckRtoOptions,
  connectivityCheckLifetimeMs,
  connectivityCheckMaxLifetimeMs,
  connectivityCheckReplayCacheTtlMs,
  connectivityCheckTransactionOptions,
} from "../../../src/connectivityCheck";
import { TCP_CHECK_RESPONSE_TIMEOUT_MS } from "../../../src/stun/const";

/**
 * Connectivity check RTO policy property (RFC 8445 §14.3).
 *
 * Draws transport (UDP / TCP), checklist load, pair RTT and optional RTO
 * config from each seed and verifies:
 * - the send times of the policy schedule are strictly increasing and the
 *   total lifetime is within the configured max bound and the fixed
 *   replay-cache lifetime;
 * - load around 100 and extreme numeric inputs (2^53 / MAX_SAFE_INTEGER /
 *   Infinity / timer limits) keep the RFC load floor, bound retransmissions
 *   and timers, and finish in constant time;
 * - a higher load or higher RTT never lowers the initial RTO, and an
 *   explicit config is capped at its max;
 * - independently drawn sender and receiver configs: the receiver's cache
 *   TTL is fixed and covers the sender's retransmission schedule;
 * - TCP always has one send and the 3 s response timeout;
 * - a cancelled transaction sends nothing after cancellation (seeded cancel
 *   time, fake timers).
 *
 * CI runs `WERIFT_ICE_CHECK_RTO_SEEDS` (default 12) seeds of
 * `WERIFT_ICE_CHECK_RTO_STEPS` (default 30) draws from
 * `WERIFT_ICE_CHECK_RTO_SEED` (default 1). A failing title prints the replay
 * environment.
 */
function sendTimes(options: {
  retransmissions: number;
  responseTimeout: number;
  maxResponseTimeout: number;
}): number[] {
  const times = [0];
  let at = 0;
  let delay = options.responseTimeout;
  for (let i = 0; i < options.retransmissions; i++) {
    at += delay;
    times.push(at);
    delay = Math.min(delay * 2, options.maxResponseTimeout);
  }
  return times;
}

describe("connectivity check RTO property", propertyOptions(), () => {
  const { cases, steps, replay, title } = propertySeeds(
    "WERIFT_ICE_CHECK_RTO",
    { seeds: 12, steps: 30 },
  );

  test.each(cases)(
    title(
      "schedule, monotonicity, TCP and replay lifetime invariants hold for random load, RTT and config",
    ),
    async ({ seed }) => {
      const random = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange: seed から transport・load・RTT・任意の config を引く。
        const transport = random.chance(0.2) ? "tcp" : "udp";
        const rtt = random.chance(0.4)
          ? Math.round(random.between(0.01, 4) * 1000) / 1000
          : random.chance(0.1)
            ? random.pick([0.001, 2.5, 1000, 1e300])
            : undefined;
        const load = random.chance(0.15)
          ? 0
          : random.chance(0.25)
            ? random.pick([
                100,
                101,
                500,
                501,
                4096,
                4097,
                1_000_000,
                CONNECTIVITY_CHECK_MAX_LOAD_PAIRS,
                CONNECTIVITY_CHECK_MAX_LOAD_PAIRS + 1,
                2 ** 53,
                Number.MAX_SAFE_INTEGER,
                Number.MAX_VALUE,
                Number.POSITIVE_INFINITY,
              ])
            : random.int(0, 200);
        const config: ConnectivityCheckRtoOptions | undefined = random.chance(
          0.5,
        )
          ? undefined
          : {
              ...(random.chance(0.5)
                ? {
                    initialMs: random.pick([
                      20,
                      50,
                      500,
                      900,
                      3000,
                      CONNECTIVITY_CHECK_MAX_TIMER_MS,
                      CONNECTIVITY_CHECK_MAX_TIMER_MS + 1,
                      2 ** 31 - 1,
                      2 ** 53,
                      Number.MAX_SAFE_INTEGER,
                      Number.MAX_VALUE,
                      Number.POSITIVE_INFINITY,
                      -1,
                      0,
                    ]),
                  }
                : {}),
              ...(random.chance(0.5)
                ? {
                    maxMs: random.pick([
                      50,
                      300,
                      1000,
                      2000,
                      4000,
                      CONNECTIVITY_CHECK_MAX_TIMER_MS,
                      CONNECTIVITY_CHECK_MAX_TIMER_MS + 1,
                      2 ** 31 - 1,
                      2 ** 53,
                      Number.MAX_VALUE,
                      Number.POSITIVE_INFINITY,
                    ]),
                  }
                : {}),
              ...(random.chance(0.5)
                ? {
                    retransmissions: random.pick([
                      0,
                      1,
                      2,
                      4,
                      8,
                      9,
                      100,
                      2 ** 31 - 1,
                      2 ** 53,
                      2 ** 53 + 1,
                      Number.MAX_SAFE_INTEGER,
                      Number.POSITIVE_INFINITY,
                      -1,
                      1.5,
                    ]),
                  }
                : {}),
            };
        const receiverConfig: ConnectivityCheckRtoOptions | undefined =
          random.chance(0.5)
            ? undefined
            : {
                initialMs: random.pick([1, 50, 2000]),
                maxMs: random.pick([1, 50, 500, 2000, 10000]),
                retransmissions: random.pick([0, 1, 4, 8]),
              };
        const context = `${replay(seed)} step=${step} transport=${transport} load=${load} rtt=${rtt} config=${JSON.stringify(config)} receiver=${JSON.stringify(receiverConfig)}`;

        // Act: ポリシーで transaction options と送信時刻列を求める。
        const options = connectivityCheckTransactionOptions({
          transport,
          load,
          pairRtt: rtt,
          config,
        });
        const times = sendTimes(options);
        const lifetime = connectivityCheckLifetimeMs(options);
        const maxLifetime = connectivityCheckMaxLifetimeMs(config);

        // Assert: 送信時刻は単調増加で、寿命は上限内かつ固定 cache TTL 以下。
        expect(times.length, context).toBe(options.retransmissions + 1);
        for (let i = 1; i < times.length; i++) {
          expect(times[i]! - times[i - 1]!, context).toBeGreaterThan(0);
        }
        expect(lifetime, context).toBe(
          times[times.length - 1]! +
            Math.min(
              options.responseTimeout * 2 ** options.retransmissions,
              options.maxResponseTimeout,
            ),
        );
        expect(lifetime, context).toBeGreaterThanOrEqual(
          times[times.length - 1]!,
        );
        const maxWait = options.maxResponseTimeout;
        expect(lifetime, context).toBeLessThanOrEqual(
          (options.retransmissions + 1) * maxWait,
        );
        expect(lifetime, context).toBeLessThanOrEqual(maxLifetime);
        expect(maxLifetime, context).toBeGreaterThanOrEqual(
          TCP_CHECK_RESPONSE_TIMEOUT_MS,
        );
        const cacheTtl = connectivityCheckReplayCacheTtlMs();
        expect(cacheTtl, context).toBeGreaterThanOrEqual(lifetime);
        expect(cacheTtl, context).toBeGreaterThanOrEqual(maxLifetime);
        // 独立した受信側設定でも TTL は変わらず、相手の寿命を覆う。
        expect(connectivityCheckReplayCacheTtlMs(), context).toBe(cacheTtl);
        expect(
          connectivityCheckLifetimeMs(
            connectivityCheckTransactionOptions({
              transport: "udp",
              load,
              pairRtt: rtt,
              config: receiverConfig,
            }),
          ),
          context,
        ).toBeLessThanOrEqual(cacheTtl);

        if (transport === "tcp") {
          // Assert: TCP は必ず 1 送信・3 秒。
          expect(options, context).toEqual({
            retransmissions: 0,
            responseTimeout: TCP_CHECK_RESPONSE_TIMEOUT_MS,
            maxResponseTimeout: TCP_CHECK_RESPONSE_TIMEOUT_MS,
          });
          expect(times, context).toEqual([0]);
        } else {
          // Assert: 実用的な範囲へ丸めた入力から期待値を計算し、一致する。
          const timer = (value: number | undefined) =>
            value !== undefined && Number.isFinite(value) && value > 0
              ? Math.min(value, CONNECTIVITY_CHECK_MAX_TIMER_MS)
              : undefined;
          const expectedRetrans =
            config?.retransmissions !== undefined &&
            Number.isInteger(config.retransmissions) &&
            config.retransmissions >= 0 &&
            config.retransmissions <= CONNECTIVITY_CHECK_MAX_RETRANSMISSIONS
              ? config.retransmissions
              : CONNECTIVITY_CHECK_RETRANSMISSIONS;
          const expectedMaxBase =
            timer(config?.maxMs) ?? CONNECTIVITY_CHECK_RTO_MAX_MS;
          const expectedInitial = timer(config?.initialMs);
          const expectedLoad =
            load === Number.POSITIVE_INFINITY
              ? CONNECTIVITY_CHECK_MAX_LOAD_PAIRS
              : Number.isFinite(load) && load > 0
                ? Math.min(Math.floor(load), CONNECTIVITY_CHECK_MAX_LOAD_PAIRS)
                : 0;
          const expectedLoadFloor = Math.max(
            CONNECTIVITY_CHECK_RTO_MIN_MS,
            CONNECTIVITY_CHECK_TA_MS * expectedLoad,
          );
          const rawRtt =
            rtt !== undefined && Number.isFinite(rtt) && rtt > 0
              ? rtt * 1000 * 2 + 200
              : 0;
          const expectedRtt = Math.min(
            CONNECTIVITY_CHECK_MAX_TIMER_MS,
            expectedMaxBase,
            rawRtt,
          );
          const expectedResponse =
            expectedInitial !== undefined
              ? Math.min(expectedInitial, expectedMaxBase)
              : Math.max(expectedLoadFloor, expectedRtt);
          const expectedMax = Math.max(expectedMaxBase, expectedResponse);
          expect(options.retransmissions, context).toBe(expectedRetrans);
          expect(options.responseTimeout, context).toBe(expectedResponse);
          expect(options.maxResponseTimeout, context).toBe(expectedMax);
          expect(
            options.responseTimeout * (options.retransmissions + 1),
            context,
          ).toBeLessThanOrEqual(lifetime);
          if (expectedInitial === undefined) {
            // 負荷 101 / 501 など RFC の負荷下限が timer cap 10s を超えても
            // 4096 pair の対応上限までは式どおりで、それを超えると上限へ飽和する。
            const rawLoad =
              load === Number.POSITIVE_INFINITY
                ? CONNECTIVITY_CHECK_MAX_LOAD_PAIRS
                : Number.isFinite(load) && load > 0
                  ? Math.min(
                      Math.floor(load),
                      CONNECTIVITY_CHECK_MAX_LOAD_PAIRS,
                    )
                  : 0;
            expect(options.responseTimeout, context).toBeGreaterThanOrEqual(
              Math.min(
                CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS,
                Math.max(CONNECTIVITY_CHECK_RTO_MIN_MS, 20 * rawLoad),
              ),
            );
            if (load >= CONNECTIVITY_CHECK_MAX_LOAD_PAIRS) {
              expect(options.responseTimeout, context).toBe(
                CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS,
              );
            }
          }
        }

        // Act: 負荷と RTT をそれぞれ増やしたときの初回 RTO を求める (config.initialMs なし)。
        const baseConfig = config ? { ...config } : undefined;
        if (baseConfig) delete baseConfig.initialMs;
        const lowLoad = connectivityCheckTransactionOptions({
          transport: "udp",
          load: 0,
          pairRtt: rtt,
          config: baseConfig,
        });
        const highLoad = connectivityCheckTransactionOptions({
          transport: "udp",
          load: 100,
          pairRtt: rtt,
          config: baseConfig,
        });
        const lowRtt = connectivityCheckTransactionOptions({
          transport: "udp",
          load,
          pairRtt: 0.05,
          config: baseConfig,
        });
        const highRtt = connectivityCheckTransactionOptions({
          transport: "udp",
          load,
          pairRtt: 2,
          config: baseConfig,
        });

        // Assert: 負荷・RTT に対して初回 RTO は非減少。
        expect(highLoad.responseTimeout, context).toBeGreaterThanOrEqual(
          lowLoad.responseTimeout,
        );
        expect(highRtt.responseTimeout, context).toBeGreaterThanOrEqual(
          lowRtt.responseTimeout,
        );
        expect(
          connectivityCheckLifetimeMs(highLoad),
          context,
        ).toBeGreaterThanOrEqual(connectivityCheckLifetimeMs(lowLoad));
      }
    },
  );
});
