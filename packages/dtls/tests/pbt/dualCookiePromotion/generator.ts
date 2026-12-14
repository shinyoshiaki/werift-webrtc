import type { SeededRandom } from "../../../../pbt/src";
import { INITIAL_RTO_MS } from "../../../src/retransmission";

/**
 * Send times of CH-A (the first ClientHello) and its retransmissions by the
 * parked DTLS 1.3 engine, from the first CH-A: RTT unknown, so the RTO starts
 * at `INITIAL_RTO_MS` and doubles (0, 1 s, 3 s, 7 s, …).
 */
export const clientHelloSendTimes = (count: number) => {
  const times: number[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    times.push(at);
    at += INITIAL_RTO_MS * 2 ** i;
  }
  return times;
};

/**
 * A random race between a real DTLS 1.3 server and an off-path forger: the
 * round trip, how many ServerHello flights (answers to CH-A copies) are lost,
 * when the first forged HelloVerifyRequest arrives (before the first
 * ServerHello that gets through, so it parks the engine) and when the others
 * arrive (each with a record number no ClientHello used).
 */
export const drawForgerRace = (random: SeededRandom, forgedCount: number) => {
  const roundTripMs = random.int(0, 3_001);
  const serverHelloLosses = random.int(0, 3);
  const serverHelloAt =
    clientHelloSendTimes(serverHelloLosses + 1)[serverHelloLosses] +
    roundTripMs;
  const firstForgedAt = random.int(0, Math.max(1, serverHelloAt));
  const forgedAt = [
    firstForgedAt,
    ...[...Array(forgedCount).keys()].map(
      () => firstForgedAt + random.int(0, 5_000),
    ),
  ].sort((a, b) => a - b);
  return { roundTripMs, serverHelloLosses, serverHelloAt, forgedAt };
};
