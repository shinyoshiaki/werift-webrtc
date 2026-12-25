import { describe, expect, test } from "vitest";
import { crc32c, getBit, uint32Add } from "../../../../common/src";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import {
  ProtectionProfileAeadAes128Gcm,
  ProtectionProfileAes128CmHmacSha1_80,
  RtpHeader,
  RtpPacket,
  SrtpAuthenticationError,
  SrtpReplayWindow,
  SrtpSession,
} from "../../../src";
import {
  BigIntReplayWindow,
  crc32cByBit,
  getBitByString,
  uint32AddByBigInt,
} from "./oracle";

/**
 * Per-packet helpers against the implementations they replaced
 * (`oracle.ts`): `getBit`, `uint32Add` and `crc32c` return the same values,
 * `SrtpReplayWindow` accepts and rejects the same indexes for random window
 * sizes and jumps, and `SrtpSession.decryptPacket` gives the packet that
 * `RtpPacket.deSerialize(decrypt(...))` gives, for both profiles, with
 * CSRCs, header extensions and padding. A changed octet is never accepted.
 *
 * CI runs `WERIFT_RTP_PACKET_ORACLE_SEEDS` (default 60) seeds from
 * `WERIFT_RTP_PACKET_ORACLE_SEED` (default 1),
 * `WERIFT_RTP_PACKET_ORACLE_STEPS` (default 80) operations each. A failing
 * title prints the replay environment.
 */

const bytes = (random: SeededRandom, n: number) =>
  Buffer.from(Array.from({ length: n }, () => random.int(0, 256)));

const uint32 = (random: SeededRandom) =>
  random.chance(0.3)
    ? 0xffffffff - random.int(0, 3)
    : random.int(0, 0x10000) * 0x10000 + random.int(0, 0x10000);

function createSessions(random: SeededRandom) {
  const profile = random.chance(0.5)
    ? ProtectionProfileAeadAes128Gcm
    : ProtectionProfileAes128CmHmacSha1_80;
  const saltLength = profile === ProtectionProfileAeadAes128Gcm ? 12 : 14;
  const [keyA, saltA] = [bytes(random, 16), bytes(random, saltLength)];
  const [keyB, saltB] = [bytes(random, 16), bytes(random, saltLength)];
  const session = (local: Buffer[], remote: Buffer[]) =>
    new SrtpSession({
      profile,
      keys: {
        localMasterKey: local[0],
        localMasterSalt: local[1],
        remoteMasterKey: remote[0],
        remoteMasterSalt: remote[1],
      },
    });
  return {
    sender: session([keyA, saltA], [keyB, saltB]),
    // 同じ鍵の受信側を 2 つ作り、別々の経路で復号する
    direct: session([keyB, saltB], [keyA, saltA]),
    reparsed: session([keyB, saltB], [keyA, saltA]),
  };
}

function randomPacket(random: SeededRandom, sequenceNumber: number) {
  const paddingSize = random.chance(0.3) ? random.int(1, 20) : 0;
  const header = new RtpHeader({
    marker: random.chance(0.5),
    padding: paddingSize > 0,
    payloadType: random.int(0, 128),
    sequenceNumber,
    timestamp: uint32(random),
    ssrc: 1234,
    csrc: Array.from({ length: random.int(0, 4) }, () => uint32(random)),
    extensions: Array.from({ length: random.int(0, 3) }, (_, i) => ({
      id: i + 1,
      payload: bytes(random, random.int(1, 17)),
    })),
  });
  const payload = bytes(random, random.int(0, 60));
  const padding = Buffer.alloc(paddingSize);
  if (paddingSize > 0) padding[paddingSize - 1] = paddingSize;
  return { header, body: Buffer.concat([payload, padding]), payload };
}

