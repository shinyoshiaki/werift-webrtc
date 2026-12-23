import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { OfferedPsks } from "../../../src/handshake/extensions/preSharedKey";

/**
 * ClientHello pre_shared_key codec (RFC 8446 §4.2.11): for random identities
 * and binders,
 * - decoding the encoding returns the same value, and `bindersLength` is the
 *   length of the trailing binders list (what a binder does not cover);
 * - a cut, extended or byte-flipped encoding either throws or decodes to a
 *   value whose encoding is that same input (nothing is silently ignored).
 *
 * CI runs `WERIFT_DTLS_PRE_SHARED_KEY_SEEDS` (default 100) seeds from
 * `WERIFT_DTLS_PRE_SHARED_KEY_SEED` (default 1), `_STEPS` (default 20)
 * mutations each.
 */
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
});
