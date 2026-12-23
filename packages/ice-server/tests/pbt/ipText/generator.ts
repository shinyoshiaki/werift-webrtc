import type { SeededRandom } from "../../../../pbt/src";

/** The 8 words of an IPv6 address; often with two runs of zeros. */
export function ipv6Words(random: SeededRandom): number[] {
  const kind = random.int(0, 8);
  if (kind === 0) return [0, 0, 0, 0, 0, 0xffff, word(random), word(random)];
  if (kind === 1) return [0, 0, 0, 0, 0, 0, word(random), word(random)];
  if (kind === 2) return [0xfe80, 0, 0, 0, ...words(random, 4)];
  if (kind === 3) return words(random, 8);
  if (kind < 6) {
    // Two runs of 2 or more, apart by at least one word that is not zero.
    const first = random.int(2, 5);
    const second = random.int(2, 8 - first);
    const nonZero = (length: number) =>
      Array.from({ length }, () => random.int(1, 0x10000));
    const rest = 8 - first - second;
    const before = random.int(0, rest);
    return [
      ...nonZero(before),
      ...Array<number>(first).fill(0),
      ...nonZero(1),
      ...Array<number>(second).fill(0),
      ...nonZero(rest - before - 1),
    ];
  }
  // One bit per word decides whether it is zero.
  const zeros = random.int(0, 256);
  return words(random, 8).map((value, i) => ((zeros >> i) & 1 ? 0 : value));
}

/** Small values are common, so that leading zeros are. */
const word = (random: SeededRandom) =>
  random.chance(0.5) ? random.int(0, 0x100) : random.int(0, 0x10000);

const words = (random: SeededRandom, length: number) =>
  Array.from({ length }, () => word(random));

export function wordsToBytes(words: readonly number[]): Buffer {
  const bytes = Buffer.alloc(16);
  words.forEach((value, i) => bytes.writeUInt16BE(value, i * 2));
  return bytes;
}

/**
 * One of the text forms of an address: any run of zeros (or none) as `::`,
 * any case, leading zeros, the last two words dotted, a zone ID.
 */
export function spellIpv6(
  random: SeededRandom,
  words: readonly number[],
): string {
  const dotted = random.chance(0.25);
  const parts = words.slice(0, dotted ? 6 : 8).map((value) => {
    const hex = value.toString(16);
    const padded = random.chance(0.3)
      ? hex.padStart(random.int(hex.length, 5), "0")
      : hex;
    return random.chance(0.3) ? padded.toUpperCase() : padded;
  });
  if (dotted) {
    const [high, low] = words.slice(6);
    parts.push([high >> 8, high & 0xff, low >> 8, low & 0xff].join("."));
  }
  const gaps: [number, number][] = [];
  const hexParts = dotted ? 6 : 8;
  for (let from = 0; from < hexParts; from++) {
    for (let to = from; to < hexParts && words[to] === 0; to++) {
      gaps.push([from, to + 1]);
    }
  }
  let text = parts.join(":");
  if (gaps.length > 0 && random.chance(0.7)) {
    const [from, to] = random.pick(gaps);
    text = `${parts.slice(0, from).join(":")}::${parts.slice(to).join(":")}`;
  }
  return random.chance(0.2) ? `${text}%${zoneId(random)}` : text;
}

/** A zone ID is any interface name of the host, which may contain `_` or `%`. */
function zoneId(random: SeededRandom): string {
  if (random.chance(0.4)) {
    return random.pick(["rmnet_data0", "pdp_ip0", "br_lan", "eth0"]);
  }
  return Array.from({ length: random.int(1, 16) }, () =>
    random.pick(ZONE_CHARACTERS),
  ).join("");
}

/** Printable ASCII without what Linux refuses in an interface name. */
const ZONE_CHARACTERS = Array.from({ length: 0x7f - 0x21 }, (_, i) =>
  String.fromCharCode(0x21 + i),
).filter((character) => character !== "/" && character !== ":");

/** Runs of two or more zeros. */
export const zeroRuns = (words: readonly number[]) =>
  words
    .map((value) => (value === 0 ? "0" : "x"))
    .join("")
    .split(/x+/)
    .filter((run) => run.length > 1);
