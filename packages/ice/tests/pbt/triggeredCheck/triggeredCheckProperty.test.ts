import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  CONNECTIVITY_CHECK_INTERVAL_MS,
  CONNECTIVITY_CHECK_TIMEOUT_MS,
} from "../../../src/connectivityCheck";
import { classes } from "../../../src/stun/const";
import { createVirtualCheckPair } from "../../utils";

/**
 * Triggered check property (RFC 8445 §7.3.1.4), in virtual time with the
 * real STUN transactions: two agents that start their checks at different
 * times, behind address-dependent NAT filters.
 *
 * T1: once the later agent checks, both agents select the pair within a few
 *     RTTs (plus one interval for each of the checks `lost` after the path
 *     opened), whenever that is.
 * T2: the agents never end on different outcomes (one connected, one failed).
 * T3: a recorded `pair.rtt` never exceeds the RTT of the path.
 * T4: no STUN transaction outlives the checks.
 *
 * The start offset is drawn from 0 to the timeout of a check plus two
 * intervals, a third of the time around the failure. RTT, NAT filters, role,
 * nomination, check timing and the live / provisional checklist are drawn
 * too.
 *
 * CI runs `WERIFT_ICE_TRIGGERED_CHECK_SEEDS` (default 200) seeds from
 * `WERIFT_ICE_TRIGGERED_CHECK_SEED` (default 1). A failing title prints the
 * replay environment.
 */
const DEFAULT_NOMINATION_DELAY_MS = 300;

type Case = {
  timing?: { intervalMs: number; timeoutMs: number };
  offsetMs: number;
  oneWayMs: number;
  bothFiltered: boolean;
  earlyControlling: boolean;
  regular: boolean;
  provisional: boolean;
  lost: number;
};

const timingOf = ({ timing }: Pick<Case, "timing">) =>
  timing ?? {
    intervalMs: CONNECTIVITY_CHECK_INTERVAL_MS,
    timeoutMs: CONNECTIVITY_CHECK_TIMEOUT_MS,
  };

function draw(seed: number): Case {
  const random = seededRandom(seed);
  const timing = random.chance(0.5)
    ? undefined
    : {
        intervalMs: random.int(50, 1500),
        timeoutMs: random.int(3_100, 12_000),
      };
  const { intervalMs, timeoutMs } = timingOf({ timing });
  return {
    timing,
    offsetMs: random.chance(1 / 3)
      ? random.int(timeoutMs - intervalMs, timeoutMs + intervalMs)
      : random.int(0, timeoutMs + 2 * intervalMs),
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
      connectivityCheckTiming: c.timing,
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

    // Assert T1: 失わせた送信の次の送信までを除き、数 RTT (と指名の待ち) で両側が選択する。
    const lossWait = c.lost * timingOf(c).intervalMs;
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
  "triggered check property: start offset × NAT × role × RTT × timing × nomination × checklist",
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
      // Assert: 失敗判定の前後と、各条件の両方の値を引いている。
      const drawn = cases.map(({ seed }) => draw(seed));
      const around = (from: number, to: number) =>
        drawn.filter((c) => {
          const { intervalMs, timeoutMs } = timingOf(c);
          const at = c.offsetMs - timeoutMs;
          return at >= from * intervalMs && at < to * intervalMs;
        }).length;
      expect(around(-1, 0)).toBeGreaterThan(20);
      expect(around(0, 1)).toBeGreaterThan(20);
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
