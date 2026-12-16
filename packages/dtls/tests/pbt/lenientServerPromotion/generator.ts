import type { SeededRandom } from "../../../../pbt/src";
import { drawForgedHelloVerifyRequests } from "../strictServerPromotion/generator";

/**
 * A DTLS 1.2 server that accepts a message_seq 0 cookie ClientHello: `echo`
 * repeats the ClientHello record number in its HelloVerifyRequests (werift,
 * OpenSSL); `own numbers, fresh cookie` numbers them itself and mints a new
 * cookie each time; `own numbers, same cookie` numbers them itself and repeats
 * its cookie (the documented residual risk: indistinguishable from pion/dtls
 * until its flight 4 arrives).
 */
export const LENIENT_SERVER_KINDS = [
  "echo",
  "own numbers, fresh cookie",
  "own numbers, same cookie",
] as const;
export type LenientServerKind = (typeof LENIENT_SERVER_KINDS)[number];

/** A random race of a lenient DTLS 1.2 server, loss of its flight 4 and a forger. */
export const drawLenientServerRace = (random: SeededRandom, steps: number) => ({
  server: random.pick(LENIENT_SERVER_KINDS),
  /** Round trip of the path (ms). */
  roundTripMs: random.int(0, 1_500),
  /** The server's datagrams other than HelloVerifyRequests are lost for this long after CH-A (ms). */
  flight4LostMs: random.int(0, 4_000),
  /** Whether a forged HelloVerifyRequest parked the engine (its cookie is in use until the server re-challenges). */
  forgerParked: random.chance(0.4),
  forged: drawForgedHelloVerifyRequests(
    random,
    random.int(0, steps + 1),
    3_500,
  ),
});
