// scriptc --lib facade for the Sans-I/O modules of packages/common.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import { encodeDerOid } from "../../../packages/common/src/asn1.ts";
import {
  isIPv4,
  isIPv6,
  normalizeFamilyNodeV18,
} from "../../../packages/common/src/ip.ts";
import { getBit } from "../../../packages/common/src/bits.ts";
import {
  decode,
  encode,
  types,
} from "../../../packages/common/src/binaryData.ts";
import { uint16Add, uint32Gt } from "../../../packages/common/src/number.ts";
import {
  crc32,
  crc32c,
  FifoQueue,
  paddingBits,
  paddingByte,
  random16,
} from "../../../packages/common/src/sansio.ts";

export function add16(a: number, b: number): number {
  return uint16Add(a, b);
}

export function gt32(a: number, b: number): boolean {
  return uint32Gt(a, b);
}

export function derOid(oid: string): Uint8Array {
  return encodeDerOid(oid);
}

export function uint32RoundTrip(data: Uint8Array): Uint8Array {
  const value = decode(Buffer.from(data), types.uint32be) as number;
  return encode(value, types.uint32be);
}

export function crc32Of(data: Uint8Array): number {
  return crc32(Buffer.from(data));
}

export function crc32cOf(data: Uint8Array): number {
  return crc32c(Buffer.from(data));
}

export function crc32OfString(value: string): number {
  return crc32(value);
}

export function byteBinary(value: number): string {
  return paddingByte(value) + paddingBits(value, 12);
}

/** Random 16-bit value (crypto randomBytes). */
export function randomUint16(): number {
  return random16();
}

/** Queues the bytes, drops the first `drop` and sums the rest while iterating. */
export function fifoQueueSum(data: Uint8Array, drop: number): number {
  const initial: number[] = [];
  for (let i = 0; i < data.length; i++) initial.push(data[i]);
  const queue = new FifoQueue<number>(initial);
  queue.push(0);
  for (let i = 0; i < drop; i++) queue.shift();
  let sum = 0;
  for (const value of queue) sum += value;
  return sum + queue.length * 1000;
}

/** `length` bits of the byte from the most significant side. */
export function bitsOfByte(
  value: number,
  start: number,
  length: number,
): number {
  return getBit(value, start, length);
}

export function isIpv4(address: string): boolean {
  return isIPv4(address);
}

export function isIpv6(address: string): boolean {
  return isIPv6(address);
}

export function familyNumber(family: string): number {
  return normalizeFamilyNodeV18(family);
}
