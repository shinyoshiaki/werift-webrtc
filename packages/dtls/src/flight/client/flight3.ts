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
   * @see tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts "DTLS 1.2 client HelloVerifyRequest judgement (property)"
   * @param hvrMessageSeq message_seq of the HelloVerifyRequest, if known.
   * @param hvrRecordSequence record sequence number that carried it.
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
    // Same message_seq: OpenSSL's DTLSv1_listen() resumes at message_seq 1.
    // Test: tests/e2e/self12_openssl_record_recovery.test.ts "an OpenSSL DTLSv1_listen re-challenge (message_seq 0, the same deterministic cookie) is followed at once"
    await this.sendCookieClientHello(
      clientHello,
      verifyReq.cookie,
      rechallenge ? clientHello.messageSeq : undefined,
      rechallenge ? "HVR re-challenge" : "HVR first",
    );
  }

  /**
   * Resend the cookie ClientHello in use, with its cookie unchanged, as
   * `messageSeq` (an unpinned dual-stack client's promotion to message_seq 1,
   * decided by `DtlsClient`). The cookie is the one in use; on that path only
   * an echoing re-challenge replaces it (see `isStaleHelloVerifyRequest`).
   * @see tests/e2e/self12_dual_cookie_message_seq.test.ts "on an unpinned UDP path a dual-stack client promotes the cookie ClientHello to message_seq 1 once for a server that answers only CH-A with non-echoing HelloVerifyRequests (a message_seq 0 cookie ClientHello: $name)"
   * @see tests/pbt/strictServerPromotion/strictServerPromotionProperty.test.ts "dual-stack client and a pion/dtls-like server under forged HelloVerifyRequests with any cookie (property)"
   */
  async resendWithMessageSeq(messageSeq: number) {
    if (this.dtls.flight > 3) return;
    const [clientHello] = this.dtls.lastFlight as [ClientHello];
    if (!clientHello || clientHello.cookie.length === 0) {
      throw new Error("Flight3: no cookie ClientHello to resend");
    }
    await this.sendCookieClientHello(
      clientHello,
      clientHello.cookie,
      messageSeq,
      "promote message_seq",
    );
  }

  private async sendCookieClientHello(
    clientHello: ClientHello,
    cookie: Buffer,
    messageSeq: number | undefined,
    reason: string,
  ) {
    this.dtls.flight = 3;
    // Invalidate any prior Flight3 retransmit loop (stale cookie).
    this.dtls.hvrGeneration += 1;
    this.transmitGeneration = this.dtls.hvrGeneration;

    // Clear local handshake cache for a fresh CH2 transmission.
    // (Object map — do not assign [].)
    this.dtls.handshakeCache = {};

    log(
      this.dtls.sessionId,
      reason,
      "generation",
      this.transmitGeneration,
      "dtls version",
      clientHello.clientVersion,
    );
    clientHello.cookie = cookie;
    this.dtls.cookie = cookie;
    if (messageSeq !== undefined) this.dtls.sequenceNumber = messageSeq;
    const datagram = this.createPacket([clientHello]);
    // Test: tests/e2e/self12_high_latency_hvr.test.ts "connects (server numbers from $firstNumber, extendedMasterSecret=$extendedMasterSecret)"
    this.dtls.continueRecordSequenceFrom(
      0,
      COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE,
    );
    this.dtls.cookieClientHelloFirstRecordSequence =
      this.dtls.peekNextRecordSequenceNumber(0);
    await this.transmit([datagram]);
  }

  /**
   * Whether a HelloVerifyRequest received while waiting for Flight4 answers
   * an older ClientHello instead of re-challenging the current one. An echoed
   * ClientHello record number (RFC 6347 §4.2.1) decides first; otherwise the
   * cookie and message_seq do. A non-echoing server's re-challenge with
   * message_seq 0 is not followed here (indistinguishable from a late
   * answer); a dual-stack client on an unpinned path handles that server by
   * promoting its cookie ClientHello to message_seq 1 (`DtlsClient`). On that
   * path ({@link DtlsContext.followOnlyEchoedCookieRechallenge}) only an echo
   * replaces the cookie: message_seq alone is forgeable.
   * @see tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts "DTLS 1.2 client HelloVerifyRequest judgement (property)"
   * @see tests/e2e/self12_hvr_rechallenge.test.ts "unit/flight3: a repeated HVR whose record number collides with a ClientHello record resends the same ClientHello"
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
    // Test: tests/e2e/self12_dual_cookie_message_seq.test.ts "on an unpinned UDP path forged HelloVerifyRequests with another cookie do not replace the cookie the promoted ClientHello carries ($name)"
    if (this.dtls.followOnlyEchoedCookieRechallenge) return true;
    if (
      hvrMessageSeq !== undefined &&
      hvrMessageSeq > 0 &&
      hvrMessageSeq >= clientHello.messageSeq
    ) {
      return false;
    }
    // Test: tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts "DTLS 1.2 client HelloVerifyRequest judgement (property)"
    return (
      hvrMessageSeq !== undefined &&
      clientHello.messageSeq !== undefined &&
      (hvrMessageSeq === 0 || hvrMessageSeq < clientHello.messageSeq)
    );
  }
}
