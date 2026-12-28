// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import {
  SCTP_COMMON_HEADER_SIZE,
  SCTP_DATA_CHUNK_HEADER_SIZE,
  SCTP_PADDING_MULTIPLE,
} from "../chunk";

export const DEFAULT_SCTP_MTU = 1191;

export function maxPayloadSizeForMtu(
  mtu: number,
  dataChunkHeaderSize = SCTP_DATA_CHUNK_HEADER_SIZE,
): number {
  const headerSize = SCTP_COMMON_HEADER_SIZE + dataChunkHeaderSize;
  if (mtu <= headerSize) return 0;
  const payloadBudget = mtu - headerSize;
  return payloadBudget - (payloadBudget % SCTP_PADDING_MULTIPLE);
}

/**
 * What one DATA chunk of `payloadLength` user data bytes counts in the
 * sender's flightSize and against cwnd / the peer's rwnd: the whole chunk on
 * the wire (its 16-byte header and the payload padded to 4 bytes), not only
 * the user data. RFC 9260 §6.1 / §7.2 count outstanding DATA chunks in bytes,
 * and libwebrtc's dcsctp and usrsctp book the serialized chunk size. Counting
 * only the user data let a cwnd of a few KiB hold thousands of 1-byte
 * messages in flight, each in its own datagram, which overflowed the
 * receiver's socket buffer and fed a retransmission storm.
 */
export function dataChunkBookSize(payloadLength: number): number {
  const padding =
    (SCTP_PADDING_MULTIPLE - (payloadLength % SCTP_PADDING_MULTIPLE)) %
    SCTP_PADDING_MULTIPLE;
  return SCTP_DATA_CHUNK_HEADER_SIZE + payloadLength + padding;
}

export function validateSctpMtu(mtu: number): void {
  if (!Number.isSafeInteger(mtu) || mtu <= 0) {
    throw new Error("SCTP MTU must be a positive integer");
  }
  if (maxPayloadSizeForMtu(mtu) === 0) {
    throw new Error("SCTP MTU is too small for a DATA chunk");
  }
}
