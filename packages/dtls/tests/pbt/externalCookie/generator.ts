import type { SeededRandom } from "../../../../pbt/src";

/** One ClientHello the external-mode server receives. */
export type ClientHelloEvent =
  /** A copy of the genuine cookie-bearing ClientHello (loss / retransmission). */
  | "genuine"
  /** A ClientHello without a cookie (the listener should have answered it). */
  | "cookieless"
  /** The genuine ClientHello from another source. */
  | "otherSource"
  /** The genuine ClientHello with one cookie byte flipped. */
  | "tamperedCookie"
  /** The genuine cookie on a ClientHello with other parameters (EMS added). */
  | "otherParameters"
  /** A new handshake from the same source with its own valid cookie. */
  | "otherValidHandshake";

/** What the verifier does with each call. */
export type VerifierMode =
  /** The example verifier (address / ClientHello binding, expiry). */
  | "honest"
  /** The example verifier's answer, or a value other than `true` instead. */
  | "unreliable";

/** A value an unreliable verifier returns instead of its answer. */
export type VerifierFault = "false" | "throw" | "promise" | "rejection" | "one";

/** A random scenario: the verifier and the events in delivery order. */
export const drawScenario = (random: SeededRandom, steps: number) => {
  const verifier: VerifierMode = random.pick(["honest", "unreliable"] as const);
  const events: ClientHelloEvent[] = [...Array(steps).keys()].map(() =>
    random.pick([
      "genuine",
      "genuine",
      "cookieless",
      "otherSource",
      "tamperedCookie",
      "otherParameters",
      "otherValidHandshake",
    ] as const),
  );
  return { verifier, events };
};

/** The unreliable verifier's answer for one call: undefined keeps the honest one. */
export const drawFault = (random: SeededRandom): VerifierFault | undefined =>
  random.chance(0.5)
    ? undefined
    : random.pick(["false", "throw", "promise", "rejection", "one"] as const);
