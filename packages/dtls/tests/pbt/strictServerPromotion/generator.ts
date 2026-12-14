import type { SeededRandom } from "../../../../pbt/src";

/**
 * Forged HelloVerifyRequests (message_seq 0) that reach a client which waits
 * to promote its cookie ClientHello against a pion/dtls-like server: each at a
 * time within the 2.5 s after the client parked, with a cookie of 1–32
 * random bytes and a random record number (fresh or colliding).
 */
export const drawForgedHelloVerifyRequests = (
  random: SeededRandom,
  count: number,
) =>
  [...Array(count).keys()].map(() => ({
    afterParkMs: random.int(0, 2_500),
    cookie: Buffer.from(
      [...Array(random.int(1, 33)).keys()].map(() => random.int(0, 256)),
    ),
    recordNumber: random.int(0, 0x20000),
  }));
