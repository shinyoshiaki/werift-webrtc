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

/**
 * The server on an unpinned dual-stack cookie path: `echo` repeats a
 * ClientHello record number (werift, OpenSSL), `independent` ignores a
 * message_seq 0 cookie ClientHello and numbers its HelloVerifyRequests from its
 * own counter (pion/dtls), `forger` is an off-path forger beside a DTLS 1.3
 * server that answers CH-A with a ServerHello (never a HelloVerifyRequest);
 * the forger knows the cookie in use only when its own HelloVerifyRequest
 * parked the engine (`forgerKnowsCookie`).
 */
export type PromotionServerKind = "echo" | "independent" | "forger";

/** What happens next on the cookie path (and which HelloVerifyRequest, if any, arrives). */
export type PromotionEvent =
  | "CH-A retransmission"
  | "cookie ClientHello retransmission"
  | "late answer to a CH-A copy before park"
  | "duplicate HelloVerifyRequest"
  | "forged HelloVerifyRequest"
  | "echoed re-challenge with a new cookie";

/** A random promotion scenario. */
export const drawPromotionScenario = (random: SeededRandom) => ({
  server: random.pick(["echo", "independent", "forger"] as const),
  /** CH-A copies (record numbers 0, 1, …) sent before the HelloVerifyRequest that parked the engine. */
  preParkCopies: random.int(1, 5),
  /** The independent server's record number of its first HelloVerifyRequest. */
  offset: random.int(0, 3),
  /** Time from the first CH-A to the HelloVerifyRequest that parked the engine. */
  roundTripMs: random.pick([0, 100, 600, 1_200]),
  /** Chance that a datagram toward the client is lost. */
  loss: random.pick([0, 0.2, 0.5]),
  /** Whether the forger's HelloVerifyRequest parked the engine (its cookie is in use). */
  forgerKnowsCookie: random.chance(0.5),
});

/** The next event of a promotion scenario. */
export const drawPromotionEvent = (
  random: SeededRandom,
  server: PromotionServerKind,
): PromotionEvent =>
  random.pick(
    server === "forger"
      ? ([
          "CH-A retransmission",
          "forged HelloVerifyRequest",
          "forged HelloVerifyRequest",
          "duplicate HelloVerifyRequest",
          "echoed re-challenge with a new cookie",
        ] as const)
      : ([
          "CH-A retransmission",
          "CH-A retransmission",
          "cookie ClientHello retransmission",
          "late answer to a CH-A copy before park",
          "duplicate HelloVerifyRequest",
          "echoed re-challenge with a new cookie",
        ] as const),
  );
