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

/**
 * Range of the random offset added to the first cookie ClientHello record
 * number on an unpinned dual-stack cookie path (above
 * `COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE`; the 48-bit record number keeps
 * ample room). An off-path forger has to guess it to echo a cookie
 * ClientHello record.
 */
export const UNPINNED_COOKIE_RECORD_OFFSET_RANGE = 2 ** 32;

/** Monotonic milliseconds (a wall-clock step must not shorten the wait). */
export const monotonicNow = () => performance.now();

/**
 * @internal The message_seq promotion (0 → 1, at most once) of an unpinned
 * dual-stack client's DTLS 1.2 cookie ClientHello, for one probing phase.
 *
 * A strict DTLS 1.2 server (pion/dtls) ignores a message_seq 0 cookie
 * ClientHello and answers only the parked engine's CH-A retransmissions, with
 * HelloVerifyRequests that repeat its cookie and are numbered from its own
 * record counter. Evidence of such a server is a HelloVerifyRequest whose
 * record number is none of the ClientHello records the client sent and whose
 * cookie is the cookie in use. An echoing server (werift, OpenSSL) repeats a
 * ClientHello record number and never gives evidence; an off-path forger does
 * not know the cookie in use unless its own HelloVerifyRequest parked the
 * engine (and on this path only an echoing re-challenge, whose record number
 * starts at a random offset, replaces the cookie: see
 * `DtlsContext.followOnlyEchoedCookieRechallenge`). The evidence decides only
 * when to promote: the promoted ClientHello is the cookie ClientHello in use,
 * and the evidence must still match its cookie then. The state is one cookie
 * and the client's own CH-A retransmission record numbers, whatever
 * HelloVerifyRequests arrive.
 *
 * The promotion waits {@link DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS} (or
 * two measured round trips) from the first cookie ClientHello, so a real
 * DTLS 1.3 server's ServerHello ends the probing phase first as long as at
 * most one ServerHello flight is lost on a path of up to 1 s round trip.
 * Residual risks: beyond that, a forger whose HelloVerifyRequest parked the
 * engine can make the client send message_seq 1, which a DTLS 1.3 server such
 * as BoringSSL aborts on; and a DTLS 1.2 server that accepts the message_seq 0
 * cookie ClientHello but sends non-echoing HelloVerifyRequests with the same
 * cookie gets a promoted ClientHello when its flight 4 does not arrive within
 * the wait, after which the transcripts differ (handshake_failure).
 *
 * @see tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts "dual-stack cookie ClientHello message_seq promotion (property)"
 * @see tests/pbt/dualCookiePromotion/dualCookiePromotionProperty.test.ts "dual-stack cookie ClientHello promotion against a DTLS 1.3 server and a forger (property)"
 * @see tests/pbt/lenientServerPromotion/lenientServerPromotionProperty.test.ts "dual-stack cookie ClientHello promotion against DTLS 1.2 servers that accept message_seq 0 (property)"
 */
export class DualCookieMessageSeqPromotion {
  /** associationGen of the cookie path, set with the first cookie ClientHello. */
  gen?: number;
  private firstSentAt?: number;
  private readonly roundTripMs: number;
  private readonly parkedClientHelloRecords = new Set<number>();
  /** Record number of the last HelloVerifyRequest that was evidence (logs only). */
  private evidenceRecord?: number;
  /** Cookie of that evidence (the cookie in use when it arrived). */
  private evidenceCookie?: Buffer;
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

  /** Record number of the last evidence, undefined without evidence. */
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
   * @param cookie the HelloVerifyRequest's cookie.
   * @param cookieInUse the cookie of the cookie ClientHello in use.
   * @returns whether it is evidence of a strict DTLS 1.2 server (a duplicate
   *   of an evidence datagram is evidence again; it changes nothing).
   */
  noteHelloVerifyRequest(
    recordSequence: number,
    sentClientHelloRecords: ReadonlySet<number>,
    cookie: Buffer,
    cookieInUse: Buffer,
  ): boolean {
    if (this.promotedOnce || this.firstSentAt === undefined) return false;
    if (
      sentClientHelloRecords.has(recordSequence) ||
      this.parkedClientHelloRecords.has(recordSequence) ||
      cookie.length === 0 ||
      !cookie.equals(cookieInUse)
    ) {
      return false;
    }
    this.evidenceRecord = recordSequence;
    this.evidenceCookie = Buffer.from(cookie);
    return true;
  }

  /**
   * Whether the cookie ClientHello should now be resent with message_seq 1.
   * @param cookieInUse the cookie of the cookie ClientHello in use (evidence
   *   about another cookie no longer counts).
   */
  readyToPromote(cookieInUse: Buffer): boolean {
    const now = this.now();
    const dueAt = this.dueAt;
    return (
      !this.promotedOnce &&
      this.evidenceCookie !== undefined &&
      this.evidenceCookie.equals(cookieInUse) &&
      dueAt !== undefined &&
      now >= dueAt
    );
  }

  /** Latch the promotion: it never happens again in this probing phase. */
  markPromoted() {
    this.promotedOnce = true;
  }
}
