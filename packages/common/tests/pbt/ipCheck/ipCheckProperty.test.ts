/**
 * `isIPv4` / `isIPv6` give the result of Node.js for any text: addresses in
 * every form, and text that differs from one by a few characters.
 *
 * CI defaults: 50 seeds, 400 texts. Variables:
 * WERIFT_COMMON_IP_CHECK_SEED, _SEEDS, _STEPS.
 */
import { isIPv4 as nodeIsIPv4, isIPv6 as nodeIsIPv6 } from "node:net";
import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { isIPv4, isIPv6 } from "../../../src";
import { addressLike } from "./generator";

const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_COMMON_IP_CHECK",
  { seeds: 50, steps: 400 },
);
const covered = {
  ipv4: 0,
  fullIpv6: 0,
  compressedIpv6: 0,
  embeddedIpv4: 0,
  zone: 0,
  refused: 0,
};

describe("IP address check", propertyOptions(), () => {
  test.each(cases)(title("the result is that of Node.js"), ({ seed }) => {
    const random = seededRandom(seed);
    for (let step = 0; step < steps; step++) {
      // Arrange: アドレスか、それに近い文字列
      const text = addressLike(random);
      const v4 = nodeIsIPv4(text);
      const v6 = nodeIsIPv6(text);
      // Act: 文字の走査で判定する
      const actual = [isIPv4(text), isIPv6(text)];
      // Assert: Node.js の判定と一致する
      expect(actual, JSON.stringify(text)).toEqual([v4, v6]);
      if (v4) covered.ipv4++;
      if (v6 && !text.includes("::")) covered.fullIpv6++;
      if (v6 && text.includes("::")) covered.compressedIpv6++;
      if (v6 && /\.\d+(%|$)/.test(text)) covered.embeddedIpv4++;
      if (v6 && text.includes("%")) covered.zone++;
      if (!v4 && !v6) covered.refused++;
    }
  });

  test.skipIf(seedSelected)("every kind of address was drawn", () => {
    // Assert: 真になる各形式と偽になる文字列が、どれも全体の 1% 以上ある
    const least = (cases.length * steps) / 100;
    for (const [kind, count] of Object.entries(covered)) {
      expect(count, `${kind} ${JSON.stringify(covered)}`).toBeGreaterThan(
        least,
      );
    }
  });
});
