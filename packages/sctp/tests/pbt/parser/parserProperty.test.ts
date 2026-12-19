import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import {
  CHUNK_BY_TYPE,
  type Chunk,
  DataChunk,
  ForwardTsnChunk,
  parsePacket,
  SackChunk,
  SCTP_COMMON_HEADER_SIZE,
} from "../../../src/chunk";
import { crc32c } from "../../../src/imports/commonSansIo";
import { createMockSctp, disposeMockSctp } from "../../utils";
import { buildValidPacket, mutatePacket } from "./generator";

/**
 * SCTP packet parser differential property: the optimized `parsePacket`
 * agrees with the reference body-slicing parser (the earlier implementation,
 * with termination and chunk-bounds guards) on valid packets and on packets
 * mutated by the seeds (chunk lengths including 0 / too short / too long,
 * SACK gap and duplicate counts, truncation, trailing bytes; checksum
 * recomputed). Both accept with the same chunks or both reject, the parser
 * always terminates with a bounded number of iterations, and no parsed chunk
 * reads outside its declared `[pos, pos + chunkLength)` span.
 *
 * CI runs `WERIFT_SCTP_PARSER_SEEDS` (default 100) seeds from
 * `WERIFT_SCTP_PARSER_SEED` (default 1), `WERIFT_SCTP_PARSER_STEPS`
 * (default 30) mutations each. A failing title prints the replay environment.
 */

const padL = (n: number) => (4 - (n % 4)) % 4;

/** Reference parser: the old body-slicing decodePacket with safe bounds. */
function referenceParsePacket(data: Buffer): [number, number, number, Chunk[]] {
  if (data.length < SCTP_COMMON_HEADER_SIZE) {
    throw new Error("SCTP packet length is less than 12 bytes");
  }
  const sourcePort = data.readUInt16BE(0);
  const destinationPort = data.readUInt16BE(2);
  const verificationTag = data.readUInt32BE(4);
  const checkSum = data.readUInt32LE(8);
  const expect = crc32c(
    Buffer.concat([
      data.subarray(0, 8),
      Buffer.alloc(4),
      data.subarray(SCTP_COMMON_HEADER_SIZE),
    ]),
  );
  if (checkSum !== expect) throw new Error("SCTP packet has invalid checksum");

  const chunks: Chunk[] = [];
  let pos = SCTP_COMMON_HEADER_SIZE;
  let iterations = 0;
  while (pos + 4 <= data.length) {
    if (++iterations > data.length) {
      throw new Error("SCTP chunk length does not advance");
    }
    const chunkType = data.readUInt8(pos);
    const chunkFlags = data.readUInt8(pos + 1);
    const chunkLength = data.readUInt16BE(pos + 2);
    if (chunkLength < 4) throw new Error("SCTP chunk length is less than 4");
    if (pos + chunkLength > data.length) {
      throw new Error("SCTP chunk length exceeds packet");
    }
    const chunkBody = data.subarray(pos + 4, pos + chunkLength);
    const ChunkClass = CHUNK_BY_TYPE[chunkType.toString()];
    if (!ChunkClass) throw new Error("unknown");
    chunks.push(new ChunkClass(chunkFlags, chunkBody));
    pos += chunkLength + padL(chunkLength);
  }
  return [sourcePort, destinationPort, verificationTag, chunks];
}

const signature = (chunks: readonly Chunk[]) =>
  chunks.map((chunk) => {
    if (chunk instanceof DataChunk) {
      return `DATA ${chunk.flags} ${chunk.tsn} ${chunk.streamId} ${chunk.streamSeqNum} ${chunk.protocol} ${chunk.userData.toString("hex")}`;
    }
    if (chunk instanceof SackChunk) {
      return `SACK ${chunk.flags} ${chunk.cumulativeTsn} ${chunk.advertisedRwnd} ${JSON.stringify(chunk.gaps)} ${JSON.stringify(chunk.duplicates)}`;
    }
    if (chunk instanceof ForwardTsnChunk) {
      return `FWD ${chunk.flags} ${chunk.cumulativeTsn} ${JSON.stringify(chunk.streams)}`;
    }
    return `${chunk.type} ${chunk.flags} ${chunk.bytes.toString("hex")}`;
  });

const outcome = (parse: () => [number, number, number, Chunk[]]) => {
  try {
    const value = parse();
    return { threw: false as const, value };
  } catch {
    return { threw: true as const };
  }
};

