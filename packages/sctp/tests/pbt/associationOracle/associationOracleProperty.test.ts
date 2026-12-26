import { describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { entropy, randomBytesFromSeed } from "./entropy";
import { MAX_HOLD, runWorld, type Trace } from "./world";

vi.mock("crypto", async (importOriginal) => {
  const { randomBytesFromSeed } = await import("./entropy");
  return {
    ...(await importOriginal<typeof import("crypto")>()),
    randomBytes: (size: number) => randomBytesFromSeed(size),
  };
});

/**
 * Association oracle property: the SCTP whose protocol is the Sans-I/O
 * `SctpAssociation` behaves as the one before the split (`tests/baseline/`).
 * With the same randomness, clock, network (loss, duplicates, reordering,
 * pending and failing sends) and application (sends of every kind, resets,
 * stop, abort, cancelled starts, hooks), each endpoint sends the same packets,
 * byte for byte, at the same times, and reports the same events and send()
 * results in the same order; at the end its congestion state is the same.
 *
 * CI runs `WERIFT_SCTP_ASSOCIATION_ORACLE_SEEDS` (default 60) seeds from
 * `WERIFT_SCTP_ASSOCIATION_ORACLE_SEED` (default 1), each
 * `WERIFT_SCTP_ASSOCIATION_ORACLE_STEPS` (default 40) steps. A failing title
 * prints the replay environment.
 */
const RESULT = /^(send|callback) .*->|->/;

/**
 * A trace split into what has an order: packets and events; the results of
 * send(); those of sendWithCallback(); the completion of other operations
 * (how many microtasks a Promise takes compared with another is no contract).
 * `flush` until the association is up is left out: it used to wait for the
 * COOKIE ECHO to leave the transport, and nothing can be sent on it yet.
 * A `flush` right after another one of the same millisecond counts as one: the
 * old SCTP could report the empty queue twice between the response to an
 * incoming stream reset and the request for its own (seed 4209).
 */
function comparable(trace: Trace, tieAt: number) {
  const connected = trace.find(({ entry }) => entry === "state connected");
  const up = connected ? connected.at + MAX_HOLD : Number.POSITIVE_INFINITY;
  const lists = {
    wire: [] as string[],
    send: [] as string[],
    callback: [] as string[],
    operation: [] as string[],
  };
  for (const { at, entry } of trace) {
    if (at >= tieAt) break;
    if (entry === "flush" && at <= up) continue;
    if (entry === "flush" && lists.wire.at(-1) === `${at} flush`) continue;
    const kind = RESULT.exec(entry);
    const list = !kind
      ? lists.wire
      : kind[1] === "send"
        ? lists.send
        : kind[1] === "callback"
          ? lists.callback
          : lists.operation;
    list.push(`${at} ${entry}`);
  }
  lists.operation.sort();
  return lists;
}

describe(
  "sctp association against the implementation before the split (property)",
  propertyOptions(60_000),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_SCTP_ASSOCIATION_ORACLE",
      { seeds: 60, steps: 40 },
    );
    const coverage: Record<string, number> = {};
    let compared = 0;

    test.each(cases)(
      title("same packets, events, results and state"),
      async ({ seed }) => {
        // Arrange / Act: 同じシードの世界を、凍結した実装と現在の実装で走らせる
        const expected = await runWorld("baseline", seed, steps);
        const actual = await runWorld("current", seed, steps);

        // Assert: どちらの端点も、送ったパケット・イベント・送信結果の列が時刻まで一致する
        for (const name of ["a", "b"] as const) {
          const want = comparable(expected.traces[name], actual.tieAt);
          const got = comparable(actual.traces[name], actual.tieAt);
          for (const kind of Object.keys(want) as (keyof typeof want)[]) {
            const first = want[kind].findIndex((x, i) => x !== got[kind][i]);
            const at = first < 0 ? want[kind].length : first;
            const around = (list: string[]) =>
              list.slice(Math.max(0, at - 3), at + 3);
            expect(
              around(got[kind]),
              `${replay(seed)} endpoint ${name}, ${kind} ${at}`,
            ).toEqual(around(want[kind]));
            compared += got[kind].length;
          }
        }
        // Assert: 最後の状態（ウィンドウ・RTO・キュー・動いているタイマー）も一致する
        if (actual.tieAt === Number.POSITIVE_INFINITY) {
          expect(actual.state, replay(seed)).toEqual(expected.state);
          for (const [what, n] of Object.entries(actual.counts)) {
            coverage[what] = (coverage[what] ?? 0) + n;
          }
          coverage.untied = (coverage.untied ?? 0) + 1;
        }
      },
    );

    test.skipIf(seedSelected)("the seeds cover every kind of input", () => {
      // Assert: 比較の前提となる事象が、時刻の重ならないシードで起きている
      for (const what of [
        "connected",
        "lost",
        "sendFailure",
        "message",
        "reset outgoing",
        "reset incoming",
        "stop",
        "result sent",
        "result abandoned",
        "result discarded",
      ]) {
        expect(coverage[what] ?? 0, what).toBeGreaterThan(0);
      }
      expect(coverage.untied).toBeGreaterThan(cases.length / 4);
      expect(compared).toBeGreaterThan(cases.length * 50);
    });
  },
);

// The mock must be the one the modules under test use.
test("the randomness of both implementations comes from the seed", async () => {
  // Arrange / Act: 同じシードの生成器から 2 回取り出す
  const { randomBytes } = await import("crypto");
  entropy.random = seededRandom(9);
  const first = randomBytes(8);
  entropy.random = seededRandom(9);
  // Assert: 差し替えた randomBytes が使われ、同じ列になる
  expect(randomBytesFromSeed(8)).toEqual(first);
});
