// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/** Values as packets carry them: TSNs, header fields, DATA flags, sizes. */

import {
  type Chunk,
  DataChunk,
  SCTP_COMMON_HEADER_SIZE,
  SCTP_DATA_CHUNK_HEADER_SIZE,
  SCTP_PADDING_MULTIPLE,
} from "../chunk";
import { uint32Gt } from "../imports/commonSansIo";

// # TSNs: 32-bit serial numbers (RFC 1982)

export const SCTP_TSN_MODULO = 2 ** 32;

export function tsnMinusOne(a: number) {
  return (a - 1 + SCTP_TSN_MODULO) % SCTP_TSN_MODULO;
}

export function tsnPlusOne(a: number) {
  return (a + 1) % SCTP_TSN_MODULO;
}

/** Serial-number distance from `base` to `tsn` (RFC 1982), 0..2^32-1. */
export function tsnDistance(base: number, tsn: number) {
  return (tsn - base + SCTP_TSN_MODULO) % SCTP_TSN_MODULO;
}

/** Sorts TSNs in serial-number order after `base`, so the order holds across a wrap. */
export function sortTsns(tsns: Set<number>, base: number): number[] {
  const sorted: number[] = [];
  for (const tsn of tsns) sorted.push(tsn);
  return sorted.sort((a, b) => tsnDistance(base, a) - tsnDistance(base, b));
}

/** The TSNs of `tsns` after `last`. */
export function tsnsAfter(tsns: Set<number>, last: number): Set<number> {
  const after = new Set<number>();
  for (const tsn of tsns) {
    if (uint32Gt(tsn, last)) after.add(tsn);
  }
  return after;
}

// # flags of a DATA chunk (RFC 9260 §3.3.1)

export const SCTP_DATA_LAST_FRAG = 0x01;
export const SCTP_DATA_FIRST_FRAG = 0x02;
export const SCTP_DATA_UNORDERED = 0x04;
/** RFC 7053 I bit: the sender asks for the SACK without delay. */
export const SCTP_DATA_IMMEDIATE_SACK = 0x08;

// # header fields: stream IDs, PPIDs

export const UINT16_MAX = 0xffff;
export const UINT32_MAX = 0xffffffff;

/**
 * The integer a header field of 0..`max` carries for `value`, or undefined
 * when the field cannot hold it: as `Buffer.writeUInt16BE` / `writeUInt32BE`
 * always wrote it, a fraction is truncated and NaN is 0. A value those would
 * throw on must never get into a chunk: it would fail the whole packet, and
 * with it the other chunks bundled there.
 * Test: tests/sendInput.test.ts "an out-of-range %s rejects and the messages around it are all delivered (%s)"
 * Test: tests/sendInput.test.ts "a %s that develop delivered is still delivered (%s)"
 */
export function toWireUint(value: number, max: number): number | undefined {
  return value < 0 || value > max ? undefined : value >>> 0;
}

/** The keys of a map by stream ID, in ascending order. */
export function sortedKeys<T>(map: Map<number, T>): number[] {
  const keys: number[] = [];
  map.forEach((_, key) => {
    keys.push(key);
  });
  return keys.sort((a, b) => a - b);
}

// # sizes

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

/** A chunk with what `bundleChunks` needs of it. */
export type BundleItem = { type: number; size: number; chunk: Chunk };

/** Length of `chunk` on the wire, padding included. */
export function chunkWireSize(chunk: Chunk): number {
  return chunk instanceof DataChunk
    ? dataChunkBookSize(chunk.userData.length)
    : chunk.byteLength;
}

export function bundleItem(chunk: Chunk): BundleItem {
  return { type: chunk.type, size: chunkWireSize(chunk), chunk };
}
