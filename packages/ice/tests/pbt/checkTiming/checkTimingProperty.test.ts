import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { connectivityCheckTiming } from "../../../src/connectivityCheck";
import { TransactionTimeout } from "../../../src/exceptions";
import type { CandidatePair } from "../../../src/iceBase";
import { PairCheck, type PairCheckOutcome } from "../../../src/pairCheck";
import { classes, methods } from "../../../src/stun/const";
import { Message } from "../../../src/stun/message";
import { Transaction } from "../../../src/stun/transaction";
import type { Protocol } from "../../../src/types/model";

/**
 * The fixed-interval check of one pair (`PairCheck` with the real
 * `Transaction`), in virtual time, compared with a model:
 *
 * C1: a request goes out at 0 and then every
 *     `max(intervalMs, 20 ms × load)`, with the load at the time of the
 *     previous request, until the check ends.
 * C2: the check succeeds when the first answer arrives, to whichever request
 *     it is, with the RTT of that request; without one it fails exactly at
 *     `timeoutMs`.
 * C3: every request is a transaction of its own.
 * C4: aborting the check ends it at once.
 * C5: nothing is sent and no timer is left after the end.
 *
 * Interval, timeout, load (it changes once, as pairs finish), RTT (up to
 * above the timeout, so an answer can be too late), the lost requests and an
 * abort are drawn from the seed. CI runs `WERIFT_ICE_CHECK_TIMING_SEEDS`
 * (default 200) seeds from `WERIFT_ICE_CHECK_TIMING_SEED` (default 1). A
 * failing title prints the replay environment.
 */
type Case = {
  config?: { intervalMs: number; timeoutMs: number };
  load: { before: number; after: number; changesAt: number };
  rttMs: number;
  /** Whether the n-th request is lost; every later one arrives. */
  lost: boolean[];
  abortAt?: number;
};

function draw(random: SeededRandom): Case {
  const config = random.chance(0.4)
    ? undefined
    : { intervalMs: random.int(20, 2_000), timeoutMs: random.int(50, 20_000) };
  const timeoutMs = config?.timeoutMs ?? 7_500;
  const lossRate = random.pick([0, 0.3, 0.7, 1]);
  return {
    config,
    load: {
      before: random.pick([1, 5, 11, 40, 150]),
      after: random.pick([1, 5, 11, 40]),
      changesAt: random.int(0, timeoutMs),
    },
    rttMs: random.chance(0.7)
      ? random.int(1, Math.max(1, Math.floor(timeoutMs / 4)))
      : random.int(1, Math.floor(timeoutMs * 1.2)),
    lost: Array.from({ length: random.pick([0, 1, 5, 40, 1_000]) }, () =>
      random.chance(lossRate),
    ),
    abortAt: random.chance(0.25) ? random.int(1, timeoutMs - 1) : undefined,
  };
}

const loadAt = ({ load }: Case, at: number) =>
  at < load.changesAt ? load.before : load.after;

/** What the check must do, computed without timers. */
function expected(c: Case) {
  const intervalMs = c.config?.intervalMs ?? 200;
  const timeoutMs = c.config?.timeoutMs ?? 7_500;
  let end = {
    at: Math.min(timeoutMs, c.abortAt ?? timeoutMs),
    answered: undefined as number | undefined,
  };
  const sends: number[] = [];
  for (let at = 0; at < end.at; ) {
    if (!c.lost[sends.length] && at + c.rttMs < end.at) {
      end = { at: at + c.rttMs, answered: sends.length };
    }
    sends.push(at);
    at += Math.max(intervalMs, 20 * loadAt(c, at));
  }
  return { sends, end };
}

async function run(c: Case) {
  const startedAt = Date.now();
  const now = () => Date.now() - startedAt;
  const sends: { at: number; id: string }[] = [];
  const transactions = new Map<string, Transaction>();
  const protocol = {
    request: async (request: Message, addr, _key, options) => {
      const transaction = new Transaction(request, addr, protocol, options);
      transactions.set(request.transactionIdHex, transaction);
      try {
        return await transaction.run();
      } finally {
        transactions.delete(request.transactionIdHex);
      }
    },
    sendStun: async (request: Message, addr) => {
      const id = request.transactionIdHex;
      const lost = c.lost[sends.length];
      sends.push({ at: now(), id });
      if (lost) return;
      setTimeout(
        () =>
          transactions
            .get(id)
            ?.responseReceived(
              new Message(methods.BINDING, classes.RESPONSE),
              addr,
            ),
        c.rttMs,
      );
    },
  } as Protocol;
  const pair = {
    protocol,
    remoteAddr: ["192.0.2.2", 5000],
    requestsSent: 0,
  } as unknown as CandidatePair;
  const build = () => ({
    nominate: false,
    request: new Message(methods.BINDING, classes.REQUEST),
  });
  const abort = new AbortController();
  if (c.abortAt !== undefined) setTimeout(() => abort.abort(), c.abortAt);
  let ended: { at: number; outcome: PairCheckOutcome } | undefined;
  void new PairCheck({
    pair,
    integrityKey: Buffer.alloc(0),
    signal: abort.signal,
    build,
    timing: () =>
      connectivityCheckTiming({
        transport: "udp",
        load: loadAt(c, now()),
        config: c.config,
      }),
  })
    .run(build())
    .then((outcome) => {
      ended = { at: now(), outcome };
    });
  const at = { ended: () => ended };
  return { at, sends, pair, open: () => transactions.size };
}

