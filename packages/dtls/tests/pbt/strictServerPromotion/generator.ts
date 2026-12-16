import type { SeededRandom } from "../../../../pbt/src";

/**
 * Record numbers a forged HelloVerifyRequest uses: CH-A's (0–3, before park),
 * the numbers a cookie ClientHello would use if it started at the fixed
 * `COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE` (0x10000–0x10003: the first
 * cookie ClientHello, its retransmissions and the promoted one), or any
 * number (0–0x20000). An off-path forger cannot see the numbers actually sent
 * on the unpinned path (they start at a random offset).
 */
export const FORGED_RECORD_KINDS = [
  "CH-A",
  "fixed cookie ClientHello start",
  "any",
] as const;
export type ForgedRecordKind = (typeof FORGED_RECORD_KINDS)[number];

/** message_seq of a forged HelloVerifyRequest. */
export const FORGED_MESSAGE_SEQ_KINDS = ["0", "1", "2", "large"] as const;
export type ForgedMessageSeqKind = (typeof FORGED_MESSAGE_SEQ_KINDS)[number];

const recordNumberOf = (random: SeededRandom, kind: ForgedRecordKind) =>
  kind === "CH-A"
    ? random.int(0, 4)
    : kind === "fixed cookie ClientHello start"
      ? 0x10000 + random.int(0, 4)
      : random.int(0, 0x20000);

const messageSeqOf = (random: SeededRandom, kind: ForgedMessageSeqKind) =>
  kind === "large" ? random.int(3, 0x10000) : Number(kind);

/**
 * Forged HelloVerifyRequests that reach a client which waits to promote its
 * cookie ClientHello: each at a time within `windowMs` after the client
 * parked, with a cookie of 1–32 random bytes. Every seed draws at least one
 * of each record number kind and message_seq kind (rotated by the seed), so a
 * few seeds cover all of them.
 */
export const drawForgedHelloVerifyRequests = (
  random: SeededRandom,
  count: number,
  windowMs = 2_500,
) => {
  const recordRotation = random.int(0, FORGED_RECORD_KINDS.length);
  const seqRotation = random.int(0, FORGED_MESSAGE_SEQ_KINDS.length);
  const n = Math.max(
    count,
    FORGED_RECORD_KINDS.length,
    FORGED_MESSAGE_SEQ_KINDS.length,
  );
  return [...Array(n).keys()].map((i) => {
    const recordKind =
      FORGED_RECORD_KINDS[(i + recordRotation) % FORGED_RECORD_KINDS.length];
    const messageSeqKind =
      FORGED_MESSAGE_SEQ_KINDS[
        (i + seqRotation) % FORGED_MESSAGE_SEQ_KINDS.length
      ];
    return {
      afterParkMs: random.int(0, windowMs),
      cookie: Buffer.from(
        [...Array(random.int(1, 33)).keys()].map(() => random.int(0, 256)),
      ),
      recordKind,
      recordNumber: recordNumberOf(random, recordKind),
      messageSeqKind,
      messageSeq: messageSeqOf(random, messageSeqKind),
    };
  });
};
