import { describe, expect, test, vi } from "vitest";
import { propertyOptions, propertySeeds } from "../../../../pbt/src";
import { randomBytesFromSeed } from "../associationOracle/entropy";
import { runOperations } from "./world";

vi.mock("crypto", async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import("crypto")>()),
    randomBytes: (size: number) => randomBytesFromSeed(size),
  };
});

/**
 * Operation sequence property of `SctpAssociation`: whatever the order of its
 * inputs, also before the handshake and after a stop,
 *
 * - after `handleTimeout()`, `nextTimeoutAt` is undefined or later than now,
 *   and it is undefined once a stop began,
 * - nothing is queued after `closed` (what already was, such as the ABORT of
 *   a stop, still follows it),
 * - every send() gets one result, and once loss stops a reset completes or
 *   the association closes, whichever way the peer answers a reset
 *   (`./dialect`); with a peer that answers at all it does not close, and
 *   the current request is never refused as a bad sequence number,
 * - a werift peer reports a reset once for each request, however the answers
 *   and the SACK overtake each other (a path that repeats an answer, which
 *   DTLS does not, is left out),
 * - every reliable message reported `sent` arrives, and without loss also the
 *   others, on every stream, also when it was sent while a reset of the
 *   stream waited for its answer,
 * - ordered messages arrive in the order of their send(), none twice, and
 *   once the path is quiet no receiver keeps an undelivered message or lacks
 *   a part of its window.
 *
 * CI runs `WERIFT_SCTP_ASSOCIATION_OPS_SEEDS` (default 300) seeds from
 * `WERIFT_SCTP_ASSOCIATION_OPS_SEED` (default 1), each
 * `WERIFT_SCTP_ASSOCIATION_OPS_STEPS` (default 120) steps. A failing title
 * prints the replay environment.
 */
describe(
  "sctp association under any order of operations (property)",
  propertyOptions(60_000),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_SCTP_ASSOCIATION_OPS",
      { seeds: 300, steps: 120 },
    );
    const coverage: Record<string, number> = {};

    test.each(cases)(
      title("progress, closed for good, completion"),
      ({ seed }) => {
        // Arrange / Act: シードが選ぶ順に 2 つの association を操作し、最後に経路を直す
        const { violations, counts } = runOperations(seed, steps);

        // Assert: 進行・終端・完了の不変条件が破れていない
        expect(violations, replay(seed)).toEqual([]);
        for (const [what, n] of Object.entries(counts)) {
          coverage[what] = (coverage[what] ?? 0) + n;
        }
      },
    );

    test.each(cases)(title("delivery without loss"), ({ seed }) => {
      // Arrange / Act: 損失も切断もない経路で、接続の前後に送る
      const { violations, counts } = runOperations(seed, steps, true);

      // Assert: sent になったメッセージはすべて届く
      expect(violations, replay(seed)).toEqual([]);
      for (const [what, n] of Object.entries(counts)) {
        coverage[what] = (coverage[what] ?? 0) + n;
      }
    });

    test.skipIf(seedSelected)("the seeds cover every kind of input", () => {
      // Assert: 接続・切断・保留・送信の各結果・リセットが起きている
      for (const what of [
        "connected",
        "closed",
        "held",
        "result sent",
        "result abandoned",
        "result discarded",
        "reset outgoing",
        "reset incoming",
        "delivery checked",
        "send during a reset",
        "early renumber",
        "reset counted",
        "answer dcsctp104",
        "answer dcsctp114",
        "answer dcsctp125",
        "answer denies",
        "answer badSequence",
        "answer inProgress",
      ]) {
        expect(coverage[what] ?? 0, what).toBeGreaterThan(0);
      }
    });
  },
);
