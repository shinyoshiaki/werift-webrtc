import {
  COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE,
  type DtlsContext,
} from "../../context/dtls";
import type { TransportContext } from "../../context/transport";
import type { ClientHello } from "../../handshake/message/client/hello";
import type { ServerHelloVerifyRequest } from "../../handshake/message/server/helloVerifyRequest";
import { debug } from "../../imports/common";
import { Flight } from "../flight";

const log = debug(
  "werift-dtls : packages/dtls/src/flight/client/flight3.ts : log",
);

export class Flight3 extends Flight {
  constructor(udp: TransportContext, dtls: DtlsContext) {
    super(udp, dtls, 3, 5);
  }

  /**
   * Process HelloVerifyRequest: attach cookie and send ClientHello2.
   *
   * RFC 6347: clients should tolerate multiple HVRs (re-challenge on invalid /
   * expired cookie, server restart, address change). First HVR arrives while
   * flight is still 1; a re-challenge HVR arrives while flight is 3 (waiting
   * for Flight4). Do not throw on the second case.
   *
   * While waiting for Flight4, a HelloVerifyRequest that only repeats or
   * answers an older ClientHello is ignored ({@link isStaleHelloVerifyRequest}):
   * re-sending would advance message_seq past the ClientHello the server
   * committed to.
   * Test: tests/e2e/self12_hvr_rechallenge.test.ts "unit/flight3: HVRs for an older ClientHello or with the cookie in use are ignored; re-challenges are followed"
   * Test: tests/e2e/self12_hvr_rechallenge.test.ts "unit/flight3: a re-challenge from a server that numbers its records independently is followed"
   * Test: tests/e2e/self12_openssl_record_recovery.test.ts "an OpenSSL DTLSv1_listen re-challenge (message_seq 0, the same deterministic cookie) is followed at once"
   *
   * @param hvrMessageSeq message_seq of the HelloVerifyRequest; omitted when
   *   the caller has no handshake header. Then only the record number and the
   *   cookie judge a HelloVerifyRequest received while waiting for Flight4:
   *   one repeating the cookie in use (or echoing an older ClientHello record)
   *   is still ignored, any other is processed.
   * @param hvrRecordSequence record sequence number of the record that
   *   carried the HelloVerifyRequest.
   */
  async exec(
    verifyReq: ServerHelloVerifyRequest,
    hvrMessageSeq?: number,
    hvrRecordSequence?: number,
  ) {
    // After ServerHello path advanced, ignore late HVR.
    if (this.dtls.flight > 3) {
      log(
        this.dtls.sessionId,
        "ignore HelloVerifyRequest after flight advanced",
        this.dtls.flight,
      );
      return;
    }

    const [clientHello] = this.dtls.lastFlight as [ClientHello];
    if (!clientHello) {
      throw new Error("Flight3: no ClientHello in lastFlight for HVR cookie");
    }
    // A ClientHello that already carries a cookie was answered before: the
    // cookie ClientHello of Flight3, or the dual-stack one sent by Flight1.
    // Test: tests/e2e/self12_high_latency_hvr.test.ts "connects ($path, extendedMasterSecret=$extendedMasterSecret)"
    const rechallenge = this.dtls.flight === 3 || clientHello.cookie.length > 0;
    if (
      rechallenge &&
      this.isStaleHelloVerifyRequest(
        clientHello,
        verifyReq,
        hvrMessageSeq,
        hvrRecordSequence,
      )
    ) {
      log(this.dtls.sessionId, "ignore stale HelloVerifyRequest", {
        hvrMessageSeq,
        clientHelloMessageSeq: clientHello.messageSeq,
        hvrRecordSequence,
        firstRecord: this.dtls.cookieClientHelloFirstRecordSequence,
      });
      return;
    }
    this.dtls.flight = 3;
    // Invalidate any prior Flight3 retransmit loop (stale cookie).
    this.dtls.hvrGeneration += 1;
    this.transmitGeneration = this.dtls.hvrGeneration;

    // Clear local handshake cache for a fresh CH2 transmission.
    // (Object map — do not assign [].)
    this.dtls.handshakeCache = {};

    log(
      this.dtls.sessionId,
      rechallenge ? "HVR re-challenge" : "HVR first",
      "generation",
      this.transmitGeneration,
      "dtls version",
      clientHello.clientVersion,
    );
    clientHello.cookie = verifyReq.cookie;
    this.dtls.cookie = verifyReq.cookie;

    // A re-challenge re-sends the cookie-bearing ClientHello with the same
    // message_seq: OpenSSL's DTLSv1_listen() continues every handshake at
    // message_seq 1 after a valid cookie, whatever the ClientHello carried
    // (werift's server follows the ClientHello it commits).
    // Test: tests/e2e/self12_openssl_record_recovery.test.ts "an OpenSSL DTLSv1_listen re-challenge (message_seq 0, the same deterministic cookie) is followed at once"
    if (rechallenge) this.dtls.sequenceNumber = clientHello.messageSeq;
    const datagram = this.createPacket([clientHello]);
    // The cookie ClientHello's records start far above the first
    // ClientHello's (see COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE), so a late
    // HelloVerifyRequest of a server that numbers its own records does not
    // carry a number of the cookie ClientHello.
    this.dtls.continueRecordSequenceFrom(
      0,
      COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE,
    );
    // Every copy of this ClientHello is sent from this record number on.
    this.dtls.cookieClientHelloFirstRecordSequence =
      this.dtls.peekNextRecordSequenceNumber(0);
    await this.transmit([datagram]);
  }

