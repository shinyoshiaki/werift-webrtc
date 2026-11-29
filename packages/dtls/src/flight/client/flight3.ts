import type { DtlsContext } from "../../context/dtls";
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
   *   the caller has no handshake header (then every HVR is processed).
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
   * - A message_seq above 0 and not lower than the current ClientHello's
   *   echoes it (errata 5186, werift): a new cookie is a re-challenge.
   * - A record number this client sent a ClientHello under is taken as an
   *   echo (RFC 6347 §4.2.1; OpenSSL's `DTLSv1_listen()`, werift) and decides
   *   without the cookie: one below the first record of the current
   *   ClientHello answers an older copy; one of the current ClientHello is a
   *   re-challenge, also with message_seq 0 and an unchanged (deterministic)
   *   cookie, as OpenSSL sends it. A server that numbers its records itself
   *   and hits such a number by chance with a repeat of the HelloVerifyRequest
   *   in use makes the client send its ClientHello once more, unchanged (same
   *   cookie and message_seq, like a retransmission).
   *   Test: tests/e2e/self12_hvr_rechallenge.test.ts "unit/flight3: a repeated HVR whose record number collides with a ClientHello record resends the same ClientHello"
   * - Any other record number is the server's own (a server that numbers
   *   independently, such as werift before this change): then the cookie
   *   already in use or a lower message_seq marks an older answer. Known
   *   limitation: such a server's re-challenge with message_seq 0 is not
   *   followed; it cannot be told from a late answer to an older copy, and
   *   following that would resend the ClientHello with a cookie the server
   *   did not commit.
   */
  private isStaleHelloVerifyRequest(
    clientHello: ClientHello,
    verifyReq: ServerHelloVerifyRequest,
    hvrMessageSeq: number | undefined,
    hvrRecordSequence: number | undefined,
  ) {
    const sameCookie = clientHello.cookie.equals(verifyReq.cookie);
    if (
      !sameCookie &&
      hvrMessageSeq !== undefined &&
      hvrMessageSeq > 0 &&
      hvrMessageSeq >= clientHello.messageSeq
    ) {
      return false;
    }
    const firstRecord = this.dtls.cookieClientHelloFirstRecordSequence;
    if (
      hvrRecordSequence !== undefined &&
      firstRecord !== undefined &&
      this.dtls.clientHelloRecordSequences.has(hvrRecordSequence)
    ) {
      return hvrRecordSequence < firstRecord;
    }
    if (sameCookie) return true;
    return (
      hvrMessageSeq !== undefined &&
      clientHello.messageSeq !== undefined &&
      hvrMessageSeq < clientHello.messageSeq
    );
  }
}
