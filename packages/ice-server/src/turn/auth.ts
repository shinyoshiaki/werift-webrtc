import { createHash } from "crypto";

export function makeTurnIntegrityKey(
  username: string,
  realm: string,
  password: string,
) {
  return createHash("md5")
    .update(Buffer.from([username, realm, password].join(":")))
    .digest();
}

/** Password algorithm numbers (RFC 8489 §18.5). */
export const PasswordAlgorithm = {
  MD5: 0x0001,
  SHA256: 0x0002,
} as const;
/** @enum */
export type PasswordAlgorithm =
  (typeof PasswordAlgorithm)[keyof typeof PasswordAlgorithm];

/** One entry of PASSWORD-ALGORITHMS, or the value of PASSWORD-ALGORITHM. */
export interface PasswordAlgorithmEntry {
  algorithm: number;
  parameters: Buffer;
}

/**
 * Long-term credential key for a password algorithm (RFC 8489 §18.5.1):
 * MD5 gives the 16 byte RFC 5389 key, SHA-256 a 32 byte key.
 */
export function makeLongTermKey(
  algorithm: PasswordAlgorithm,
  username: string,
  realm: string,
  password: string,
) {
  if (algorithm === PasswordAlgorithm.MD5) {
    return makeTurnIntegrityKey(username, realm, password);
  }
  return createHash("sha256")
    .update(Buffer.from([username, realm, password].join(":")))
    .digest();
}

/** Wire value of one PASSWORD-ALGORITHM (RFC 8489 §14.12). */
export function encodePasswordAlgorithm({
  algorithm,
  parameters,
}: PasswordAlgorithmEntry) {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(algorithm, 0);
  header.writeUInt16BE(parameters.length, 2);
  const padding = Buffer.alloc((4 - (parameters.length % 4)) % 4);
  return Buffer.concat([header, parameters, padding]);
}

/** Wire value of PASSWORD-ALGORITHMS (RFC 8489 §14.11). */
export function encodePasswordAlgorithms(entries: PasswordAlgorithmEntry[]) {
  return Buffer.concat(entries.map(encodePasswordAlgorithm));
}

/**
 * Entries of a PASSWORD-ALGORITHMS value (RFC 8489 §14.11), or undefined when
 * it is malformed.
 */
export function parsePasswordAlgorithms(
  value: Buffer,
): PasswordAlgorithmEntry[] | undefined {
  const entries: PasswordAlgorithmEntry[] = [];
  let pos = 0;
  while (pos < value.length) {
    if (pos + 4 > value.length) return undefined;
    const algorithm = value.readUInt16BE(pos);
    const length = value.readUInt16BE(pos + 2);
    const end = pos + 4 + length;
    const padded = end + ((4 - (length % 4)) % 4);
    if (padded > value.length) return undefined;
    entries.push({ algorithm, parameters: value.subarray(pos + 4, end) });
    pos = padded;
  }
  return entries;
}

/** The PASSWORD-ALGORITHM value (RFC 8489 §14.12), or undefined when malformed. */
export function parsePasswordAlgorithm(
  value: Buffer,
): PasswordAlgorithmEntry | undefined {
  const entries = parsePasswordAlgorithms(value);
  return entries?.length === 1 ? entries[0] : undefined;
}

/** The password algorithm an entry names, when it is one werift implements. */
export function supportedPasswordAlgorithmOf({
  algorithm,
  parameters,
}: PasswordAlgorithmEntry): PasswordAlgorithm | undefined {
  // Both algorithms take no parameters (RFC 8489 §18.5.1).
  if (parameters.length > 0) return undefined;
  return algorithm === PasswordAlgorithm.MD5 ||
    algorithm === PasswordAlgorithm.SHA256
    ? algorithm
    : undefined;
}

/** Prefix of a NONCE that carries STUN Security Features (RFC 8489 §9.2). */
export const NONCE_COOKIE = "obMatJos2";

/**
 * The 13 character nonce cookie (RFC 8489 §9.2) announcing the given STUN
 * Security Features, bit 0 being the leftmost bit (§18.1).
 */
export function encodeNonceCookie(features: {
  passwordAlgorithms: boolean;
  usernameAnonymity: boolean;
}) {
  const bits =
    (features.passwordAlgorithms ? 0x800000 : 0) |
    (features.usernameAnonymity ? 0x400000 : 0);
  const value = Buffer.alloc(3);
  value.writeUIntBE(bits, 0, 3);
  return NONCE_COOKIE + value.toString("base64");
}