  /**
   * Whether a HelloVerifyRequest received while waiting for Flight4 answers
   * an older ClientHello (or repeats one already answered) rather than
   * re-challenging the current cookie-bearing ClientHello.
   *
   * - A record number this client sent a ClientHello under is taken as an
   *   echo (RFC 6347 §4.2.1; OpenSSL's `DTLSv1_listen()`, werift) and decides
   *   alone, before the cookie and message_seq (a re-challenge resends the
   *   ClientHello with the same message_seq, so message_seq cannot tell an
   *   older copy from the current one): a number below the first record of
   *   the current ClientHello answers an older copy; one of the current
   *   ClientHello is a re-challenge, also with message_seq 0 and an unchanged
   *   (deterministic) cookie, as OpenSSL sends it.
   *   Test: tests/e2e/self12_hvr_rechallenge.test.ts "unit/flight3: a late HVR echoing an older cookie ClientHello copy is ignored although its cookie is new and its message_seq current"
   * - Any other record number is the server's own (a server that numbers
   *   independently, such as werift before this change): a new cookie with a
   *   message_seq above 0 and not lower than the current ClientHello's
   *   (errata 5186) is a re-challenge; otherwise the cookie already in use or
   *   a lower message_seq marks an older answer.
   *   Test: tests/e2e/self12_hvr_rechallenge.test.ts "unit/flight3: a re-challenge from a server that numbers its records independently is followed"
   * Such a server answers each copy of the first ClientHello with the next
   * number of its own (werift before this change: 1, 2, …), so its numbers
   * regularly equal the first ClientHello's records, which are taken as
   * echoes of an older copy (ignored, which is right for its late answers).
   * The cookie ClientHello starts far above them
   * (COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE, both the DTLS 1.2-only and
   * the dual-stack path), so its numbers do not reach the cookie
   * ClientHello's.
   * Test: tests/e2e/self12_high_latency_hvr.test.ts "connects (server numbers from $firstNumber, extendedMasterSecret=$extendedMasterSecret)"
   * Trade-offs that remain: a re-challenge whose number equals an older
   * ClientHello record is ignored until the server answers the next
   * retransmission (with a new number); a repeat of the HelloVerifyRequest
   * in use whose number equals a current record (only after tens of
   * thousands of HelloVerifyRequests) resends the same ClientHello (same
   * cookie and message_seq, like a retransmission).
   * Test: tests/e2e/self12_hvr_rechallenge.test.ts "unit/flight3: a repeated HVR whose record number collides with a ClientHello record resends the same ClientHello"
   * Known limitation: its re-challenge with message_seq 0 is not followed
   * (also for the dual-stack cookie ClientHello, whose message_seq is 0); it
   * cannot be told from a late answer to an older copy, and following that
   * would resend the ClientHello with a cookie the server did not commit.
   */
  private isStaleHelloVerifyRequest(
    clientHello: ClientHello,
    verifyReq: ServerHelloVerifyRequest,
    hvrMessageSeq: number | undefined,
    hvrRecordSequence: number | undefined,
  ) {
    const firstRecord = this.dtls.cookieClientHelloFirstRecordSequence;
    if (
      hvrRecordSequence !== undefined &&
      firstRecord !== undefined &&
      this.dtls.clientHelloRecordSequences.has(hvrRecordSequence)
    ) {
      return hvrRecordSequence < firstRecord;
    }
    const sameCookie = clientHello.cookie.equals(verifyReq.cookie);
    if (sameCookie) return true;
    if (
      hvrMessageSeq !== undefined &&
      hvrMessageSeq > 0 &&
      hvrMessageSeq >= clientHello.messageSeq
    ) {
      return false;
    }
    // message_seq 0 cannot re-challenge a cookie ClientHello that carries
    // message_seq 0 either (the dual-stack one, sent by Flight1): it is the
    // message_seq of every answer to the first ClientHello.
    // Test: tests/e2e/self12_hvr_rechallenge.test.ts "unit/flight3: on the dual-stack cookie path, an HVR with message_seq 0 and a number this client never sent is ignored"
    return (
      hvrMessageSeq !== undefined &&
      clientHello.messageSeq !== undefined &&
      (hvrMessageSeq === 0 || hvrMessageSeq < clientHello.messageSeq)
    );
  }
}
