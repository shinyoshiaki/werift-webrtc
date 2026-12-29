// scriptc --lib facade for the Sans-I/O modules of packages/common.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import {
  encodeDerBitString,
  encodeDerExplicit,
  encodeDerInteger,
  encodeDerNull,
  encodeDerOctetString,
  encodeDerOid,
  encodeDerPrintableString,
  encodeDerSequence,
  encodeDerSet,
  encodeDerTime,
  encodeDerUtf8String,
  encodePem,
} from "../../../packages/common/src/asn1.ts";
import {
  BitStream,
  BitWriter2,
  BufferChain,
  buffer2ArrayBuffer,
  bufferArrayXor,
  bufferReader,
  bufferWriter,
  bufferWriterLE,
  bufferXor,
  createBufferWriter,
  dumpBuffer,
  random32,
} from "../../../packages/common/src/binary.ts";
import {
  decode,
  encode,
  types,
} from "../../../packages/common/src/binaryData.ts";
import { BitWriter, getBit } from "../../../packages/common/src/bits.ts";
import { crc32c, crc32cRange } from "../../../packages/common/src/crc32c.ts";
import {
  isIPv4,
  isIPv6,
  normalizeFamilyNodeV18,
} from "../../../packages/common/src/ip.ts";
import {
  int,
  uint8Add,
  uint16Add,
  uint16Gt,
  uint16Gte,
  uint24,
  uint32Add,
  uint32Gt,
  uint32Gte,
} from "../../../packages/common/src/number.ts";
import {
  crc32,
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

/** CRC32c of `data[start..end)` continued from `seed`, without slicing. */
export function crc32cRangeOf(
  data: Uint8Array,
  seed: number,
  start: number,
  end: number,
): number {
  return crc32cRange(data, seed, start, end);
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

/** Additional DER encodings (sequence, set, explicit tag, bit string, printable string, time and PEM). */
export function derAdditionalEncodings(): Uint8Array {
  const integer = encodeDerInteger(1);
  const sequence = encodeDerSequence(integer, encodeDerNull());
  const set = encodeDerSet(encodeDerOctetString(Buffer.from([1])));
  const explicit = encodeDerExplicit(0, encodeDerUtf8String("a"));
  const bitString = encodeDerBitString(Buffer.from([0x80]));
  const printable = encodeDerPrintableString("a");
  const time = encodeDerTime(new Date(0));
  const pem = Buffer.from(encodePem("TEST", sequence), "utf8");
  return Buffer.concat([
    sequence,
    set,
    explicit,
    bitString,
    printable,
    time,
    pem,
  ]);
}

export function extraRandom32(): number {
  return random32();
}

export function xorBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  return Buffer.from(bufferXor(Buffer.from(left), Buffer.from(right)));
}

export function xorArrayBytes(
  first: Uint8Array,
  second: Uint8Array,
): Uint8Array {
  return Buffer.from(bufferArrayXor([Buffer.from(first), Buffer.from(second)]));
}

export function bufferWriterBytes(
  firstHeight: number,
  first: number,
  secondHeight: number,
  second: number,
): Uint8Array {
  return Buffer.from(
    bufferWriter([firstHeight, secondHeight], [first, second]),
  );
}

export function bufferWriterReused(value: number): Uint8Array {
  const write = createBufferWriter([4], true);
  return Buffer.from(write([value]));
}

export function bufferWriterLEBytes(value: number): Uint8Array {
  return Buffer.from(bufferWriterLE([4], [value]));
}

export function bufferReaderCount(value: number): number {
  return bufferReader(Buffer.alloc(8, value), [4, 4]).length;
}

export function arrayBufferRoundTrip(data: Uint8Array): Uint8Array {
  return new Uint8Array(buffer2ArrayBuffer(Buffer.from(data)));
}

export function dumpBufferHex(data: Uint8Array): string {
  return dumpBuffer(Buffer.from(data));
}

export function bitWriterBuffer(
  size: number,
  start: number,
  value: number,
): Uint8Array {
  return new BitWriter(8).set(size, start, value).buffer;
}

export function bitWriter2Buffer(bitLength: number, value: number): Uint8Array {
  const writer = new BitWriter2(bitLength);
  writer.set(value, 4);
  return writer.buffer;
}

export function bufferChainBytes(size: number, value: number): Uint8Array {
  return new BufferChain(size).writeInt16BE(value).writeUInt8(1).buffer;
}

export function bitStreamRoundTrip(value: number): number {
  const stream = new BitStream(Buffer.alloc(2));
  stream.writeBits(4, value);
  return stream.readBits(4);
}

export function numberExtras(a: number, b: number): number {
  return (
    uint8Add(a, b) +
    uint24(a) +
    uint32Add(a, b) +
    (uint16Gt(a, b) ? 1 : 0) +
    (uint16Gte(a, b) ? 1 : 0) +
    (uint32Gte(a, b) ? 1 : 0) +
    int(a)
  );
}

class QueueItem {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
}

/**
 * Run check (`run` in common.exports.json): a queue whose elements are class
 * instances. "" when it behaves as in JavaScript.
 */
export function checkFifoQueueOfClass(): string {
  const queue = new FifoQueue<QueueItem>([new QueueItem("a")]);
  for (let i = 0; i < 200; i++) queue.push(new QueueItem(`b${i}`));
  const first = queue.shift();
  if (!first || first.name !== "a") return "shift";
  queue.unshift(first);
  if (queue.length !== 201) return `length ${queue.length}`;
  let seen = 0;
  for (const item of queue) {
    seen++;
    if (item.name === "a" || item.name === "b7") queue.shift();
  }
  if (seen !== 201) return `iterated ${seen}`;
  // Past the compaction of the removed slots.
  for (let i = 0; i < 150; i++) queue.shift();
  const next = queue.peek();
  if (!next || next.name !== "b151") return `peek ${next ? next.name : "none"}`;
  if (queue.findIndex((item) => item.name === "b199") !== 48)
    return "findIndex";
  if (queue.filter((item) => item.name !== "b160").length !== 48)
    return "filter";
  const last = queue.last();
  if (!last || last.name !== "b199") return "last";
  queue.clear();
  if (queue.shift() !== undefined || queue.peek() !== undefined) return "empty";
  return "";
}