describe(
  "connectivity check timing property: interval × timeout × load × RTT × loss × abort",
  propertyOptions(),
  () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const { cases, replay, title, seedSelected } = propertySeeds(
      "WERIFT_ICE_CHECK_TIMING",
      { seeds: 200 },
    );

    test.each(cases)(
      title("a pair is checked at the fixed interval until the first answer"),
      async ({ seed }) => {
        // Arrange: seed から条件を引き、期待する送信と結果をモデルで求める。
        const c = draw(seededRandom(seed));
        const why = `${replay(seed)} ${JSON.stringify({ ...c, lost: c.lost.length })}`;
        const model = expected(c);

        // Act: 期限の後まで仮想時計を進める。
        const h = await run(c);
        await vi.advanceTimersByTimeAsync(60_000);

        // Assert C1: 送信時刻がモデルと一致し、終わった後は送らない
        // (応答と同じ時刻に予定された送信は、どちらが先でもよい)。
        const answeredAt =
          model.end.answered === undefined ? undefined : model.end.at;
        expect(
          h.sends.map(({ at }) => at).filter((at) => at !== answeredAt),
          why,
        ).toEqual(model.sends);
        // Assert C2 / C4: 最初の応答、期限、中断のうち最も早いもので終わる。
        const ended = h.at.ended()!;
        expect(ended.at, why).toBe(model.end.at);
        if (model.end.answered === undefined) {
          expect(ended.outcome.error, why).toBeInstanceOf(TransactionTimeout);
        } else {
          const { outcome } = ended;
          if ("error" in outcome) throw new Error(`${why}: ${outcome.error}`);
          expect(outcome.rtt * 1000, why).toBeCloseTo(c.rttMs, 3);
          expect(outcome.attempt.request.transactionIdHex, why).toBe(
            h.sends[model.end.answered]!.id,
          );
        }
        // Assert C3: 毎回別のトランザクションで、要求数として数える。
        expect(new Set(h.sends.map(({ id }) => id)).size, why).toBe(
          h.sends.length,
        );
        expect(h.pair.requestsSent, why).toBe(h.sends.length);
        // Assert C5: 応答待ちもタイマーも残らない。
        expect(h.open(), why).toBe(0);
        expect(vi.getTimerCount(), why).toBe(0);
        expect(h.pair.triggerCheck, why).toBeUndefined();
      },
    );

    test.skipIf(seedSelected)("the default seeds cover every outcome", () => {
      // Assert: 最初 / 後の要求への応答、期限切れ、中断、間隔より長い RTT、
      // pair 数で延びた間隔を引いている。
      const drawn = cases.map(({ seed }) => {
        const c = draw(seededRandom(seed));
        return { c, model: expected(c) };
      });
      const count = (match: (d: (typeof drawn)[number]) => boolean) =>
        drawn.filter(match).length;
      expect(count(({ model }) => model.end.answered === 0)).toBeGreaterThan(9);
      expect(count(({ model }) => model.end.answered! > 0)).toBeGreaterThan(9);
      expect(
        count(
          ({ c, model }) =>
            model.end.answered === undefined && c.abortAt === undefined,
        ),
      ).toBeGreaterThan(9);
      expect(
        count(({ c, model }) => model.end.at === c.abortAt),
      ).toBeGreaterThan(9);
      expect(
        count(
          ({ c, model }) =>
            model.end.answered !== undefined &&
            c.rttMs > (c.config?.intervalMs ?? 200),
        ),
      ).toBeGreaterThan(9);
      expect(
        count(({ c }) => 20 * c.load.before > (c.config?.intervalMs ?? 200)),
      ).toBeGreaterThan(9);
    });
  },
);
