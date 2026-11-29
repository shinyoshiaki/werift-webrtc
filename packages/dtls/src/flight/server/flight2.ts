import type { DtlsContext } from "../../context/dtls";
import type { TransportContext } from "../../context/transport";
import {
  assertDtls12HelloVerifyCookieLength,
  mintDtls12HelloVerifyCookie,
  peerKeyFromAddr,
} from "../../handshake/extensions/cookie";
import type { ClientHello } from "../../handshake/message/client/hello";
import { ServerHelloVerifyRequest } from "../../handshake/message/server/helloVerifyRequest";
import type { Address } from "../../imports/common";
import { debug } from "../../imports/rtp";
import { createPlaintext } from "../../record/builder";
import { ContentType } from "../../record/const";

const log = debug("werift-dtls : packages/dtls/flight/server/flight2.ts : log");

// HelloVerifyRequest does not retransmit (RFC 6347: client retransmits CH1)

/**
 * Flight 2: HelloVerifyRequest only.
 *
 * Pre-cookie: must NOT commit association crypto state (random, ECDHE, suite,
 * SRTP, EMS). Cookie is HMAC-bound to source address + ClientHello parameters
 * (excluding legacy_cookie) so a different peer cannot reuse it and concurrent
 * cookie-less CH from B cannot poison A's pending handshake.
 */
export const flight2 =
  (udp: TransportContext, dtls: DtlsContext) =>
  (
    clientHello: ClientHello,
    dest?: Address,
    clientHelloMessageSeq = 0,
    /** Cookie peer binding; defaults to the ClientHello source address. */
    peerKey = peerKeyFromAddr(dest),
    /** Record sequence number of the ClientHello record being answered. */
    clientHelloRecordSequence?: number,
  ) => {
    log("dtls version", clientHello.clientVersion);

    dtls.flight = 2;

    // The HelloVerifyRequest echoes both numbers of the ClientHello it
    // answers: the handshake message_seq (errata 5186) and the record
    // sequence number (RFC 6347 §4.2.1, as OpenSSL's DTLSv1_listen()), so a
    // client can tell a late answer to an older ClientHello copy from a
    // re-challenge of its current one. It is stateless: an unauthenticated
    // ClientHello changes none of this side's counters.
    // Test: tests/e2e/self12_hvr_rechallenge.test.ts "unit/flight2: HVR echoes the message_seq and the record sequence number of the ClientHello"
    // Test: tests/e2e/self12_hvr_rechallenge.test.ts "a pre-cookie ClientHello with the largest record number does not move the server's counters"

    const chBody = clientHello.serialize();
    const cookie = mintDtls12HelloVerifyCookie(
      dtls.cookieSecret,
      peerKey,
      chBody,
    );
    // NSS (Firefox) rejects HVR cookies over 32 bytes with decode_error:
    // never put a longer cookie on the wire.
    assertDtls12HelloVerifyCookieLength(cookie);
    // sessionId display only — not used for verification (stateless HMAC cookie)
    dtls.cookie = cookie;

    const helloVerifyReq = new ServerHelloVerifyRequest(
      {
        major: 255 - 1,
        minor: 255 - 2,
      },
      cookie,
    );
    // One record: the cookie exchange is never fragmented.
    helloVerifyReq.messageSeq = clientHelloMessageSeq;
    const fragment = helloVerifyReq.toFragment();
    const recordSequence =
      clientHelloRecordSequence ?? dtls.nextRecordSequenceNumber(0);
    const packets = createPlaintext(dtls)(
      [{ type: ContentType.handshake, fragment: fragment.serialize() }],
      recordSequence,
    );

    const chunk = packets.map((v) => v.serialize());
    // Explicit dest freezes the ClientHello source across async handleHandshakes
    // so concurrent spoof RX cannot redirect HVR via mutable transport.rinfo.
    for (const buf of chunk) {
      udp.send(buf, dest);
    }
  };
