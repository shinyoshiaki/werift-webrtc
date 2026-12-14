import { INITIAL_RTO_MS } from "../../retransmission";

/**
 * The least time after the first message_seq 0 cookie ClientHello an unpinned
 * dual-stack client keeps it before promoting it to message_seq 1: one
 * DTLS 1.2 retransmission wait (500 ms) or one initial CH-A RTO, whichever is
 * longer, so a real DTLS 1.3 server's ServerHello to CH-A (or to a CH-A
 * retransmission) commits to DTLS 1.3 first. On a slower path the wait is two
 * measured round trips, so the answer of a server that accepts the
 * message_seq 0 cookie ClientHello arrives first.
 */
export const DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS = Math.max(
  500,
  INITIAL_RTO_MS,
);

/**
 * @internal The message_seq promotion (0 → 1, at most once) of an unpinned
 * dual-stack client's DTLS 1.2 cookie ClientHello, for one probing phase.
 *
 * A strict DTLS 1.2 server (pion/dtls) ignores a message_seq 0 cookie
 * ClientHello and answers only the parked engine's CH-A retransmissions, with
 * HelloVerifyRequests numbered from its own record counter. A
 * HelloVerifyRequest whose record number is none of the ClientHello records
 * the client sent (and not a duplicate) is evidence of such a server; an
 * echoing server (werift, OpenSSL) repeats a ClientHello record number and
 * never gives evidence. The promotion waits
 * {@link DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS} (or two round trips) from
 * the first cookie ClientHello, so a real DTLS 1.3 server's ServerHello ends the probing phase
 * first even when forged HelloVerifyRequests give evidence.
 *
 * @see tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts "dual-stack cookie ClientHello message_seq promotion (property)"
 */
export class DualCookieMessageSeqPromotion<Evidence> {
  /** associationGen of the cookie path, set with the first cookie ClientHello. */
  gen?: number;
  private firstSentAt?: number;
  private readonly roundTripMs: number;
  private readonly parkedClientHelloRecords = new Set<number>();
  private readonly helloVerifyRequestRecords = new Set<number>();
  private latestEvidence?: Evidence;
  private promotedOnce = false;
  /** Whether the client already waits for {@link dueAt}. */
  wakeUpScheduled = false;

  /**
   * @param roundTripMs time from the first CH-A to the HelloVerifyRequest
   *   that parked the engine (an upper bound of the round trip).
   */
  constructor(roundTripMs = 0) {
    this.roundTripMs = roundTripMs;
  }

  get promoted() {
    return this.promotedOnce;
  }

  get evidence() {
    return this.latestEvidence;
  }

  /** When the promotion may happen (undefined before the first cookie ClientHello). */
  get dueAt() {
    return this.firstSentAt === undefined
      ? undefined
      : this.firstSentAt +
          Math.max(
            DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS,
            2 * this.roundTripMs,
          );
  }

  /** An epoch-0 record number the parked engine drew (a CH-A retransmission). */
  noteParkedClientHelloRecord(recordSequence: number) {
    this.parkedClientHelloRecords.add(recordSequence);
  }

  /** The message_seq 0 cookie ClientHello was sent (only the first call counts). */
  noteCookieClientHelloSent(gen: number, now: number) {
    if (this.firstSentAt !== undefined) return;
    this.gen = gen;
    this.firstSentAt = now;
  }

  /**
   * Record a HelloVerifyRequest received on the cookie path.
   * @param sentClientHelloRecords record numbers of the ClientHello records
   *   the DTLS 1.2 context sent (CH-A before park and every cookie ClientHello).
   * @returns whether it is (new) evidence of a strict DTLS 1.2 server.
   */
  noteHelloVerifyRequest(
    recordSequence: number,
    sentClientHelloRecords: ReadonlySet<number>,
    evidence: Evidence,
  ): boolean {
    if (this.promotedOnce || this.firstSentAt === undefined) return false;
    // A duplicated datagram repeats its record number.
    if (this.helloVerifyRequestRecords.has(recordSequence)) return false;
    this.helloVerifyRequestRecords.add(recordSequence);
    if (
      sentClientHelloRecords.has(recordSequence) ||
      this.parkedClientHelloRecords.has(recordSequence)
    ) {
      return false;
    }
    this.latestEvidence = evidence;
    return true;
  }

  /** Whether the cookie ClientHello should now be resent with message_seq 1. */
  readyToPromote(now: number): boolean {
    const dueAt = this.dueAt;
    return (
      !this.promotedOnce &&
      this.latestEvidence !== undefined &&
      dueAt !== undefined &&
      now >= dueAt
    );
  }

  /** Latch the promotion: it never happens again in this probing phase. */
  markPromoted() {
    this.promotedOnce = true;
  }
}
