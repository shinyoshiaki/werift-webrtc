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
   * A HelloVerifyRequest that answers an older ClientHello than the one last
   * sent is stale, not a re-challenge: the server echoes the message_seq of
   * the ClientHello it answers (RFC 6347 §4.2.2, errata 5186), and on a path
   * whose RTT exceeds the first retransmission timeout every copy of the
   * cookie-less ClientHello gets its own HelloVerifyRequest. Re-sending the
   * ClientHello for it would advance message_seq past the ClientHello the
   * server already committed to, so the handshake could never complete.
   *
   * The message_seq alone cannot tell such a late answer from a re-challenge
   * by a server that always sends message_seq 0 in its HelloVerifyRequest,
   * and the cookie cannot either (werift's cookie carries a fresh salt and
   * timestamp each time). So at most one stale HelloVerifyRequest per extra
   * copy of the cookie-less ClientHello is ignored (no more can be in flight,
   * barring duplication on the path); after that, an older message_seq is
   * taken as a re-challenge again, so such a server is followed on its next
   * HelloVerifyRequest instead of the client retransmitting a rejected
   * ClientHello until it gives up.
   *
   * @param hvrMessageSeq message_seq of the HelloVerifyRequest; omitted when
   *   the caller has no handshake header (then every HVR is processed).
   */
  async exec(verifyReq: ServerHelloVerifyRequest, hvrMessageSeq?: number) {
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
      hvrMessageSeq !== undefined &&
      clientHello.messageSeq !== undefined &&
      hvrMessageSeq < clientHello.messageSeq &&
      this.dtls.staleHelloVerifyRequestBudget > 0
    ) {
      this.dtls.staleHelloVerifyRequestBudget -= 1;
      log(
        this.dtls.sessionId,
        "ignore stale HelloVerifyRequest for an older ClientHello",
        {
          hvrMessageSeq,
          clientHelloMessageSeq: clientHello.messageSeq,
          budgetLeft: this.dtls.staleHelloVerifyRequestBudget,
        },
      );
      return;
    }
    // Every other copy of the ClientHello this HelloVerifyRequest answers
    // (sent by the flight now superseded) may still be answered late.
    this.dtls.staleHelloVerifyRequestBudget = Math.max(
      0,
      this.dtls.flightTransmissions - 1,
    );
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

    const datagram = this.createPacket([clientHello]);
    await this.transmit([datagram]);
  }
}
