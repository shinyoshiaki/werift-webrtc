import type { SeededRandom } from "../../../../pbt/src";

/** Which ClientHello carries the cookie: DTLS 1.2-only Flight3 or the dual-stack Flight1. */
export type CookiePath = "dtls12" | "dualStack";
/**
 * How the server numbers its HelloVerifyRequest records (`unnumbered`: the
 * caller has no record number).
 */
export type ServerKind = "echo" | "independent" | "unnumbered";

/** One HelloVerifyRequest the client receives, and what it must do with it. */
export type HelloVerifyRequestEvent = {
  /** `stale`: an answer to an older ClientHello; `rechallenge`: must be followed. */
  expect: "stale" | "rechallenge";
  /** Where the event came from (coverage). */
  origin:
    | "late answer to a first ClientHello copy"
    | "repeat of the cookie in use"
    | "repeat of the cookie in use with the current message_seq"
    | "late answer to an older cookie ClientHello"
    | "echoed re-challenge"
    | "independent re-challenge";
  messageSeq: number;
  recordSequence: number | undefined;
  cookieFill: number;
};

/** A random scenario: the path, the server kind and the first ClientHello copies. */
export const drawScenario = (random: SeededRandom) => {
  const path: CookiePath = random.pick(["dtls12", "dualStack"] as const);
  const server: ServerKind = random.pick([
    "echo",
    "independent",
    "unnumbered",
  ] as const);
  return {
    path,
    server,
    /** Copies of the first ClientHello the client sent before the first HelloVerifyRequest arrived. */
    copies: random.int(1, 5),
    /** First record number of a server that numbers its records itself (old werift: 1). */
    offset: random.int(0, 3),
  };
};

/**
 * The late answers a server sends to the copies of the first ClientHello
 * after the first one (that one gave the cookie in use), in the record
 * numbers of its kind: an echoing server repeats the copy's number, a server
 * that numbers its records itself continues its own counter.
 */
export const lateAnswersToFirstCopies = ({
  path,
  server,
  copies,
  offset,
  firstCookie,
  newCookie,
  random,
}: ReturnType<typeof drawScenario> & {
  firstCookie: number;
  newCookie: () => number;
  random: SeededRandom;
}): HelloVerifyRequestEvent[] =>
  [...Array(copies).keys()].map((copy) => {
    const recordSequence =
      server === "echo"
        ? path === "dtls12"
          ? copy
          : 0
        : server === "independent"
          ? offset + copy
          : undefined;
    const inUse = copy === 0 || random.chance(0.3);
    return {
      expect: "stale",
      origin: inUse
        ? "repeat of the cookie in use"
        : "late answer to a first ClientHello copy",
      messageSeq: 0,
      recordSequence,
      cookieFill: inUse ? firstCookie : newCookie(),
    };
  });
