import type { SeededRandom } from "../../../../pbt/src";
import {
  AbortChunk,
  type Chunk,
  CookieAckChunk,
  CookieEchoChunk,
  DataChunk,
  ForwardTsnChunk,
  HeartbeatChunk,
  InitChunk,
  ReconfigChunk,
  SackChunk,
  ShutdownChunk,
  serializePacket,
} from "../../../src/chunk";
import { crc32c } from "../../../src/imports/commonSansIo";

export type ParsedPacketMutation =
  | "length"
  | "payload-truncate"
  | "truncate"
  | "zero-length"
  | "trailing";

/** A packet and the byte offsets of the chunk headers it was serialized from. */
export type ValidPacket = {
  packet: Buffer;
  chunkOffsets: number[];
};

const bytes = (random: SeededRandom, n: number) =>
  Buffer.from(Array.from({ length: n }, () => random.int(0, 256)));

/** Arrange: one random valid packet with 1–4 chunks and its chunk offsets. */
export function buildValidPacket(random: SeededRandom): ValidPacket {
  const chunks: Chunk[] = [];
  const count = random.int(1, 4);
  for (let i = 0; i < count; i++) {
    switch (random.int(0, 8)) {
      case 0: {
        const chunk = new DataChunk(random.int(0, 16), undefined);
        chunk.tsn = random.int(0, 0x100000000);
        chunk.streamId = random.int(0, 0x10000);
        chunk.streamSeqNum = random.int(0, 0x10000);
        chunk.protocol = random.int(0, 0x100000000);
        chunk.userData = bytes(random, random.int(0, 80));
        chunks.push(chunk);
        break;
      }
      case 1: {
        const chunk = new SackChunk(0, undefined);
        chunk.cumulativeTsn = random.int(0, 0x100000000);
        chunk.advertisedRwnd = random.int(0, 0x100000000);
        chunk.gaps = Array.from({ length: random.int(0, 4) }, () => [
          random.int(0, 0x10000),
          random.int(0, 0x10000),
        ]);
        chunk.duplicates = Array.from({ length: random.int(0, 3) }, () =>
          random.int(0, 0x100000000),
        );
        chunks.push(chunk);
        break;
      }
      case 2: {
        const chunk = new ForwardTsnChunk(0, undefined);
        chunk.cumulativeTsn = random.int(0, 0x100000000);
        chunk.streams = Array.from({ length: random.int(0, 3) }, () => [
          random.int(0, 0x10000),
          random.int(0, 0x10000),
        ]);
        chunks.push(chunk);
        break;
      }
      case 3: {
        const chunk = new CookieEchoChunk();
        chunk.body = bytes(random, random.int(0, 50));
        chunks.push(chunk);
        break;
      }
      case 4:
        chunks.push(new CookieAckChunk());
        break;
      case 5: {
        const chunk = new HeartbeatChunk();
        chunk.params = [[1, bytes(random, 1 + random.int(0, 24))]];
        chunks.push(chunk);
        break;
      }
      case 6: {
        const chunk = new ShutdownChunk(0, undefined);
        chunk.cumulativeTsn = random.int(0, 0x100000000);
        chunks.push(chunk);
        break;
      }
      case 7: {
        const chunk = new ReconfigChunk();
        chunk.params = [[13, bytes(random, 12 + 2 * random.int(0, 4))]];
        chunks.push(chunk);
        break;
      }
      default:
        chunks.push(random.chance(0.5) ? new AbortChunk() : new InitChunk());
    }
  }
  const chunkOffsets: number[] = [];
  let offset = 12;
  for (const chunk of chunks) {
    chunkOffsets.push(offset);
    offset += chunk.byteLength;
  }
  const packet = serializePacket(
    random.int(0, 0x10000),
    random.int(0, 0x10000),
    random.int(0, 0x100000000),
    chunks,
  );
  return { packet, chunkOffsets };
}

/** Replace the checksum with the CRC32c of the packet with a zero checksum. */
export function reseal(packet: Buffer): Buffer {
  const copy = Buffer.from(packet);
  if (copy.length >= 12) {
    copy.writeUInt32LE(0, 8);
    copy.writeUInt32LE(crc32c(copy), 8);
  }
  return copy;
}

const PAD4 = (n: number) => (4 - (n % 4)) % 4;

/**
 * Act: mutate `valid` in one of the parser edge cases the fast paths must
 * handle (chunk length, SACK entry count, truncation, zero length, trailing
 * bytes), then recompute the checksum so the parser reaches the chunk layer.
 */
export function mutatePacket(
  random: SeededRandom,
  valid: ValidPacket,
): { packet: Buffer; mutation: ParsedPacketMutation } {
  const mutation = random.pick([
    "length",
    "payload-truncate",
    "truncate",
    "zero-length",
    "trailing",
  ] as const);
  const packet = Buffer.from(valid.packet);
  const offset = random.pick(valid.chunkOffsets);
  if (mutation === "length") {
    const oldLength = packet.readUInt16BE(offset + 2);
    const nextLength = random.pick([
      0,
      1,
      2,
      3,
      4,
      Math.max(0, oldLength - 1),
      oldLength + 1,
      oldLength + 4,
      random.int(0, 2000),
    ]);
    packet.writeUInt16BE(nextLength & 0xffff, offset + 2);
    const padded = oldLength + PAD4(oldLength);
    let end = offset + Math.max(0, padded);
    while (end < packet.length) end++;
    return { packet: reseal(packet), mutation };
  }
  if (mutation === "zero-length") {
    packet.writeUInt16BE(0, offset + 2);
    return { packet: reseal(packet), mutation };
  }
  if (mutation === "payload-truncate") {
    // Shorten a SACK's declared body below its gap/duplicate entries when the
    // chosen chunk is a SACK, otherwise shorten a DATA/body chunk.
    if (packet[offset] === SackChunk.type) {
      const chunkLength = packet.readUInt16BE(offset + 2);
      if (chunkLength >= 16) {
        packet.writeUInt16BE(random.int(16, chunkLength), offset + 2);
      }
      packet.writeUInt16BE(random.pick([0, 1, 2, 10, 0xffff]), offset + 12);
      if (random.chance(0.5)) {
        packet.writeUInt16BE(random.pick([0, 1, 2, 10, 0xffff]), offset + 14);
      }
      return { packet: reseal(packet), mutation };
    }
    const chunkLength = packet.readUInt16BE(offset + 2);
    if (chunkLength > 4) {
      packet.writeUInt16BE(random.int(4, chunkLength), offset + 2);
    }
    return { packet: reseal(packet), mutation };
  }
  if (mutation === "truncate") {
    const cut = random.int(0, packet.length + 1);
    return { packet: reseal(packet.subarray(0, cut)), mutation };
  }
  const extra = bytes(random, random.int(1, 24));
  return { packet: reseal(Buffer.concat([packet, extra])), mutation };
}
