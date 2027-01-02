import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  OfferedPsks,
  parsePskKeyExchangeModes,
  parseSelectedPsk,
  selectedPskExtension,
} from "../../../src/handshake/extensions/preSharedKey";

/**
 * ClientHello pre_shared_key codec (RFC 8446 §4.2.11): for random identities
 * and binders,
 * - decoding the encoding returns the same value, and `bindersLength` is the
 *   length of the trailing binders list (what a binder does not cover);
 * - a cut, extended or byte-flipped encoding either throws or decodes to a
 *   value whose encoding is that same input (nothing is silently ignored);
 * - every rule of the RFC is checked by itself: a list that breaks only one
 *   ({@link MALFORMED}) is rejected with an error of this extension;
 * - psk_key_exchange_modes and selected_identity are accepted exactly when
 *   their length fits.
 *
 * CI runs `WERIFT_DTLS_PRE_SHARED_KEY_SEEDS` (default 100) seeds from
 * `WERIFT_DTLS_PRE_SHARED_KEY_SEED` (default 1), `_STEPS` (default 20)
 * mutations each.
 */
type Entry = { identity: Buffer; binder: Buffer };
type Bytes = (length: number) => Buffer;
const u16 = (value: number) => Buffer.from([value >> 8, value & 255]);
const vector = (...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u16(body.length), body]);
};
const identityOf = ({ identity }: Entry) =>
  Buffer.concat([vector(identity), Buffer.alloc(4)]);
const binderOf = ({ binder }: Entry) =>
  Buffer.concat([Buffer.from([binder.length]), binder]);
const encode = (identities: Buffer[], binders: Buffer[]) =>
  Buffer.concat([vector(...identities), vector(...binders)]);

/** Lists that are valid except for one rule; `entries` has 1..4 valid pairs. */
const MALFORMED: Record<string, (entries: Entry[], bytes: Bytes) => Buffer> = {
  empty: () => Buffer.alloc(0),
  "no identities and no binders": () => encode([], []),
  "no identities": (entries) => encode([], entries.map(binderOf)),
  "no binders": (entries) => encode(entries.map(identityOf), []),
  "no binders vector": (entries) => vector(...entries.map(identityOf)),
  "an empty identity": ([first, ...rest]) =>
    encode(
      [{ ...first, identity: Buffer.alloc(0) }, ...rest].map(identityOf),
      [first, ...rest].map(binderOf),
    ),
  "an identity past its vector": (entries) => {
    const identities = entries.map(identityOf);
    const last = identities[identities.length - 1];
    last.writeUInt16BE(last.readUInt16BE(0) + 1, 0);
    return encode(identities, entries.map(binderOf));
  },
  "one binder too many": (entries) =>
    encode(entries.map(identityOf), [...entries, entries[0]].map(binderOf)),
  "a binder under 32 bytes": ([first, ...rest], bytes) =>
    encode(
      [first, ...rest].map(identityOf),
      [{ ...first, binder: bytes(31) }, ...rest].map(binderOf),
    ),
  "trailing bytes": (entries, bytes) =>
    Buffer.concat([
      encode(entries.map(identityOf), entries.map(binderOf)),
      bytes(1),
    ]),
};

describe("pre_shared_key codec (property)", propertyOptions(), () => {
  const { cases, title, steps } = propertySeeds("WERIFT_DTLS_PRE_SHARED_KEY", {
    seeds: 100,
    steps: 20,
  });

  test.each(cases)(
    title("round-trips, and a mutated encoding throws or is canonical"),
    ({ seed }) => {
      // Arrange: 1..4 個の identity と binder
      const random = seededRandom(seed);
      const bytes = (length: number) =>
        Buffer.from(Array.from({ length }, () => random.int(0, 255)));
      const n = random.int(1, 4);
      const psks = new OfferedPsks(
        Array.from({ length: n }, () => ({
          identity: bytes(random.int(1, 40)),
          obfuscatedTicketAge: random.int(0, 0xffffffff),
        })),
        Array.from({ length: n }, () => bytes(random.int(32, 48))),
      );

      // Act: 直列化し、binder を除いた部分を切り出す
      const data = psks.serializeData();
      const truncated = data.subarray(0, data.length - psks.bindersLength);

      // Assert: 往復し、bindersLength は末尾の binders の長さと一致する
      expect(OfferedPsks.fromData(data)).toEqual(psks);
      expect(truncated.length).toBe(2 + truncated.readUInt16BE(0));

      for (let i = 0; i < steps; i++) {
        // Act: 切る・足す・1 byte 変える
        let mutated = Buffer.from(data);
        const kind = random.int(0, 2);
        if (kind === 0) {
          mutated = mutated.subarray(0, random.int(0, data.length - 1));
        } else if (kind === 1) {
          mutated = Buffer.concat([mutated, bytes(random.int(1, 4))]);
        } else {
          mutated[random.int(0, data.length - 1)] ^= random.int(1, 255);
        }
        let decoded: OfferedPsks | undefined;
        try {
          decoded = OfferedPsks.fromData(mutated);
        } catch {}

        // Assert: 切断・追加は必ず拒否し、受理した入力は再エンコードで一致する
        if (kind !== 2) expect(decoded).toBeUndefined();
        if (decoded) expect(decoded.serializeData()).toEqual(mutated);
      }
    },
  );

  test.each(cases)(
    title("a list that breaks one rule is rejected, and only then"),
    ({ seed }) => {
      // Arrange: 1..4 組の正しい identity と binder
      const random = seededRandom(seed);
      const bytes = (length: number) =>
        Buffer.from(Array.from({ length }, () => random.int(0, 256)));
      const entries = Array.from({ length: random.int(1, 5) }, () => ({
        identity: bytes(random.int(1, 40)),
        binder: bytes(random.int(32, 49)),
      }));

      // Act / Assert: 壊していない一覧は受理する
      const valid = encode(entries.map(identityOf), entries.map(binderOf));
      const decoded = OfferedPsks.fromData(valid);
      expect(decoded.identities.map(({ identity }) => identity)).toEqual(
        entries.map(({ identity }) => identity),
      );
      expect(decoded.binders).toEqual(entries.map(({ binder }) => binder));

      // Act / Assert: 規則を 1 つだけ破った一覧は、この拡張のエラーとして拒否する
      for (const [rule, malform] of Object.entries(MALFORMED)) {
        expect(
          () => OfferedPsks.fromData(malform(entries, bytes)),
          rule,
        ).toThrow(/^pre_shared_key: /);
      }

      // Act / Assert: psk_key_exchange_modes は、長さが合い 1 つ以上あるときだけ受理する
      const modes = bytes(random.int(0, 5));
      const claimed = random.int(0, 5);
      const data = Buffer.concat([Buffer.from([claimed]), modes]);
      if (claimed === modes.length && claimed > 0) {
        expect(parsePskKeyExchangeModes(data)).toEqual([...modes]);
      } else {
        expect(() => parsePskKeyExchangeModes(data)).toThrow();
      }
      expect(() => parsePskKeyExchangeModes(Buffer.alloc(0))).toThrow();

      // Act / Assert: selected_identity は 2 byte だけを受理し、往復する
      const index = random.int(0, 0x10000);
      expect(parseSelectedPsk(selectedPskExtension(index).data)).toBe(index);
      expect(() =>
        parseSelectedPsk(bytes(random.pick([0, 1, 3, 4]))),
      ).toThrow();
    },
  );
});
