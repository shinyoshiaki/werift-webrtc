// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { CipherSuite } from "../cipher/const";
import { HandshakeType } from "../handshake/const";
import { DTLS12_HVR_COOKIE_MAX_LENGTH } from "../handshake/extensions/cookie";
import type { Handshake } from "../typings/domain";
import { DtlsPlaintext } from "./message/plaintext";

export type Message = { type: number; fragment: Buffer };

/**
 * The DTLS 1.2 association state the record builder reads and advances.
 * `DtlsContext` satisfies it structurally; taking `DtlsContext` itself would
 * pull its transport into the scriptc `--lib` graph.
 */
export interface Dtls12RecordState {
  options: { mtu?: number };
  version: { major: number; minor: number };
  epoch: number;
  sequenceNumber: number;
  lastFlight: Handshake[];
  nextRecordSequenceNumber(epoch?: number): number;
}

/** Default `Options.mtu` (UDP payload bytes), as the DTLS 1.3 carrier. */
export const DTLS12_DEFAULT_DATAGRAM_SIZE = 1200;
const DTLS12_RECORD_HEADER = 13;
const DTLS12_HANDSHAKE_HEADER = 12;
// Bytes a protected record adds to its plaintext, per suite.
// AES-128-GCM (RFC 5288): explicit nonce (8) + tag (16).
// ChaCha20-Poly1305 (RFC 7905): tag (16); the nonce is not sent.
// Test: tests/record/builder.test.ts "every DTLS 1.2 cipher suite has a record expansion equal to its real AEAD overhead"
export const DTLS12_RECORD_EXPANSION: Readonly<Record<number, number>> =
  Object.freeze({
    [CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195]: 8 + 16,
    [CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199]: 8 + 16,
    [CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393]: 16,
    [CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392]: 16,
  });
// Fragments are cut before the suite is known.
const DTLS12_AEAD_OVERHEAD = Math.max(
  ...Object.values(DTLS12_RECORD_EXPANSION),
);
// 65535 − 20 (IPv4) − 8 (UDP)
export const UDP_MAX_PAYLOAD = 65_507;
// RFC 5246 §6.2.1
const DTLS12_MAX_PLAINTEXT = 2 ** 14;

// Test: tests/pbt/recordPacking/recordPackingProperty.test.ts "DTLS 1.2 flight records packed into datagrams (property)"
export const dtls12MaxFragmentLength = (dtls: Dtls12RecordState) =>
  Math.max(
    1,
    Math.min(
      dtls12DatagramSize(dtls) -
        DTLS12_RECORD_HEADER -
        DTLS12_HANDSHAKE_HEADER -
        (dtls.epoch > 0 ? DTLS12_AEAD_OVERHEAD : 0),
      DTLS12_MAX_PLAINTEXT - DTLS12_HANDSHAKE_HEADER,
    ),
  );

// OpenSSL's DTLSv1_listen() only accepts a ClientHello that arrives whole.
// Test: tests/pbt/recordPacking/recordPackingProperty.test.ts "DTLS 1.2 flight records packed into datagrams (property)"
// Test: tests/e2e/self12_openssl_record_recovery.test.ts "werift client with mtu %s connects to an OpenSSL server that listens with cookies (DTLSv1_listen)"
const UNFRAGMENTED_HANDSHAKES: ReadonlySet<number> = new Set([
  HandshakeType.client_hello_1,
  HandshakeType.hello_verify_request_3,
]);

// The unfragmented HelloVerifyRequest (60 bytes) or one protected record
// with a 1-byte fragment, whichever is larger.
// Test: tests/e2e/self12_peer_auth_boundaries.test.ts "mtu below the unfragmented HelloVerifyRequest (59) is rejected before sending"
export const DTLS12_MIN_DATAGRAM_SIZE = Math.max(
  DTLS12_RECORD_HEADER +
    DTLS12_HANDSHAKE_HEADER +
    2 +
    1 +
    DTLS12_HVR_COOKIE_MAX_LENGTH,
  DTLS12_RECORD_HEADER + DTLS12_HANDSHAKE_HEADER + DTLS12_AEAD_OVERHEAD + 1,
);

