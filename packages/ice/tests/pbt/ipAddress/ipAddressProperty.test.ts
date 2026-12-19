import { isIPv4 as nodeIsIPv4, isIPv6 as nodeIsIPv6 } from "node:net";
import { describe, expect, test } from "vitest";
import { isIPv4, isIPv6 } from "../../../../common/src/ip";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";

/**
 * Pure `isIPv4` / `isIPv6` match `node:net` for generated address strings
 * (IPv4 octets with leading zeros / out-of-range, IPv6 `::` compression, IPv4
 * embedding, zone IDs, case, truncation and stray characters).
 *
 * CI runs `WERIFT_ICE_IP_ADDRESS_SEEDS` (default 20) seeds of
 * `WERIFT_ICE_IP_ADDRESS_STEPS` (default 100) strings from
 * `WERIFT_ICE_IP_ADDRESS_SEED` (default 1). A failing title prints the replay
 * environment.
 */
describe("ip address detection", propertyOptions(), () => {
  const { cases, steps, replay, title, seedSelected } = propertySeeds(
    "WERIFT_ICE_IP_ADDRESS",
    { seeds: 20, steps: 100 },
  );
  const exercised = { v4: 0, v6: 0, invalid: 0 };

  const randomOctet = (random: ReturnType<typeof seededRandom>) => {
    const value = random.pick([0, 1, 9, 10, 99, 199, 249, 250, 254, 255, 256]);
    return random.chance(0.15)
      ? `${random.int(0, 2) ? "0" : "00"}${value}`
      : String(value);
  };
  const randomIpv4 = (random: ReturnType<typeof seededRandom>) =>
    [0, 1, 2, 3].map(() => randomOctet(random)).join(".");

  const randomHextet = (random: ReturnType<typeof seededRandom>) => {
    const raw = random
      .int(0, 0x10000)
      .toString(16)
      .slice(0, random.int(1, 5) + 1);
    return random.chance(0.2) ? raw.toUpperCase() : raw;
  };
  const randomIpv6 = (random: ReturnType<typeof seededRandom>) => {
    const mode = random.int(0, 4);
    const parts = Array.from({ length: random.int(2, 8) }, () =>
      randomHextet(random),
    );
    if (mode === 0) return parts.join(":");
    if (mode === 1) return `::${parts.join(":")}`;
    if (mode === 2) return `${parts.join(":")}::`;
    if (mode === 3) {
      return `${parts.slice(0, 2).join(":")}::${parts.slice(2).join(":")}`;
    }
    return `::ffff:${randomIpv4(random)}`;
  };

  test.each(cases)(title("pure IP checks match node:net"), ({ seed }) => {
    // Arrange: seed から IPv4 / IPv6 とその変形・でたらめな文字列を作る
    const random = seededRandom(seed);
    for (let step = 0; step < steps; step++) {
      const base = random.chance(0.5) ? randomIpv4(random) : randomIpv6(random);
      let address = base;
      if (random.chance(0.14)) {
        address = `${base}%${random.pick(["eth0", "1", "", "a b", "wlan0"])}`;
      } else if (random.chance(0.13)) {
        address = base.slice(0, random.int(0, base.length));
      } else if (random.chance(0.12)) {
        address = `${base}${random.pick([":", ".", " ", "x"])}`;
      }
      if (random.chance(0.05)) {
        address = random.pick(["", ":", ":::", "example.com", "1.2.3.4.5"]);
      }

      // Act: 純粋な判定と node:net の判定を実行する
      const v4 = isIPv4(address);
      const v6 = isIPv6(address);

      // Assert: 両方とも node:net と同じ結果になり、IPv4 と IPv6 は排他になる
      expect(v4, `${replay(seed)} ${JSON.stringify(address)}`).toBe(
        nodeIsIPv4(address),
      );
      expect(v6, `${replay(seed)} ${JSON.stringify(address)}`).toBe(
        nodeIsIPv6(address),
      );
      expect(v4 && v6).toBe(false);
      if (v4) exercised.v4++;
      else if (v6) exercised.v6++;
      else exercised.invalid++;
    }
  });

  test.skipIf(seedSelected)(
    "the seeds exercised IPv4, IPv6 and invalid strings",
    () => {
      // Assert: 真・偽のどちらの分岐も生成器で到達している
      expect(exercised.v4).toBeGreaterThan(0);
      expect(exercised.v6).toBeGreaterThan(0);
      expect(exercised.invalid).toBeGreaterThan(0);
    },
  );
});
