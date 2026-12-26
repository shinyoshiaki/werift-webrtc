import type { SeededRandom } from "../../../../pbt/src";

/** Characters around the ones an address may hold. */
const CHARACTERS = "0123456789abcdefABCDEFgGzZ/:.@%-_` \n٣é";

const times = <T>(length: number, make: () => T): T[] =>
  Array.from({ length }, make);

/** Numbers at the edges of 0-255 and of the leading zero rule are common. */
function octet(random: SeededRandom): string {
  if (random.chance(0.05)) {
    return random.pick(["", "00", "01", "010", "256", "260", "300", "1000"]);
  }
  return random.chance(0.4)
    ? random.pick(["0", "9", "10", "99", "100", "199", "200", "249", "255"])
    : String(random.int(0, 256));
}

export function dottedQuad(random: SeededRandom): string {
  const parts = random.chance(0.95) ? 4 : random.int(1, 7);
  return times(parts, () => octet(random)).join(".");
}

function word(random: SeededRandom): string {
  const length = random.chance(0.97) ? random.int(1, 5) : random.pick([0, 5]);
  return times(length, () => random.pick([..."0123456789abcdefABCDEF"])).join(
    "",
  );
}

/** An IPv6 address, or one with a few words too many or too few. */
function ipv6(random: SeededRandom): string {
  const embedded = random.chance(0.3);
  const compressed = random.chance(0.6);
  const full = embedded ? 6 : 8;
  const count = compressed
    ? random.int(0, full + 1)
    : random.chance(0.85)
      ? full
      : random.int(0, 10);
  const words = times(count, () => word(random));
  const tail = embedded ? [dottedQuad(random)] : [];
  if (!compressed) return [...words, ...tail].join(":");
  const at = random.int(0, count + 1);
  return `${words.slice(0, at).join(":")}::${[...words.slice(at), ...tail].join(":")}`;
}

function zone(random: SeededRandom): string {
  const name = random.chance(0.8)
    ? random.pick(["eth0", "1", "en-1", "a.b", "a:b", "Z", "z"])
    : random.pick(["", "rmnet_data0", "%", "a%b", "a b", "é", "a\n"]);
  return `%${name}`;
}

/** Inserts, drops, replaces or repeats one character. */
function mutate(random: SeededRandom, text: string): string {
  const at = random.int(0, text.length + 1);
  const inserted = random.pick([
    "",
    random.pick([...CHARACTERS]),
    text.slice(at, at + 1).repeat(2),
  ]);
  return text.slice(0, at) + inserted + text.slice(at + random.int(0, 2));
}

/** Text that is an address or close to one. */
export function addressLike(random: SeededRandom): string {
  let text = random.chance(0.35) ? dottedQuad(random) : ipv6(random);
  if (random.chance(0.2)) text += zone(random);
  if (random.chance(0.35)) {
    for (let i = random.int(1, 4); i > 0; i--) text = mutate(random, text);
  }
  return text;
}
