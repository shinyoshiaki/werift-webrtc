import { CipherSuite } from "../cipher/const";
import type { DtlsContext } from "../context/dtls";
import { HandshakeType } from "../handshake/const";
import { DTLS12_HVR_COOKIE_MAX_LENGTH } from "../handshake/extensions/cookie";
import type { Handshake } from "../typings/domain";
import { DtlsPlaintext } from "./message/plaintext";

export type Message = { type: number; fragment: Buffer };

/**
 * Default DTLS 1.2 datagram size (bytes of UDP payload) when `Options.mtu`
 * is not set; same default as the DTLS 1.3 carrier.
 */
export const DTLS12_DEFAULT_DATAGRAM_SIZE = 1200;
/** DTLS record header bytes. */
const DTLS12_RECORD_HEADER = 13;
/** Handshake message header bytes. */
const DTLS12_HANDSHAKE_HEADER = 12;
/**
 * Per-record expansion of a protected (epoch>0) record for every DTLS 1.2
 * cipher suite werift negotiates (`CipherSuiteList`). Both are AES-128-GCM:
 * explicit nonce (8) + tag (16). A suite added to `CipherSuiteList` must be
 * added here too (`tests/record/builder.test.ts` checks it), otherwise the
 * fragment length would silently exceed `Options.mtu`.
 */
export const DTLS12_RECORD_EXPANSION: Readonly<Record<number, number>> =
  Object.freeze({
    [CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195]: 8 + 16,
    [CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199]: 8 + 16,
  });
/** The largest expansion among the suites (fragments are cut before the suite is known). */
const DTLS12_AEAD_OVERHEAD = Math.max(
  ...Object.values(DTLS12_RECORD_EXPANSION),
);
/** Largest UDP payload over IPv4 (65535 − 20 IP − 8 UDP). */
export const UDP_MAX_PAYLOAD = 65_507;
/** RFC 5246 §6.2.1 / RFC 6347 §4.1: a plaintext record body is at most 2^14 bytes. */
const DTLS12_MAX_PLAINTEXT = 2 ** 14;

/**
 * Max handshake fragment body for the current write epoch: the record must
 * fit one datagram (RFC 6347 §4.1.1.1) and its plaintext must not exceed
 * 2^14 bytes, whatever `Options.mtu` is.
 */
export const dtls12MaxFragmentLength = (dtls: DtlsContext) =>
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

/**
 * Handshake messages of the cookie exchange, sent as one record each
 * (never fragmented, whatever `Options.mtu` is): a stateless server such as
 * OpenSSL's `DTLSv1_listen()` only accepts a ClientHello that arrives whole
 * in one record.
 * @see tests/e2e/self12_openssl_record_recovery.test.ts "werift client with mtu 61 connects to an OpenSSL server that listens with cookies (DTLSv1_listen)"
 */
const UNFRAGMENTED_HANDSHAKES: ReadonlySet<number> = new Set([
  HandshakeType.client_hello_1,
  HandshakeType.hello_verify_request_3,
]);

/**
 * Smallest `Options.mtu` DTLS 1.2 can honour: the unfragmented
 * HelloVerifyRequest this side sends as a server (record header, handshake
 * header, server_version, cookie length and the largest cookie, 60 bytes),
 * which is larger than one protected handshake record with a 1-byte
 * fragment (record header, handshake header, AEAD nonce / tag, one byte).
 */
export const DTLS12_MIN_DATAGRAM_SIZE = Math.max(
  DTLS12_RECORD_HEADER +
    DTLS12_HANDSHAKE_HEADER +
    2 +
    1 +
    DTLS12_HVR_COOKIE_MAX_LENGTH,
  DTLS12_RECORD_HEADER + DTLS12_HANDSHAKE_HEADER + DTLS12_AEAD_OVERHEAD + 1,
);

/**
 * Validate `Options.mtu` for DTLS 1.2 before anything is sent: a smaller
 * value could not fit the Finished record, which would then be sent over
 * the limit (and dropped by a path that enforces it).
 */
export const assertDtls12Mtu = (mtu: number | undefined) => {
  if (mtu === undefined) return;
  if (!Number.isInteger(mtu) || mtu < DTLS12_MIN_DATAGRAM_SIZE) {
    throw new Error(
      `mtu must be an integer of at least ${DTLS12_MIN_DATAGRAM_SIZE} bytes for DTLS 1.2 (got ${mtu})`,
    );
  }
};

/**
 * Max UDP payload of one DTLS 1.2 handshake datagram for `dtls`:
 * `Options.mtu` (default 1200), never more than a UDP datagram can carry.
 */
export const dtls12DatagramSize = (dtls: DtlsContext) =>
  Math.min(dtls.options.mtu ?? DTLS12_DEFAULT_DATAGRAM_SIZE, UDP_MAX_PAYLOAD);

export const createFragments =
  (dtls: DtlsContext) => (handshakes: Handshake[]) => {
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
  (dtls: DtlsContext) =>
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

/** One record of a flight, before its record sequence number is assigned. */
export type FlightRecord = {
  type: number;
  /** Write epoch of the record (0: plaintext, >0: protected). */
  epoch: number;
  /** Plaintext record body. */
  fragment: Buffer;
};

/** The records sent together in one datagram. */
export type FlightDatagram = FlightRecord[];

/**
 * Pack sealed records into UDP datagrams of at most `maxSize` bytes, in
 * order (RFC 6347 §4.1.1.1: a record never spans datagrams). A record that
 * alone exceeds `maxSize` is sent in a datagram of its own.
 */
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

/**
 * Seal the records of one flight datagram for a (re)send. Each record gets the next
 * record sequence number of its epoch (RFC 6347 §4.1 / §4.2.4: a
 * retransmitted record carries a new sequence number, so the peer's replay
 * window does not discard it as a duplicate), then `protect` turns it into
 * wire bytes (plaintext for epoch 0, AEAD for later epochs).
 * The records are then packed into datagrams by {@link packDatagrams}.
 */
export const serializeFlightRecords = (
  dtls: DtlsContext,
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
