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
   * Test: tests/e2e/self12_high_latency_hvr.test.ts "a server that re-challenges with message_seq 0 and echoes the record sequence number (DTLSv1_listen) is followed"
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
    const rechallenge = this.dtls.flight === 3;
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
   * The server echoes the record sequence number of the ClientHello it
   * answers (RFC 6347 §4.2.1; OpenSSL's `DTLSv1_listen()`, werift). When it
   * is known, it decides alone: a number below the first record of the
   * current ClientHello answers an older copy; any other number means the
   * server rejected the current ClientHello, so it is a re-challenge even
   * with message_seq 0 (OpenSSL) or an unchanged, deterministic cookie.
   * Without it: the cookie already in use is a repeat, and a message_seq
   * lower than the current ClientHello's (errata 5186) answers an older one.
   */
  private isStaleHelloVerifyRequest(
    clientHello: ClientHello,
    verifyReq: ServerHelloVerifyRequest,
    hvrMessageSeq: number | undefined,
    hvrRecordSequence: number | undefined,
  ) {
    const firstRecord = this.dtls.cookieClientHelloFirstRecordSequence;
    if (hvrRecordSequence !== undefined && firstRecord !== undefined) {
      return hvrRecordSequence < firstRecord;
    }
    if (clientHello.cookie.equals(verifyReq.cookie)) return true;
    return (
      hvrMessageSeq !== undefined &&
      clientHello.messageSeq !== undefined &&
      hvrMessageSeq < clientHello.messageSeq
    );
  }
}
