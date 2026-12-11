import type { SeededRandom } from "../../../../pbt/src";
import { P256, X25519, X25519MLKEM768 } from "../../hybrid13";

export type Direction = "client" | "server";
export type GroupKind = "x25519" | "p256" | "hybrid" | "unknown";
export type LengthClass =
  | "exact"
  | "minus1"
  | "plus1"
  | "zero"
  | "otherDirection"
  | "random";
/** Byte-level change of the whole encoded extension body. */
export type Mutation = "none" | "truncate" | "trailing";

export type GeneratedEntry = {
  kind: GroupKind;
  lengthClass: LengthClass;
  /** P-256 key_exchange whose first byte is not 0x04 (compressed / garbage). */
  badPointPrefix: boolean;
  group: number;
  keyExchange: Buffer;
  /** RFC 8446 §4.2.8 encoding of this entry for its direction. */
  valid: boolean;
};

export type KeyShareCase =
  | {
      direction: "client";
      entries: GeneratedEntry[];
      mutation: Mutation;
      data: Buffer;
    }
  | {
      direction: "server";
      entry: GeneratedEntry;
      mutation: Mutation;
      data: Buffer;
    }
  | {
      /** HelloRetryRequest form: selected_group only. */
      direction: "hrr";
      selectedGroup: number;
      mutation: Mutation;
      data: Buffer;
    };

/**
 * key_exchange length of each known group per direction (RFC 8446 §4.2.8.2
 * for X25519 / P-256, draft-ietf-tls-ecdhe-mlkem for X25519MLKEM768:
 * ML-KEM-768 encapsulation key 1184 ‖ X25519 32 from the client, ciphertext
 * 1088 ‖ X25519 32 from the server). Written from the specs, not from
 * `src`, so it is an independent oracle.
 */
export const specKeyExchangeLength = (
  group: number,
  direction: Direction,
): number | undefined => {
  if (group === X25519) return 32;
  if (group === P256) return 65;
  if (group === X25519MLKEM768) return direction === "client" ? 1216 : 1120;
  return undefined;
};

const KNOWN = new Set<number>([X25519, P256, X25519MLKEM768]);

const groupOf = (random: SeededRandom, kind: GroupKind): number => {
  if (kind === "x25519") return X25519;
  if (kind === "p256") return P256;
  if (kind === "hybrid") return X25519MLKEM768;
  for (;;) {
    const group = random.int(0, 0xffff);
    if (!KNOWN.has(group)) return group;
  }
};

const otherDirection = (direction: Direction): Direction =>
  direction === "client" ? "server" : "client";

const lengthOf = (
  random: SeededRandom,
  group: number,
  direction: Direction,
  lengthClass: LengthClass,
): number => {
  // 未知のグループには規定の長さがないので、任意の長さを「正しい長さ」とみなす
  const exact = specKeyExchangeLength(group, direction) ?? random.int(0, 64);
  switch (lengthClass) {
    case "exact":
      return exact;
    case "minus1":
      return Math.max(0, exact - 1);
    case "plus1":
      return exact + 1;
    case "zero":
      return 0;
    case "otherDirection":
      return specKeyExchangeLength(group, otherDirection(direction)) ?? exact;
    case "random":
      return random.int(0, 1300);
  }
};

const randomBytes = (random: SeededRandom, length: number) =>
  Buffer.from(Array.from({ length }, () => random.int(0, 255)));

