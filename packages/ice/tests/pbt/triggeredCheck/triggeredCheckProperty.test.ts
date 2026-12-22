import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  type ConnectivityCheckRtoOptions,
  connectivityCheckLifetimeMs,
  connectivityCheckTransactionOptions,
} from "../../../src/connectivityCheck";
import { classes } from "../../../src/stun/const";
import { createVirtualCheckPair } from "../../utils";

/**
 * Triggered check property (RFC 8445 §7.3.1.4), in virtual time with the
 * real STUN transactions: two agents that start their checks at different
 * times, behind address-dependent NAT filters.
 *
 * T1: once the later agent checks, both agents select the pair within a few
 *     RTTs (plus the retransmission waits of the checks `lost` after the path
 *     opened), whenever that is.
 * T2: the agents never end on different outcomes (one connected, one failed).
 * T3: a recorded `pair.rtt` never exceeds the RTT of the path.
 * T4: no STUN transaction outlives the checks.
 *
 * The start offset is drawn from 0 to the lifetime of a check plus its last
 * wait, a third of the time between the last send and the failure, where no
 * retransmission is left. RTT, NAT filters, role, nomination, RTO settings
 * and the live / provisional checklist are drawn too.
 *
 * CI runs `WERIFT_ICE_TRIGGERED_CHECK_SEEDS` (default 200) seeds from
 * `WERIFT_ICE_TRIGGERED_CHECK_SEED` (default 1). A failing title prints the
 * replay environment.
 */
const DEFAULT_NOMINATION_DELAY_MS = 300;

type Case = {
  config?: ConnectivityCheckRtoOptions;
  offsetMs: number;
  oneWayMs: number;
  bothFiltered: boolean;
  earlyControlling: boolean;
  regular: boolean;
  provisional: boolean;
  lost: number;
};

const scheduleOf = (config?: ConnectivityCheckRtoOptions) =>
  connectivityCheckTransactionOptions({ transport: "udp", load: 1, config });

/** The waits of one transaction, in order. */
const waitsOf = (config?: ConnectivityCheckRtoOptions) => {
  const { retransmissions, responseTimeout, maxResponseTimeout } =
    scheduleOf(config);
  const waits = [responseTimeout];
  while (waits.length <= retransmissions) {
    waits.push(Math.min(waits.at(-1)! * 2, maxResponseTimeout));
  }
  return waits;
};

function draw(seed: number): Case {
  const random = seededRandom(seed);
  const config = random.chance(0.5)
    ? undefined
    : {
        initialMs: random.int(200, 1500),
        maxMs: random.int(500, 4000),
        retransmissions: random.int(2, 6),
      };
  const lifetime = connectivityCheckLifetimeMs(scheduleOf(config));
  const last = waitsOf(config).at(-1)!;
  return {
    config,
    offsetMs: random.chance(1 / 3)
      ? random.int(lifetime - last, lifetime)
      : random.int(0, lifetime + last),
    oneWayMs: random.int(1, 90),
    bothFiltered: random.chance(0.5),
    earlyControlling: random.chance(0.5),
    regular: random.chance(0.3),
    provisional: random.chance(0.3),
    lost: random.chance(0.3) ? random.pick([1, 2]) : 0,
  };
}

async function check(c: Case, why: string) {
  // Arrange: 先に始める側の check は、相手が始めるまで NAT に落とされる。
  let toLose = 0;
  const h = await createVirtualCheckPair({
    oneWayMs: c.oneWayMs,
    filtered: { early: c.bothFiltered, late: true },
    earlyControlling: c.earlyControlling,
    provisional: c.provisional,
    drop: ({ from, message }) =>
      from === "early" &&
      message.messageClass === classes.REQUEST &&
      toLose-- > 0,
    options: {
      nomination: c.regular ? "regular" : "semi-aggressive",
      connectivityCheckRto: c.config,
    },
  });
  try {
    h.connect("early");
    await h.advance(c.offsetMs);

    // Act: 相手が check を始め、経路が開く。直後の要求をいくつか失わせる。
    toLose = c.lost;
    const startedAt = Date.now();
    h.connect("late");
    await h.advance(40_000, h.bothSelected);
    const elapsed = Date.now() - startedAt;

    // Assert T1: 失わせた送信の再送待ちを除き、数 RTT (と指名の待ち) で両側が選択する。
    const lossWait = waitsOf(c.config)
      .slice(0, c.lost)
      .reduce((sum, wait) => sum + wait, 0);
    const nomination = c.regular
      ? DEFAULT_NOMINATION_DELAY_MS + 2 * c.oneWayMs
      : 0;
    expect(h.bothSelected(), why).toBe(true);
    expect(elapsed, why).toBeLessThanOrEqual(
      8 * c.oneWayMs + 50 + lossWait + nomination,
    );

    // Assert T2: 片側だけ失敗して終わらず、connect() は両側とも成立する
    // (provisional の側は connect() を持たないので、相手だけを見る)。
    await vi.waitFor(() => {
      if (!c.provisional) expect(h.outcomes.early, why).toBe("connected");
      expect(h.outcomes.late, why).toBe("connected");
    });

    // Assert T3: 記録した RTT は経路の RTT を超えない。
    for (const name of ["early", "late"] as const) {
      const { rtt } = h.pairOf(name);
      if (rtt !== undefined) {
        expect(rtt * 1000, why).toBeLessThanOrEqual(2 * c.oneWayMs + 5);
      }
    }

    // Assert T4: 閉じた後に check のトランザクションは残らない。
    await h.close();
    expect(h.transactions(), why).toBe(0);
  } finally {
    await h.close();
  }
}

describe(
  "triggered check property: start offset × NAT × role × RTT × RTO × nomination × checklist",
  propertyOptions(),
  () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const { cases, replay, title, seedSelected } = propertySeeds(
      "WERIFT_ICE_TRIGGERED_CHECK",
      { seeds: 200 },
    );

    test.each(cases)(
      title(
        "both agents connect soon after the path opens, and never end on different outcomes",
      ),
      async ({ seed }) => {
        const c = draw(seed);
        await check(c, `${replay(seed)} ${JSON.stringify(c)}`);
      },
    );

    test.each([5700, 6000, 6500, 7000])(
      "fixed: both agents connect soon after the path opens, and never end on different outcomes (the controlling agent started %s ms earlier)",
      async (offsetMs) => {
        await check(
          {
            offsetMs,
            oneWayMs: 5,
            bothFiltered: false,
            earlyControlling: true,
            regular: false,
            provisional: false,
            lost: 0,
          },
          "fixed",
        );
      },
    );

    test.skipIf(seedSelected)("the default seeds cover every dimension", () => {
      // Assert: 最後の送信から失敗判定までの間と、各条件の両方の値を引いている。
      const drawn = cases.map(({ seed }) => draw(seed));
      const afterLastSend = drawn.filter(({ config, offsetMs }) => {
        const lifetime = connectivityCheckLifetimeMs(scheduleOf(config));
        return (
          offsetMs > lifetime - waitsOf(config).at(-1)! && offsetMs < lifetime
        );
      });
      expect(afterLastSend.length).toBeGreaterThan(20);
      for (const key of [
        "bothFiltered",
        "earlyControlling",
        "regular",
        "provisional",
      ] as const) {
        expect(new Set(drawn.map((c) => c[key])).size, key).toBe(2);
      }
      expect(new Set(drawn.map((c) => c.lost)).size).toBe(3);
    });
  },
);