describe(
  "per-packet helpers against the replaced implementations (property)",
  propertyOptions(),
  () => {
    const { cases, title, steps, seedSelected } = propertySeeds(
      "WERIFT_RTP_PACKET_ORACLE",
      { seeds: 60, steps: 80 },
    );
    const coverage = { padded: 0, extended: 0, rejected: 0, jumps: 0, late: 0 };

    test("getBit equals the string implementation for every octet and range", () => {
      // Arrange
      const ranges = Array.from({ length: 8 }, (_, start) =>
        Array.from({ length: 9 - start }, (_, i) => [start, i + 1]),
      ).flat();

      for (let octet = 0; octet < 256; octet++) {
        for (const [start, length] of ranges) {
          // Act / Assert: 終端を 1 ビット超える範囲も含めて旧実装と一致する
          expect(getBit(octet, start, length)).toBe(
            getBitByString(octet, start, length),
          );
        }
      }
      // Assert: 範囲外の読み出し（undefined）と 1 オクテットを超える値は例外のまま
      expect(() => getBit(Buffer.alloc(1)[1], 0)).toThrow();
      expect(() => getBit(256, 0)).toThrow();
    });

    test.each(cases)(
      title(
        "uint32Add and crc32c equal the BigInt and bitwise implementations",
      ),
      ({ seed }) => {
        // Arrange
        const random = seededRandom(seed);
        for (let i = 0; i < steps; i++) {
          const a = uint32(random);
          const b = random.chance(0.5) ? uint32(random) : -uint32(random);
          const input = bytes(random, random.int(0, 80));
          const crcSeed = random.chance(0.5) ? 0 : uint32(random);

          // Act / Assert: 負の加算と、16 バイトの境界をまたぐ長さで一致する
          expect(uint32Add(a, b)).toBe(uint32AddByBigInt(a, b));
          expect(crc32c(input, crcSeed)).toBe(crc32cByBit(input, crcSeed));
        }
      },
    );

    test.each(cases)(
      title("SrtpReplayWindow accepts the indexes the BigInt window accepts"),
      ({ seed }) => {
        // Arrange: 32 の倍数でない大きさと、ROC をまたぐ大きな index を含める
        const random = seededRandom(seed);
        const size = random.pick([1, 31, 64, 100, 1024]);
        const window = new SrtpReplayWindow(size);
        const oracle = new BigIntReplayWindow(size);
        let highest = random.chance(0.5) ? 0 : 0xffff_ffff_0000;

        for (let i = 0; i < steps * 4; i++) {
          const jump = random.chance(0.1);
          if (jump) coverage.jumps++;
          const index = Math.max(
            0,
            random.chance(0.5)
              ? highest + random.int(0, jump ? size * 3 : 4)
              : highest - random.int(0, jump ? size + 40 : 8),
          );

          // Act: 認証済みとして受け入れるのは check が通ったものだけ
          const accepted = window.check(index);

          // Assert
          expect(accepted).toBe(oracle.check(index));
          if (index < highest && accepted) coverage.late++;
          if (!accepted) continue;
          window.accept(index);
          oracle.accept(index);
          highest = Math.max(highest, index);
        }
      },
    );

    test.each(cases)(
      title(
        "decryptPacket equals deSerialize(decrypt) and rejects changed packets",
      ),
      ({ seed }) => {
        // Arrange
        const random = seededRandom(seed);
        const { sender, direct, reparsed } = createSessions(random);

        for (let i = 0; i < Math.ceil(steps / 8); i++) {
          const { header, body, payload } = randomPacket(random, 65530 + i);
          header.sequenceNumber &= 0xffff;
          const encrypted = sender.encrypt(body, header);

          // Act: 1 オクテット変えたパケット
          const changed = Buffer.from(encrypted);
          changed[random.int(12, changed.length)] ^= 1 << random.int(0, 8);

          // Assert: 認証エラーになり、その後の正しいパケットは受け取れる
          expect(() => direct.decryptPacket(changed)).toThrow(
            SrtpAuthenticationError,
          );
          coverage.rejected++;

          // Act
          const packet = direct.decryptPacket(encrypted);
          const expected = RtpPacket.deSerialize(reparsed.decrypt(encrypted));

          // Assert: ヘッダーの全フィールドと payload が一致する
          expect(packet).toEqual(expected);
          expect(packet.payload.equals(payload)).toBe(true);
          if (header.padding) coverage.padded++;
          if (header.extensions.length > 0) coverage.extended++;
        }
      },
    );

    test.skipIf(seedSelected)("the seeds exercised every kind of input", () => {
      // Assert: padding・拡張・改ざん・大きな飛び・遅着のどれも実際に生成された
      for (const count of Object.values(coverage)) {
        expect(count).toBeGreaterThan(0);
      }
    });
  },
);