/** Assert parsed chunks only read inside their declared chunk bodies. */
function expectInBoundsParsed(packet: Buffer, chunks: readonly Chunk[]) {
  let at = SCTP_COMMON_HEADER_SIZE;
  let index = 0;
  while (at + 4 <= packet.length) {
    const declared = packet.readUInt16BE(at + 2);
    const chunk = chunks[index++];
    if (!chunk) break;
    if (chunk instanceof DataChunk) {
      expect(chunk.userData.length).toBe(declared - 16);
    } else if (chunk instanceof SackChunk) {
      expect(
        16 + 4 * (chunk.gaps.length + chunk.duplicates.length),
      ).toBeLessThanOrEqual(declared);
    } else if (chunk.body) {
      expect(chunk.body.length).toBeLessThanOrEqual(declared - 4);
    }
    at += declared + padL(declared);
  }
  expect(index).toBe(chunks.length);
}

describe(
  "SCTP parser differential property (optimized vs. body-slicing reference)",
  propertyOptions(),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_SCTP_PARSER",
      { seeds: 100, steps: 30 },
    );
    const coverage = {
      mutations: new Set<string>(),
      acceptedMutations: 0,
      rejectedMutations: 0,
      invalidFed: 0,
    };

    test.each(cases)(
      title(
        "agrees with the reference parser, terminates and rejects invalid packets without unhandled rejections",
      ),
      async ({ seed }) => {
        // Arrange: 有効なパケットを乱数で生成し、境界変異と不正 CRC を SCTP にも入れる
        const random: SeededRandom = seededRandom(seed);
        const { sctp, transport } = createMockSctp();
        const unhandled: unknown[] = [];
        const onUnhandled = (error: unknown) => unhandled.push(error);
        process.on("unhandledRejection", onUnhandled);
        try {
          for (let step = 0; step < steps; step++) {
            const valid = buildValidPacket(random);
            const at = `${replay(seed)} step=${step}`;

            // Act: 変異前の有効パケットと変異後のパケットを新旧で解析する
            const pristineOld = outcome(() =>
              referenceParsePacket(valid.packet),
            );
            const pristineNew = outcome(() => parsePacket(valid.packet));
            expect(pristineNew.threw, `${at} pristine`).toBe(false);
            expect(pristineOld.threw, `${at} pristine old`).toBe(false);
            if (!pristineNew.threw && !pristineOld.threw) {
              expect(signature(pristineNew.value[3]), `${at} pristine`).toEqual(
                signature(pristineOld.value[3]),
              );
            }
            if (step === 0) {
              // Act: チェックサムを壊したパケットを SCTP の受信経路へ渡す
              const badChecksum = Buffer.from(valid.packet);
              badChecksum.writeUInt32LE(
                (badChecksum.readUInt32LE(8) ^ 1) >>> 0,
                0 + 8,
              );
              transport.onData?.(badChecksum);
              coverage.invalidFed++;
            }

            const { packet, mutation } = mutatePacket(random, valid);
            coverage.mutations.add(mutation);
            const old = outcome(() => referenceParsePacket(packet));
            const current = outcome(() => parsePacket(packet));

            // Assert: 新旧で受理/拒否が一致し、受理時は同じチャンク列になる
            expect(current.threw, `${at} ${mutation}`).toBe(old.threw);
            if (
              mutation === "truncate" &&
              packet.length < SCTP_COMMON_HEADER_SIZE
            ) {
              expect(current.threw, `${at} ${mutation}`).toBe(true);
            }
            if (!current.threw && !old.threw) {
              coverage.acceptedMutations++;
              expect(signature(current.value[3]), `${at} ${mutation}`).toEqual(
                signature(old.value[3]),
              );
              // Assert: 解析結果は宣言長の外を読まず、チャンク数も有界
              expectInBoundsParsed(packet, current.value[3]);
              expect(current.value[3].length).toBeLessThanOrEqual(
                Math.ceil(packet.length / 4),
              );
            } else {
              coverage.rejectedMutations++;
              // Act: 不正なパケットを SCTP の onData に入れる
              transport.onData?.(packet);
              coverage.invalidFed++;
            }
          }
          await new Promise((resolve) => setImmediate(resolve));
          // Assert: 不正パケットの parse rejection は catch され、未処理 rejection にならない
          expect(unhandled).toEqual([]);
        } finally {
          process.off("unhandledRejection", onUnhandled);
          await disposeMockSctp(sctp);
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds exercise every mutation kind, both outcomes and invalid SCTP receives",
      () => {
        // Assert: 既定シードで受理・拒否の両方と全変異種別が起きている
        expect(coverage.mutations.size).toBe(5);
        expect(coverage.acceptedMutations).toBeGreaterThan(0);
        expect(coverage.rejectedMutations).toBeGreaterThan(0);
        expect(coverage.invalidFed).toBeGreaterThan(0);
      },
    );
  },
);
