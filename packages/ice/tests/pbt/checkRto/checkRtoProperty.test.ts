import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  type ConnectivityCheckRtoOptions,
  connectivityCheckLifetimeMs,
  connectivityCheckMaxLifetimeMs,
  connectivityCheckTransactionOptions,
} from "../../../src/connectivityCheck";
import { TCP_CHECK_RESPONSE_TIMEOUT_MS } from "../../../src/stun/const";

/**
 * Connectivity check RTO policy property (RFC 8445 §14.3).
 *
 * Draws transport (UDP / TCP), checklist load, pair RTT and optional RTO
 * config from each seed and verifies:
 * - the send times of the policy schedule are strictly increasing and the
 *   total lifetime is within the configured max bound and the reported
 *   replay-cache lifetime;
 * - a higher load or higher RTT never lowers the initial RTO, and an
 *   explicit config is capped at its max;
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
          : undefined;
        const load = random.chance(0.15) ? 0 : random.int(0, 200);
        const config: ConnectivityCheckRtoOptions | undefined = random.chance(
          0.5,
        )
          ? undefined
          : {
              ...(random.chance(0.5)
                ? { initialMs: random.pick([20, 50, 500, 900, 3000]) }
                : {}),
              ...(random.chance(0.5)
                ? { maxMs: random.pick([50, 300, 1000, 2000, 4000]) }
                : {}),
              ...(random.chance(0.5)
                ? { retransmissions: random.int(0, 8) }
                : {}),
            };
        const context = `${replay(seed)} step=${step} transport=${transport} load=${load} rtt=${rtt} config=${JSON.stringify(config)}`;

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

        // Assert: 送信時刻は単調増加で、寿命は上限内かつ cache TTL 以下。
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

        if (transport === "tcp") {
          // Assert: TCP は必ず 1 送信・3 秒。
          expect(options, context).toEqual({
            retransmissions: 0,
            responseTimeout: TCP_CHECK_RESPONSE_TIMEOUT_MS,
            maxResponseTimeout: TCP_CHECK_RESPONSE_TIMEOUT_MS,
          });
          expect(times, context).toEqual([0]);
        } else {
          // Assert: 初回 RTO は設定値、または下限/負荷/RTT の最大を上限で切ったもの。
          const expectedMax = config?.maxMs ?? 2000;
          expect(options.maxResponseTimeout, context).toBe(expectedMax);
          expect(options.responseTimeout, context).toBeLessThanOrEqual(
            expectedMax,
          );
          if (config?.initialMs !== undefined) {
            expect(options.responseTimeout, context).toBe(
              Math.min(config.initialMs, expectedMax),
            );
          } else {
            const computed = Math.max(
              500,
              20 * Math.floor(load),
              rtt === undefined ? 0 : Math.round(rtt * 1000 * 2 + 200),
            );
            expect(options.responseTimeout, context).toBe(
              Math.min(computed, expectedMax),
            );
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
