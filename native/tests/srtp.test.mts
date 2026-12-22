// The arguments of `srtpNew`, checked before any key is derived. The packets
// are compared with Node.js in rust/tests (smoke/srtp_vectors.txt).

import { afterEach, describe, expect, test, vi } from "vitest";
import * as facade from "../entry.mts";

const LENGTHS = { 1: { key: 16, salt: 14 }, 7: { key: 16, salt: 12 } };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("srtpNew", () => {
  test.each([1, 7] as const)(
    "profile %i takes only master keys and salts of its length",
    (profile) => {
      // Arrange: 鍵導出は host の代わりに 0 を返す
      vi.stubGlobal("hostCrypto", () => 16);
      vi.stubGlobal("hostCryptoRead", () => 0);
      const { key, salt } = LENGTHS[profile];
      const valid = [key, salt, key, salt];
      for (let argument = 0; argument < 4; argument++) {
        for (let length = 0; length <= 33; length++) {
          const lengths = valid.with(argument, length);
          const [localKey, localSalt, remoteKey, remoteSalt] = lengths.map(
            (size) => Buffer.alloc(size, 1),
          );
          // Act
          const id = facade.srtpNew(
            profile,
            localKey,
            localSalt,
            remoteKey,
            remoteSalt,
          );
          // Assert: 長さが合うときだけ ID が返り、違えば理由が残る
          const what = lengths.join("/");
          if (length === valid[argument]) {
            expect(id, what).toBeGreaterThan(0);
            facade.srtpFree(id);
          } else {
            expect(id, what).toBe(0);
            expect(facade.nativeLastError()).toBe(
              "invalid SRTP master key or salt length",
            );
          }
        }
      }
    },
  );
});
