import type { SeededRandom } from "../../../../pbt/src";
import type { PeerIdentityMode } from "../../../src";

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
  | "otherValidHandshake"
  /** Offers DTLS 1.3 and 1.2, without a cookie. */
  | "dtls13Cookieless"
  /** Offers DTLS 1.3 and 1.2, with the genuine cookie. */
  | "dtls13WithCookie"
  /** The genuine cookie, but no version the server supports. */
  | "noCommonVersion"
  /** The genuine ClientHello with its end cut off: does not parse. */
  | "malformed"
  /** A valid cookie, but no common cipher suite, curve, signature algorithm or SRTP profile. */
  | "unnegotiable"
  /** The genuine ClientHello in fragments: any order, one may arrive twice. */
  | "genuineFragments"
  /** Only some of those fragments. */
  | "someFragments"
  /** A fragment with random bytes that claims to belong to the genuine ClientHello. */
  | "forgedFragment";

const allEvents = [
  "genuine",
  "cookieless",
  "otherSource",
  "tamperedCookie",
  "otherParameters",
  "otherValidHandshake",
  "dtls13Cookieless",
  "dtls13WithCookie",
  "noCommonVersion",
  "malformed",
  "unnegotiable",
  "genuineFragments",
  "someFragments",
  "forgedFragment",
] as const satisfies readonly ClientHelloEvent[];

/** What the verifier does with each call. */
export type VerifierMode =
  /** The example verifier (address / ClientHello binding, expiry). */
  | "honest"
  /** The example verifier's answer, or a value other than `true` instead. */
  | "unreliable";

/** A value an unreliable verifier returns instead of its answer. */
export type VerifierFault = "false" | "throw" | "promise" | "rejection" | "one";

/**
 * A random scenario: the verifier, the events in delivery order, whether the
 * server also offers DTLS 1.3, the ClientHello each verifier call hands back
 * to the server synchronously (undefined: none), and whether a ClientHello
 * that selects DTLS 1.3 may arrive before the commit (it ends the scenario, so
 * only some scenarios have it), and the server's peerIdentityMode.
 */
export const drawScenario = (random: SeededRandom, steps: number) => {
  const verifier: VerifierMode = random.pick(["honest", "unreliable"] as const);
  const events: ClientHelloEvent[] = [...Array(steps).keys()].map(() =>
    random.chance(0.25) ? "genuine" : random.pick(allEvents),
  );
  const dualStack = random.chance(0.6);
  const nested: ClientHelloEvent | undefined = random.chance(0.5)
    ? random.pick(allEvents)
    : undefined;
  const dtls13BeforeCommit = random.chance(0.15);
  const identityMode: PeerIdentityMode | undefined = random.pick([
    undefined,
    "datagram-address",
    "unpinned",
    "authenticated-single-peer",
  ] as const);
  return {
    verifier,
    events,
    dualStack,
    nested,
    dtls13BeforeCommit,
    identityMode,
  };
};

/** The byte ranges `[start, end)` of `length` bytes cut into 2 to 4 fragments. */
const drawRanges = (random: SeededRandom, length: number) => {
  const cuts = new Set<number>();
  const count = random.int(1, 4);
  while (cuts.size < count) cuts.add(random.int(1, length));
  const bounds = [0, ...[...cuts].sort((a, b) => a - b), length];
  return bounds.slice(1).map((end, i): [number, number] => [bounds[i], end]);
};

const shuffle = <T>(random: SeededRandom, items: T[]) => {
  const rest = [...items];
  const shuffled: T[] = [];
  while (rest.length > 0) {
    shuffled.push(...rest.splice(random.int(0, rest.length), 1));
  }
  return shuffled;
};

/** Delivery order of the fragments of a ClientHello of `length` bytes. */
export const drawFragments = (
  random: SeededRandom,
  length: number,
  kind: "genuineFragments" | "someFragments",
): [number, number][] => {
  const ranges = shuffle(random, drawRanges(random, length));
  if (kind === "someFragments") return ranges.slice(1);
  return random.chance(0.3) ? [...ranges, random.pick(ranges)] : ranges;
};

/** A forged fragment: a range of a ClientHello of `length` bytes and its bytes. */
export const drawForgedFragment = (random: SeededRandom, length: number) => {
  const [start, end] = random.pick(drawRanges(random, length));
  const body = Buffer.from(Array.from({ length }, () => random.int(0, 256)));
  return { start, end, body };
};

/** What the peer of a connected server receives (`acceptPeerRestart`). */
export type RestartEvent =
  | Exclude<ClientHelloEvent, "dtls13Cookieless" | "someFragments">
  /** A copy of the ClientHello the connected association was committed with. */
  | "associationCopy";

const restartEvents = [
  "genuine",
  "cookieless",
  "otherSource",
  "tamperedCookie",
  "otherParameters",
  "otherValidHandshake",
  "dtls13WithCookie",
  "noCommonVersion",
  "malformed",
  "unnegotiable",
  "genuineFragments",
  "forgedFragment",
  "associationCopy",
] as const satisfies readonly RestartEvent[];

/** A random peer-restart scenario: events in delivery order, verifier, versions and identity mode. */
export const drawRestartScenario = (random: SeededRandom, steps: number) => ({
  verifier: random.pick(["honest", "unreliable"] as const) as VerifierMode,
  events: [...Array(steps).keys()].map(
    (): RestartEvent =>
      random.chance(0.15) ? "genuine" : random.pick(restartEvents),
  ),
  dualStack: random.chance(0.5),
  identityMode: random.pick([
    "datagram-address",
    "unpinned",
    "authenticated-single-peer",
  ] as const),
});

/** The unreliable verifier's answer for one call: undefined keeps the honest one. */
export const drawFault = (random: SeededRandom): VerifierFault | undefined =>
  random.chance(0.5)
    ? undefined
    : random.pick(["false", "throw", "promise", "rejection", "one"] as const);