// Test: tests/e2e/self12_peer_auth_boundaries.test.ts "mtu below the unfragmented HelloVerifyRequest (59) is rejected before sending"
export const assertDtls12Mtu = (mtu: number | undefined) => {
  if (mtu === undefined) return;
  if (!Number.isInteger(mtu) || mtu < DTLS12_MIN_DATAGRAM_SIZE) {
    throw new Error(
      `mtu must be an integer of at least ${DTLS12_MIN_DATAGRAM_SIZE} bytes for DTLS 1.2 (got ${mtu})`,
    );
  }
};

// Test: tests/record/builder.test.ts "the datagram size is capped to the UDP maximum payload"
export const dtls12DatagramSize = (dtls: Dtls12RecordState) =>
  Math.min(dtls.options.mtu ?? DTLS12_DEFAULT_DATAGRAM_SIZE, UDP_MAX_PAYLOAD);

export const createFragments =
  (dtls: Dtls12RecordState) => (handshakes: Handshake[]) => {
    dtls.lastFlight = handshakes;
    const maxFragmentLength = dtls12MaxFragmentLength(dtls);

    return handshakes.flatMap((handshake) => {
      handshake.messageSeq = dtls.sequenceNumber++;
      const fragment = handshake.toFragment();
      if (UNFRAGMENTED_HANDSHAKES.has(fragment.msg_type)) return [fragment];
      const fragments = fragment.chunk(maxFragmentLength);
      return fragments;
    });
  };

export const createPlaintext =
  (dtls: Dtls12RecordState) =>
  (fragments: Message[], recordSequenceNumber: number) => {
    return fragments.map((msg) => {
      const plaintext = new DtlsPlaintext(
        {
          contentType: msg.type,
          protocolVersion: dtls.version,
          epoch: dtls.epoch,
          sequenceNumber: recordSequenceNumber,
          contentLen: msg.fragment.length,
        },
        msg.fragment,
      );
      return plaintext;
    });
  };

/** A flight record before its record sequence number is assigned. */
export type FlightRecord = {
  type: number;
  epoch: number;
  fragment: Buffer;
};

export type FlightDatagram = FlightRecord[];

// Test: tests/pbt/recordPacking/recordPackingProperty.test.ts "DTLS 1.2 flight records packed into datagrams (property)"
export const packDatagrams = (records: Buffer[], maxSize: number) => {
  const datagrams: Buffer[][] = [];
  let current: Buffer[] = [];
  let size = 0;
  for (const record of records) {
    if (current.length > 0 && size + record.length > maxSize) {
      datagrams.push(current);
      current = [];
      size = 0;
    }
    current.push(record);
    size += record.length;
  }
  if (current.length > 0) datagrams.push(current);
  return datagrams.map((parts) => Buffer.concat(parts));
};

// A resend gets new record sequence numbers (RFC 6347 §4.1 / §4.2.4).
// Test: tests/e2e/self12_record_sequence.test.ts "every record has its own epoch / sequence number: fragments, retransmissions, a resent Flight6 and application data"
// Test: tests/e2e/self12_record_sequence.test.ts "a peer with a replay window answers the retransmitted Flight5 when the server's Flight6 is lost"
export const serializeFlightRecords = (
  dtls: Dtls12RecordState,
  datagram: FlightDatagram,
  protect: (record: DtlsPlaintext) => Buffer,
) =>
  datagram.map((record) =>
    protect(
      new DtlsPlaintext(
        {
          contentType: record.type,
          protocolVersion: dtls.version,
          epoch: record.epoch,
          sequenceNumber: dtls.nextRecordSequenceNumber(record.epoch),
          contentLen: record.fragment.length,
        },
        record.fragment,
      ),
    ),
  );