const drawEntry = (
  random: SeededRandom,
  direction: Direction,
  kind: GroupKind,
): GeneratedEntry => {
  const group = groupOf(random, kind);
  // 既知グループは正しい長さを多めに引き、受理側の分岐も十分に通す
  const lengthClass: LengthClass = random.chance(0.5)
    ? "exact"
    : random.pick([
        "minus1",
        "plus1",
        "zero",
        "otherDirection",
        "random",
      ] as const);
  const length = lengthOf(random, group, direction, lengthClass);
  const keyExchange = randomBytes(random, length);
  let badPointPrefix = false;
  if (group === P256 && length > 0) {
    // P-256 は非圧縮点 (0x04) を多めにし、残りは 0x04 以外の先頭バイトにする
    badPointPrefix = random.chance(0.25);
    keyExchange[0] = badPointPrefix ? random.pick([0x00, 0x02, 0x03, 0xff]) : 4;
  }
  const expected = specKeyExchangeLength(group, direction);
  const valid =
    (expected === undefined || length === expected) &&
    (group !== P256 || keyExchange[0] === 0x04);
  return { kind, lengthClass, badPointPrefix, group, keyExchange, valid };
};

const drawKind = (random: SeededRandom): GroupKind =>
  random.pick(["x25519", "p256", "hybrid", "unknown"] as const);

/** client_shares vector (uint16 length ‖ KeyShareEntry*), written by hand. */
export const encodeClientShares = (
  entries: { group: number; keyExchange: Buffer }[],
): Buffer => {
  const body = Buffer.concat(entries.map(encodeEntry));
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length);
  return Buffer.concat([length, body]);
};

/** KeyShareEntry (uint16 group ‖ uint16 length ‖ key_exchange). */
export const encodeEntry = ({
  group,
  keyExchange,
}: {
  group: number;
  keyExchange: Buffer;
}): Buffer => {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(group, 0);
  header.writeUInt16BE(keyExchange.length, 2);
  return Buffer.concat([header, keyExchange]);
};

const mutate = (
  random: SeededRandom,
  data: Buffer,
  mutation: Mutation,
): Buffer => {
  if (mutation === "truncate") {
    // 1 バイト・2 バイトを残す（server では HRR と同じ長さ）・任意の長さを末尾から削る
    const cut = random.pick([
      () => 1,
      () => Math.max(1, data.length - 2),
      () => random.int(1, data.length),
    ])();
    return Buffer.from(data.subarray(0, data.length - cut));
  }
  if (mutation === "trailing") {
    return Buffer.concat([data, randomBytes(random, random.int(1, 8))]);
  }
  return data;
};

const drawMutation = (random: SeededRandom): Mutation =>
  random.chance(0.6) ? "none" : random.pick(["truncate", "trailing"] as const);

/**
 * One key_share extension body: a client_shares list (0..4 entries of
 * distinct groups), a server_share or an HRR selected_group, each entry with
 * a random group (X25519, P-256, X25519MLKEM768 or an unknown codepoint) and
 * a key_exchange of the exact, ±1, zero, other direction's or a random
 * length, then possibly truncated or followed by trailing bytes.
 */
export const drawKeyShareCase = (random: SeededRandom): KeyShareCase => {
  const form = random.pick(["client", "client", "server", "server", "hrr"]);
  if (form === "hrr") {
    const selectedGroup = random.chance(0.7)
      ? random.pick([X25519, P256, X25519MLKEM768])
      : random.int(0, 0xffff);
    const data = Buffer.alloc(2);
    data.writeUInt16BE(selectedGroup);
    // HRR は 2 バイトちょうどの形だけ（切り詰めや追加は server_share 側で扱う）
    return { direction: "hrr", selectedGroup, mutation: "none", data };
  }
  const mutation = drawMutation(random);
  if (form === "server") {
    const entry = drawEntry(random, "server", drawKind(random));
    const data = mutate(random, encodeEntry(entry), mutation);
    return { direction: "server", entry, mutation, data };
  }
  const count = random.pick([0, 1, 1, 2, 2, 3, 4]);
  const entries: GeneratedEntry[] = [];
  const used = new Set<number>();
  while (entries.length < count) {
    const entry = drawEntry(random, "client", drawKind(random));
    // RFC 8446 §4.2.8: client は同じグループを 2 つ送らない（重複は別の規則）
    if (used.has(entry.group)) continue;
    used.add(entry.group);
    entries.push(entry);
  }
  const data = mutate(random, encodeClientShares(entries), mutation);
  return { direction: "client", entries, mutation, data };
};
