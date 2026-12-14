import { INITIAL_RTO_MS } from "../../retransmission";

/**
 * The least time after the first message_seq 0 cookie ClientHello an unpinned
 * dual-stack client keeps it before promoting it to message_seq 1: two initial
 * CH-A RTOs. A real DTLS 1.3 server's ServerHello to CH-A, or (when that one
 * is lost) to the first CH-A retransmission one RTO later, commits to
 * DTLS 1.3 first on a path whose round trip is up to one RTO (1 s). The
 * measured round trip cannot lower it: a forged HelloVerifyRequest that parks
 * the engine early makes it about 0.
 * @see tests/pbt/dualCookiePromotion/dualCookiePromotionProperty.test.ts "dual-stack cookie ClientHello promotion against a DTLS 1.3 server and a forger (property)"
 */
export const DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS = 2 * INITIAL_RTO_MS;

/** Monotonic milliseconds (a wall-clock step must not shorten the wait). */
export const monotonicNow = () => performance.now();

/**
 * @internal The message_seq promotion (0 → 1, at most once) of an unpinned
 * dual-stack client's DTLS 1.2 cookie ClientHello, for one probing phase.
 *
 * A strict DTLS 1.2 server (pion/dtls) ignores a message_seq 0 cookie
 * ClientHello and answers only the parked engine's CH-A retransmissions, with
 * HelloVerifyRequests numbered from its own record counter. A
 * HelloVerifyRequest whose record number is none of the ClientHello records
 * the client sent is evidence of such a server; an echoing server (werift,
 * OpenSSL) repeats a ClientHello record number and never gives evidence. The
 * evidence decides only when to promote: the promoted ClientHello keeps the
 * cookie in use (from the HelloVerifyRequest that parked the engine, or a
 * re-challenge `Flight3` followed), never the evidence's cookie (a forged
 * HelloVerifyRequest that parked the engine before the strict server's own
 * one still fixes a wrong cookie, which pion/dtls rejects), and nothing
 * of a HelloVerifyRequest is kept, so the state does not grow with the
 * HelloVerifyRequests a forger sends (only with the client's own CH-A
 * retransmissions). The promotion waits
 * {@link DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS} (or two measured round
 * trips, so a server that accepts the message_seq 0 cookie ClientHello answers
 * first) from the first cookie ClientHello, so a real DTLS 1.3 server's
 * ServerHello ends the probing phase first even when forged
 * HelloVerifyRequests give evidence, as long as at most one ServerHello
 * flight is lost on a path of up to 1 s round trip. Beyond that an off-path
 * forger can make the client send message_seq 1, which a DTLS 1.3 server
 * such as BoringSSL aborts on (before this promotion existed, the CH-A
 * retransmissions recovered there).
 *
 * @see tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts "dual-stack cookie ClientHello message_seq promotion (property)"
 * @see tests/pbt/dualCookiePromotion/dualCookiePromotionProperty.test.ts "dual-stack cookie ClientHello promotion against a DTLS 1.3 server and a forger (property)"
 */
export class DualCookieMessageSeqPromotion {
  /** associationGen of the cookie path, set with the first cookie ClientHello. */
  gen?: number;
  private firstSentAt?: number;
  private readonly roundTripMs: number;
  private readonly parkedClientHelloRecords = new Set<number>();
  /** Record number of the first HelloVerifyRequest that was evidence (logs only). */
  private evidenceRecord?: number;
  private promotedOnce = false;
  /** Whether the client already waits for {@link dueAt}. */
  wakeUpScheduled = false;

  /** The clock of every time this promotion reads (monotonic by default). */
  readonly now: () => number;

  /**
   * @param roundTripMs time from the first CH-A to the HelloVerifyRequest
   *   that parked the engine (an upper bound of the round trip; a forger can
   *   make it about 0, so it only lengthens the wait).
   * @param now clock in milliseconds (tests inject one).
   */
  constructor(roundTripMs = 0, now: () => number = monotonicNow) {
    this.roundTripMs = roundTripMs;
    this.now = now;
  }

  get promoted() {
    return this.promotedOnce;
  }

  /** Record number of the first evidence, undefined without evidence. */
  get evidenceRecordSequence() {
    return this.evidenceRecord;
  }

  /**
   * @internal Record numbers this promotion keeps: the parked engine's own
   * CH-A retransmissions only, whatever HelloVerifyRequests arrived.
   */
  get retainedRecordCount() {
    return this.parkedClientHelloRecords.size;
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
  noteCookieClientHelloSent(gen: number) {
    if (this.firstSentAt !== undefined) return;
    this.gen = gen;
    this.firstSentAt = this.now();
  }

  /**
   * Record a HelloVerifyRequest received on the cookie path.
   * @param sentClientHelloRecords record numbers of the ClientHello records
   *   the DTLS 1.2 context sent (CH-A before park and every cookie ClientHello).
   * @returns whether it is evidence of a strict DTLS 1.2 server (a duplicate
   *   of an evidence datagram is evidence again; it changes nothing).
   */
  noteHelloVerifyRequest(
    recordSequence: number,
    sentClientHelloRecords: ReadonlySet<number>,
  ): boolean {
    if (this.promotedOnce || this.firstSentAt === undefined) return false;
    if (
      sentClientHelloRecords.has(recordSequence) ||
      this.parkedClientHelloRecords.has(recordSequence)
    ) {
      return false;
    }
    this.evidenceRecord ??= recordSequence;
    return true;
  }

  /** Whether the cookie ClientHello should now be resent with message_seq 1. */
  readyToPromote(): boolean {
    const now = this.now();
    const dueAt = this.dueAt;
    return (
      !this.promotedOnce &&
      this.evidenceRecord !== undefined &&
      dueAt !== undefined &&
      now >= dueAt
    );
  }

  /** Latch the promotion: it never happens again in this probing phase. */
  markPromoted() {
    this.promotedOnce = true;
  }
}
