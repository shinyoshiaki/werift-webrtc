import { describe, expect, test } from "vitest";

import { seededRandom } from "../../pbt/src";
import {
  AbortChunk,
  type Chunk,
  CookieAckChunk,
  CookieEchoChunk,
  DataChunk,
  ForwardTsnChunk,
  HeartbeatChunk,
  InitChunk,
  parsePacket,
  ReconfigChunk,
  SackChunk,
  serializePacket,
  ShutdownChunk,
} from "../src/chunk";
import { crc32c } from "../src/imports/commonSansIo";
import { legacyChunkBytes, legacySerializePacket } from "./utils";

/** Arrange: 乱数で中身を決めたさまざまな種別のチャンク。 */
function randomChunk(random: ReturnType<typeof seededRandom>): Chunk {
  const bytes = (n: number) =>
    Buffer.from(Array.from({ length: n }, () => random.int(0, 256)));
  switch (random.int(0, 9)) {
    case 0: {
      const chunk = new DataChunk(random.int(0, 16), undefined);
      chunk.tsn = random.int(0, 0x100000000);
      chunk.streamId = random.int(0, 0x10000);
      chunk.streamSeqNum = random.int(0, 0x10000);
      chunk.protocol = random.int(0, 0x100000000);
      chunk.userData = bytes(random.int(0, 40));
      return chunk;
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
      return chunk;
    }
    case 2: {
      const chunk = new ForwardTsnChunk(0, undefined);
      chunk.cumulativeTsn = random.int(0, 0x100000000);
      chunk.streams = Array.from({ length: random.int(0, 3) }, () => [
        random.int(0, 0x10000),
        random.int(0, 0x10000),
      ]);
      return chunk;
    }
    case 3: {
      const chunk = new CookieEchoChunk();
      chunk.body = bytes(random.int(0, 60));
      return chunk;
    }
    case 4:
      return new CookieAckChunk();
    case 5: {
      const chunk = new HeartbeatChunk();
      chunk.params = [[1, bytes(1 + random.int(0, 20))]];
      return chunk;
    }
    case 6: {
      const chunk = new ShutdownChunk(0, undefined);
      chunk.cumulativeTsn = random.int(0, 0x100000000);
      return chunk;
    }
    case 7: {
      const chunk = new ReconfigChunk();
      chunk.params = [[13, bytes(12 + 2 * random.int(0, 3))]];
      return chunk;
    }
    default: {
      const chunk = random.chance(0.5) ? new AbortChunk() : new InitChunk();
      if (chunk instanceof InitChunk) {
        chunk.initiateTag = random.int(0, 0x100000000);
        chunk.advertisedRwnd = random.int(0, 0x100000000);
        chunk.outboundStreams = random.int(0, 0x10000);
        chunk.inboundStreams = random.int(0, 0x10000);
        chunk.initialTsn = random.int(0, 0x100000000);
      }
      return chunk;
    }
  }
}

describe("serializePacket", () => {
  test.each(
    Array.from({ length: 200 }, (_, i) => ({ seed: i + 1 })),
  )("1 チャンクの出力は変更前の実装と同じバイト列になる: seed $seed", ({
    seed,
  }) => {
    // Arrange: 乱数のポート・検証タグ・チャンク
    const random = seededRandom(seed);
    const sourcePort = random.int(0, 0x10000);
    const destinationPort = random.int(0, 0x10000);
    const tag = random.int(0, 0x100000000);
    const chunk = randomChunk(random);

    // Act: 新旧の実装で直列化する
    const actual = serializePacket(sourcePort, destinationPort, tag, chunk);
    const expected = legacySerializePacket(
      sourcePort,
      destinationPort,
      tag,
      chunk,
    );

    // Assert: バイト列が一致する（配列で 1 つ渡しても同じ）
    expect(actual).toEqual(expected);
    expect(serializePacket(sourcePort, destinationPort, tag, [chunk])).toEqual(
      expected,
    );
  });

  test.each([0, 1, 2, 3, 4, 5, 13])(
    "DATA と汎用チャンクのエンコードは変更前と同じ（ペイロード %i バイト）",
    (length) => {
      // Arrange: パディングの有無が変わる長さのペイロード
      const payload = Buffer.from(
        Array.from({ length }, (_, i) => (i * 7 + 1) & 0xff),
      );
      const data = new DataChunk(3, undefined);
      data.tsn = 0x01020304;
      data.streamId = 5;
      data.streamSeqNum = 6;
      data.protocol = 51;
      data.userData = payload;
      const echo = new CookieEchoChunk(0, payload);
      const dataBody = Buffer.concat([
        Buffer.from([1, 2, 3, 4, 0, 5, 0, 6, 0, 0, 0, 51]),
        payload,
      ]);

      // Act: チャンクを直列化する
      const dataBytes = data.bytes;
      const echoBytes = echo.bytes;

      // Assert: ヘッダー・本体・ゼロ埋めのパディングが変更前と同じ
      expect(dataBytes).toEqual(legacyChunkBytes(0, 3, dataBody));
      expect(echoBytes).toEqual(legacyChunkBytes(10, 0, payload));
    },
  );

  test.each(
    Array.from({ length: 50 }, (_, i) => ({ seed: i + 1 })),
  )("byteLength と writeTo は bytes と同じバイト列を書き出す: seed $seed", ({
    seed,
  }) => {
    // Arrange: 乱数の種別のチャンク
    const random = seededRandom(seed);
    const chunk = randomChunk(random);
    const expected = chunk.bytes;

    // Act: byteLength で確保したバッファへ writeTo で書き込む
    const actual = Buffer.alloc(chunk.byteLength);
    const written = chunk.writeTo(actual, 0);

    // Assert: 長さと内容が bytes と一致する
    expect(chunk.byteLength).toBe(expected.length);
    expect(written).toBe(expected.length);
    expect(actual).toEqual(expected);
  });

  test.each(
    Array.from({ length: 100 }, (_, i) => ({ seed: i + 1 })),
  )("複数チャンクは parsePacket で同じチャンク列に戻り、CRC32c が正しい: seed $seed", ({
    seed,
  }) => {
    // Arrange: INIT 以外の 2〜6 個のチャンク
    const random = seededRandom(seed);
    const chunks: Chunk[] = [];
    const count = 2 + random.int(0, 5);
    while (chunks.length < count) {
      const chunk = randomChunk(random);
      if (!(chunk instanceof InitChunk)) chunks.push(chunk);
    }
    const tag = random.int(0, 0x100000000);

    // Act: 1 パケットに直列化して読み戻す
    const packet = serializePacket(5000, 5001, tag, chunks);
    const before = Buffer.from(packet);
    const [sourcePort, destinationPort, verificationTag, parsed] =
      parsePacket(packet);

    // Assert: ヘッダーとチャンク列が戻り、チェックサムは欄を 0 にした CRC32c
    expect([sourcePort, destinationPort, verificationTag]).toEqual([
      5000,
      5001,
      tag,
    ]);
    expect(parsed.map((chunk) => [chunk.type, chunk.bytes])).toEqual(
      chunks.map((chunk) => [chunk.type, chunk.bytes]),
    );
    const zeroed = Buffer.from(packet);
    zeroed.writeUInt32LE(0, 8);
    expect(packet.readUInt32LE(8)).toBe(crc32c(zeroed));
    expect(packet.length).toBe(
      12 + chunks.reduce((sum, chunk) => sum + chunk.bytes.length, 0),
    );
    // Assert: 検証は入力バッファを書き換えない
    expect(packet).toEqual(before);
  });
});
