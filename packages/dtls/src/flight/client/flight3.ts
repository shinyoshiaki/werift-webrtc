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
   * This is the receive rule of RFC 6347 §4.2.2 (a handshake message whose
   * message_seq is lower than the next expected one is discarded). It cannot
   * be relaxed by counting: a duplicated cookie-less ClientHello also makes
   * the server answer again, with another cookie when its cookie is not
   * deterministic (werift's changes with the second it was issued in). Known
   * limitation: a server that re-challenges the cookie ClientHello with a
   * HelloVerifyRequest of message_seq 0 instead of echoing the ClientHello's
   * (errata 5186) is not followed; the client retransmits its ClientHello
   * until the handshake times out.
   *
   * A HelloVerifyRequest whose cookie is the one already in use (a copy
   * duplicated on the path, or an answer to a ClientHello copy from a server
   * with deterministic cookies, such as werift within the same second) is
   * ignored too: a re-challenge always carries a new cookie.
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
    // A copy of the HelloVerifyRequest already answered (duplicated on the
    // path, or a server answering every ClientHello copy with the same
    // cookie): a real re-challenge always carries a new cookie, so it changes
    // nothing — re-sending would advance message_seq past the ClientHello the
    // server committed to.
    if (rechallenge && clientHello.cookie.equals(verifyReq.cookie)) {
      log(
        this.dtls.sessionId,
        "ignore HelloVerifyRequest with the cookie already in use",
      );
      return;
    }
    if (
      rechallenge &&
      hvrMessageSeq !== undefined &&
      clientHello.messageSeq !== undefined &&
      hvrMessageSeq < clientHello.messageSeq
    ) {
      log(
        this.dtls.sessionId,
        "ignore stale HelloVerifyRequest for an older ClientHello",
        { hvrMessageSeq, clientHelloMessageSeq: clientHello.messageSeq },
      );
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

    const datagram = this.createPacket([clientHello]);
    await this.transmit([datagram]);
  }
}
