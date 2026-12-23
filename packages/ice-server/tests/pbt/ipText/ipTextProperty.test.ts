/**
 * IP addresses between their text and wire forms: every text form of an
 * address gives its bytes, and the bytes give the text Node.js reports, since
 * addresses in messages are compared with addresses of sockets as text.
 *
 * CI defaults: 50 seeds, 100 addresses. Variables:
 * WERIFT_ICE_SERVER_IP_TEXT_SEED, _SEEDS, _STEPS.
 */
import { isIPv6, SocketAddress } from "node:net";
import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  bufferToIpAddress,
  canonicalIpAddress,
  ipAddressToBuffer,
} from "../../../src/stun/ip";
import { ipv6Words, spellIpv6, wordsToBytes, zeroRuns } from "./generator";

const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_ICE_SERVER_IP_TEXT",
  { seeds: 50, steps: 100 },
);
const covered = {
  firstRunShorter: 0,
  equalRuns: 0,
  mapped: 0,
  zone: 0,
  /** Zone IDs that `isIPv6` of Node.js refuses. */
  zoneNodeRefuses: 0,
};

const nodeText = (address: string) =>
  new SocketAddress({ address, family: "ipv6" }).address;

describe("IP address text", propertyOptions(), () => {
  test.each(cases)(
    title("every text form has the bytes and the text of Node.js"),
    ({ seed }) => {
      const random = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange: 0 の連続を多めに含むアドレスと、その表記の 1 つ
        const words = ipv6Words(random);
        const bytes = wordsToBytes(words);
        const spelled = spellIpv6(random, words);
        // Node.js の isIPv6 は `_` などを含む zone を拒否するので、`%` の前だけを見る
        expect(isIPv6(spelled.split("%")[0]), spelled).toBe(true);
        const expected = nodeText(words.map((w) => w.toString(16)).join(":"));
        // Act
        const parsed = ipAddressToBuffer(spelled);
        const text = bufferToIpAddress(bytes);
        const canonical = canonicalIpAddress(spelled);
        // Assert: どの表記も元のバイト列になり、文字列は Node.js の表記と一致する
        expect(parsed.toString("hex"), spelled).toBe(bytes.toString("hex"));
        expect(text).toBe(expected);
        // Assert: host の表記をそろえると、IPv4-mapped だけが IPv4 になる
        const mapped = bytes.subarray(0, 12).toString("hex");
        const isMapped = mapped === `${"0".repeat(20)}ffff`;
        expect(canonical, spelled).toBe(
          isMapped ? bytes.subarray(12).join(".") : expected,
        );
        const [first, second] = zeroRuns(words);
        if (second && first.length < second.length) covered.firstRunShorter++;
        if (second && first.length === second.length) covered.equalRuns++;
        if (isMapped) covered.mapped++;
        if (spelled.includes("%")) covered.zone++;
        if (!isIPv6(spelled)) covered.zoneNodeRefuses++;
      }
    },
  );

  test.each([
    // 2 か所の 0 の連続: 長い方、同じ長さなら最初
    ["fd00:0:0:1:0:0:0:1", "fd00:0:0:1::1"],
    ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
    // 1 個だけの 0 は縮めない
    ["1:0:2:3:4:5:6:7", "1:0:2:3:4:5:6:7"],
    // `::` が 1 個の 0 を表し、区切りが 8 個になる表記
    ["::2:3:4:5:6:7:8", "0:2:3:4:5:6:7:8"],
    ["::2:3:4:5:6:1.2.3.4", "0:2:3:4:5:6:102:304"],
    ["1:2:3:4:5:6:7::", "1:2:3:4:5:6:7:0"],
    ["0:0:0:0:0:0:0:0", "::"],
    ["0:0:0:0:0:0:0:1", "::1"],
    ["::ffff:c000:201", "::ffff:192.0.2.1"],
    ["192.0.2.1", "192.0.2.1"],
  ])("%s is written %s", (address, expected) => {
    // Act
    const text = bufferToIpAddress(ipAddressToBuffer(address));
    // Assert: 決まった 1 つの表記になる
    expect(text).toBe(expected);
  });

  test.each([
    ["fe80::1%rmnet_data0", "fe80::1"],
    ["fe80::1%pdp_ip0", "fe80::1"],
    ["fe80::1%br_lan", "fe80::1"],
    ["fe80::1%wlan0@if3", "fe80::1"],
    ["fe80::1%a%b", "fe80::1"],
    ["fe80::1%", "fe80::1"],
    ["::ffff:192.0.2.1%br_lan", "::ffff:192.0.2.1"],
  ])("%s is %s, whatever the zone", (address, withoutZone) => {
    // Act
    const bytes = ipAddressToBuffer(address);
    const canonical = canonicalIpAddress(address);
    // Assert: zone のないアドレスと同じバイト列・同じ表記になる
    expect(bytes).toEqual(ipAddressToBuffer(withoutZone));
    expect(canonical).toBeDefined();
    expect(canonical).toBe(canonicalIpAddress(withoutZone));
  });

  test.each([
    "",
    "localhost",
    "1.2.3",
    "01.2.3.4",
    "192.0.2.1%eth0",
    "[::1]",
    "::1::",
    "::1::%a",
    "1:2:3:4:5:6:7",
    "%eth0",
    " ::1",
  ])("'%s' is not an address", (text) => {
    // Act / Assert: 例外と undefined で区別できる
    expect(() => ipAddressToBuffer(text)).toThrow(/Invalid ip address/);
    expect(canonicalIpAddress(text)).toBeUndefined();
  });

  test.skipIf(seedSelected)("the seeds reach every case", () => {
    // Assert: 最初の連続が最長でない形などを、十分に通っている
    for (const [name, count] of Object.entries(covered)) {
      expect(count, name).toBeGreaterThan(50);
    }
  });
});
