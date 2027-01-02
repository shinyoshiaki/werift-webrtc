// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import type { Extension } from "../../typings/domain";
import { HandshakeType } from "../const";
import { ClientHello } from "../message/client/hello";
import { DtlsRandom } from "../random";
import { EXT_EARLY_DATA, EXT_PADDING, EXT_PRE_SHARED_KEY } from "./ids";

/** TLS 1.3 cookie extension type = 44 (RFC 8446) */
export const COOKIE_EXTENSION_TYPE = 44;

/**
 * Cookie format version for address-validation cookies (stateless).
 * v2: CH1 message_hash + immutable-fields hash + issuedAt for expiry.
 */
export const ADDRESS_COOKIE_VERSION = 0x02;

/** Max age of a stateless address cookie (seconds). */
export const ADDRESS_COOKIE_MAX_AGE_SEC = 60;
/** Allow small clock skew when checking issuedAt. */
export const ADDRESS_COOKIE_CLOCK_SKEW_SEC = 5;

/**
 * Stateless cookie layout v2:
 *   version(1) || salt(16) || ch1MessageHash(32) || ch1ImmutableHash(32)
 *   || flags(1) || group(2) || issuedAt(4) || mac(16)
 * mac = HMAC-SHA256(secret, all fields || peerKey)[0:16]
 */
export const ADDRESS_COOKIE_LENGTH = 1 + 16 + 32 + 32 + 1 + 2 + 4 + 16; // 104

/** Extension types stripped when hashing HRR-immutable ClientHello fields. */
const EXT_COOKIE = COOKIE_EXTENSION_TYPE;
const EXT_KEY_SHARE = 51;

export class CookieExtension {
  static type = COOKIE_EXTENSION_TYPE;

  cookie: Buffer;

  constructor(cookie: Buffer) {
    this.cookie = cookie;
  }

  static fromData(data: Buffer): CookieExtension {
    if (data.length < 2) throw new Error("cookie extension: truncated");
    const len = data.readUInt16BE(0);
    // RFC 8446: opaque cookie<1..2^16-1> — non-empty, no trailing bytes
    if (len < 1) throw new Error("cookie extension: empty cookie not allowed");
    if (data.length !== 2 + len) {
      throw new Error(
        `cookie extension: length mismatch (declared ${len}, total ${data.length - 2})`,
      );
    }
    return new CookieExtension(Buffer.from(data.subarray(2, 2 + len)));
  }

  serializeData(): Buffer {
    const out = Buffer.alloc(2 + this.cookie.length);
    out.writeUInt16BE(this.cookie.length, 0);
    this.cookie.copy(out, 2);
    return out;
  }

  get extension(): Extension {
    return { type: CookieExtension.type, data: this.serializeData() };
  }
}

/**
 * Transcript message_hash material for a ClientHello body
 * (msg_type || uint24 length || body).
 */
export function clientHelloMessageHash(clientHelloBody: Buffer): Buffer {
  const chFull = Buffer.alloc(4 + clientHelloBody.length);
  chFull.writeUInt8(HandshakeType.client_hello_1, 0);
  chFull.writeUIntBE(clientHelloBody.length, 1, 3);
  clientHelloBody.copy(chFull, 4);
  return createHash("sha256").update(chFull).digest();
}

/**
 * Canonical hash of ClientHello fields that must not change after HRR
 * (RFC 8446 §4.1.4), after stripping HRR-mutable extensions:
 * - padding, early_data, cookie always stripped
 * - pre_shared_key always stripped (its binders cover the changed transcript)
 * - key_share stripped when HRR will/did select a group
 *
 * Enables CH2 consistency checks without storing CH1 body server-side.
 */
export function clientHelloImmutableFieldsHash(
  clientHelloBody: Buffer,
  opts?: { hrrSelectedGroup?: number },
): Buffer {
  const ch = ClientHello.deSerialize(clientHelloBody);
  const parts: Buffer[] = [];

  parts.push(Buffer.from([ch.clientVersion.major, ch.clientVersion.minor]));

  parts.push(DtlsRandom.bytes32(ch.random));

  parts.push(Buffer.from([ch.sessionId.length]));
  parts.push(ch.sessionId);
  // legacy_cookie must be empty in DTLS 1.3 — still bind its value
  parts.push(Buffer.from([ch.cookie.length]));
  parts.push(ch.cookie);

  const csLen = Buffer.alloc(2);
  csLen.writeUInt16BE(ch.cipherSuites.length * 2, 0);
  parts.push(csLen);
  for (const c of ch.cipherSuites) {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(c, 0);
    parts.push(b);
  }

  parts.push(Buffer.from([ch.compressionMethods.length]));
  parts.push(Buffer.from(ch.compressionMethods));

  const skip = new Set<number>([
    EXT_PADDING,
    EXT_EARLY_DATA,
    EXT_COOKIE,
    EXT_PRE_SHARED_KEY,
  ]);
  if (opts?.hrrSelectedGroup !== undefined) {
    skip.add(EXT_KEY_SHARE);
  }
  // Preserve relative order of remaining extensions (RFC requires identity)
  for (const e of ch.extensions) {
    if (skip.has(e.type)) continue;
    const hdr = Buffer.alloc(4);
    hdr.writeUInt16BE(e.type, 0);
    hdr.writeUInt16BE(e.data.length, 2);
    parts.push(hdr, e.data);
  }

  return createHash("sha256").update(Buffer.concat(parts)).digest();
}

/**
 * Build binding material for a DTLS cookie (legacy helper / tests):
 * peer identity (ip:port) || 0x00 || SHA-256(ClientHello body).
 */
export function cookieBinding(
  peerKey: string,
  clientHelloBody: Buffer,
): Buffer {
  const peer = Buffer.from(peerKey, "utf8");
  const chHash = createHash("sha256").update(clientHelloBody).digest();
  return Buffer.concat([peer, Buffer.from([0]), chHash]);
}

/**
 * ClientHello body for DTLS 1.2 HelloVerifyRequest cookie binding (RFC 6347).
 * Zeros `legacy_cookie` so CH1 and the cookie-bearing CH2 hash the same
 * version/session_id/cipher_suites/compression/extensions.
 *
 * `random` is zeroed as well: some peers send a new random in the
 * cookie-bearing ClientHello, and the server then uses that ClientHello's
 * random (no association state is committed before the cookie). The cookie
 * stays bound to the peer address and the other parameters.
 */
export function clientHelloBodyForDtls12Cookie(
  clientHelloBody: Buffer,
): Buffer {
  const ch = ClientHello.deSerialize(clientHelloBody);
  ch.cookie = Buffer.alloc(0);
  ch.random = new DtlsRandom(0, Buffer.alloc(28));
  return ch.serialize();
}

/**
 * A DTLS 1.2 ClientHello body (handshake header excluded) with its cookie
 * emptied and its `random` zeroed: the bytes the first ClientHello and the
 * cookie-bearing one share (RFC 6347 §4.2.1; some clients send a new random
 * with the cookie). An external HelloVerifyRequest listener can bind its
 * cookie to them when it mints the cookie and compare them when
 * `Options.verifyHelloVerifyCookie` checks it. Every other byte is kept as
 * received, so ClientHellos that differ anywhere else stay different.
 * werift's own cookie leaves out the same two fields. Throws when
 * `clientHello` does not parse.
 * @see tests/e2e/self12_external_cookie_verifier.test.ts "normalizeDtls12ClientHelloForCookie maps the first and the cookie-bearing ClientHello to the same bytes"
 */
export function normalizeDtls12ClientHelloForCookie(
  clientHello: Buffer,
): Buffer {
  ClientHello.deSerialize(clientHello); // throws when malformed
  // client_version(2) random(32) session_id<0..32> cookie<0..2^8-1> ...
  const cookieStart = 35 + clientHello.readUInt8(34);
  const cookieEnd = cookieStart + 1 + clientHello.readUInt8(cookieStart);
  return Buffer.concat([
    clientHello.subarray(0, 2),
    Buffer.alloc(32),
    clientHello.subarray(34, cookieStart),
    Buffer.from([0]),
    clientHello.subarray(cookieEnd),
  ]);
}

/**
 * Upper bound of a DTLS 1.2 HelloVerifyRequest cookie werift sends.
 *
 * RFC 6347 §4.2.1 widened `HelloVerifyRequest.cookie` to `<0..2^8-1>`, but
 * RFC 4347 (DTLS 1.0) declared `opaque cookie<0..32>` and NSS (Firefox) still
 * enforces that bound: `dtls_HandleHelloVerifyRequest` (lib/ssl/dtlscon.c)
 * answers a cookie longer than `DTLS_COOKIE_BYTES` (32) with a fatal
 * `decode_error`. Keep every HVR cookie within 32 bytes so all DTLS 1.2
 * clients accept it.
 */
export const DTLS12_HVR_COOKIE_MAX_LENGTH = 32;

/** Format version byte of the compact DTLS 1.2 HelloVerifyRequest cookie. */
export const DTLS12_HVR_COOKIE_VERSION = 0x12;

const DTLS12_HVR_COOKIE_MAC_LENGTH = 27;

/**
 * Compact stateless DTLS 1.2 HelloVerifyRequest cookie layout:
 *   version(1) || issuedAt(4) || mac(27)
 * mac = HMAC-SHA256(secret, label || version || issuedAt || peerKey || 0x00
 *       || immutableHash(CH))[0:27]
 *
 * RFC 6347 §4.2.1 requires the cookie-bearing ClientHello to repeat CH1's
 * parameters, so the verifier recomputes the CH hash from CH2 instead of
 * carrying it in the cookie. The TLS 1.3 transcript `message_hash` is not
 * needed on this path.
 */
export const DTLS12_HVR_COOKIE_LENGTH = 1 + 4 + DTLS12_HVR_COOKIE_MAC_LENGTH; // 32

const DTLS12_HVR_COOKIE_LABEL = Buffer.from("werift dtls12 hvr cookie", "utf8");

function macDtls12HelloVerifyCookie(
  secret: Buffer,
  issuedAt: number,
  peerKey: string,
  immutableHash: Buffer,
): Buffer {
  const issued = Buffer.alloc(4);
  issued.writeUInt32BE(issuedAt >>> 0, 0);
  return createHmac("sha256", secret)
    .update(DTLS12_HVR_COOKIE_LABEL)
    .update(Buffer.from([DTLS12_HVR_COOKIE_VERSION]))
    .update(issued)
    .update(Buffer.from(peerKey, "utf8"))
    .update(Buffer.from([0]))
    .update(immutableHash)
    .digest()
    .subarray(0, DTLS12_HVR_COOKIE_MAC_LENGTH);
}

/**
 * Mint a DTLS 1.2 HelloVerifyRequest cookie: HMAC-bound to the peer address,
 * the ClientHello parameters (cookie and random excluded) and issuedAt.
 * The result is at most {@link DTLS12_HVR_COOKIE_MAX_LENGTH} bytes.
 */
export function mintDtls12HelloVerifyCookie(
  secret: Buffer,
  peerKey: string,
  clientHelloBody: Buffer,
  opts?: { nowSec?: number },
): Buffer {
  const immutableHash = clientHelloImmutableFieldsHash(
    clientHelloBodyForDtls12Cookie(clientHelloBody),
  );
  const issuedAt = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  const mac = macDtls12HelloVerifyCookie(
    secret,
    issuedAt,
    peerKey,
    immutableHash,
  );
  const out = Buffer.alloc(DTLS12_HVR_COOKIE_LENGTH);
  out[0] = DTLS12_HVR_COOKIE_VERSION;
  out.writeUInt32BE(issuedAt >>> 0, 1);
  mac.copy(out, 5);
  assertDtls12HelloVerifyCookieLength(out);
  return out;
}

/**
 * Throws when a HelloVerifyRequest cookie exceeds
 * {@link DTLS12_HVR_COOKIE_MAX_LENGTH}; such a cookie is rejected by NSS.
 */
export function assertDtls12HelloVerifyCookieLength(cookie: Buffer): void {
  if (cookie.length > DTLS12_HVR_COOKIE_MAX_LENGTH) {
    throw new Error(
      `DTLS 1.2 HelloVerifyRequest cookie is ${cookie.length} bytes (max ${DTLS12_HVR_COOKIE_MAX_LENGTH})`,
    );
  }
}

/**
 * Verify a DTLS 1.2 HelloVerify cookie for this peer and ClientHello parameters.
 * Returns false when the format, MAC, peer, expiry or CH parameters
 * (cookie-bearing CH2 vs CH1) do not match.
 */
export function verifyDtls12HelloVerifyCookie(
  secret: Buffer,
  cookie: Buffer,
  peerKey: string,
  clientHelloBody: Buffer,
  opts?: { nowSec?: number; maxAgeSec?: number },
): boolean {
  if (cookie.length !== DTLS12_HVR_COOKIE_LENGTH) return false;
  if (cookie[0] !== DTLS12_HVR_COOKIE_VERSION) return false;
  const issuedAt = cookie.readUInt32BE(1);
  const mac = cookie.subarray(5);
  let immutableHash: Buffer;
  try {
    immutableHash = clientHelloImmutableFieldsHash(
      clientHelloBodyForDtls12Cookie(clientHelloBody),
    );
  } catch {
    return false;
  }
  const expected = macDtls12HelloVerifyCookie(
    secret,
    issuedAt,
    peerKey,
    immutableHash,
  );
  if (!timingSafeEqual(mac, expected)) return false;

  const now = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAge = opts?.maxAgeSec ?? ADDRESS_COOKIE_MAX_AGE_SEC;
  if (issuedAt > now + ADDRESS_COOKIE_CLOCK_SKEW_SEC) return false;
  if (now - issuedAt > maxAge) return false;
  return true;
}

export type AddressCookiePayload = {
  ch1MessageHash: Buffer;
  ch1ImmutableHash: Buffer;
  /** HRR selected_group if present in the cookie-bearing HRR */
  selectedGroup?: number;
  issuedAt: number;
};

function macAddressCookie(
  secret: Buffer,
  version: number,
  salt: Buffer,
  ch1MessageHash: Buffer,
  ch1ImmutableHash: Buffer,
  flags: number,
  group: number,
  issuedAt: number,
  peerKey: string,
): Buffer {
  const issued = Buffer.alloc(4);
  issued.writeUInt32BE(issuedAt >>> 0, 0);
  const g = Buffer.alloc(2);
  g.writeUInt16BE(group & 0xffff, 0);
  return createHmac("sha256", secret)
    .update(Buffer.from([version]))
    .update(salt)
    .update(ch1MessageHash)
    .update(ch1ImmutableHash)
    .update(Buffer.from([flags & 0xff]))
    .update(g)
    .update(issued)
    .update(Buffer.from(peerKey, "utf8"))
    .digest()
    .subarray(0, 16);
}

/**
 * Mint a stateless address-validation cookie embedding:
 * - CH1 transcript message_hash
 * - CH1 immutable-fields hash (for CH2 consistency without server map)
 * - optional HRR selected_group
 * - issuedAt for expiry
 */
export function mintAddressCookie(
  secret: Buffer,
  peerKey: string,
  clientHelloBody: Buffer,
  opts?: { selectedGroup?: number; nowSec?: number },
): Buffer {
  const salt = randomBytes(16);
  const ch1MessageHash = clientHelloMessageHash(clientHelloBody);
  const ch1ImmutableHash = clientHelloImmutableFieldsHash(clientHelloBody, {
    hrrSelectedGroup: opts?.selectedGroup,
  });
  const hasGroup = opts?.selectedGroup !== undefined;
  const flags = hasGroup ? 0x01 : 0x00;
  const group = hasGroup ? (opts!.selectedGroup as number) & 0xffff : 0;
  const issuedAt = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  const mac = macAddressCookie(
    secret,
    ADDRESS_COOKIE_VERSION,
    salt,
    ch1MessageHash,
    ch1ImmutableHash,
    flags,
    group,
    issuedAt,
    peerKey,
  );
  const out = Buffer.alloc(ADDRESS_COOKIE_LENGTH);
  let o = 0;
  out[o++] = ADDRESS_COOKIE_VERSION;
  salt.copy(out, o);
  o += 16;
  ch1MessageHash.copy(out, o);
  o += 32;
  ch1ImmutableHash.copy(out, o);
  o += 32;
  out[o++] = flags;
  out.writeUInt16BE(group, o);
  o += 2;
  out.writeUInt32BE(issuedAt >>> 0, o);
  o += 4;
  mac.copy(out, o);
  return out;
}

/**
 * Verify a stateless address cookie for the given peer.
 * Rejects bad MAC, wrong version, or expired issuedAt.
 */
export function verifyAddressCookie(
  secret: Buffer,
  cookie: Buffer,
  peerKey: string,
  opts?: { nowSec?: number; maxAgeSec?: number },
): AddressCookiePayload | undefined {
  if (cookie.length !== ADDRESS_COOKIE_LENGTH) return undefined;
  if (cookie[0] !== ADDRESS_COOKIE_VERSION) return undefined;
  let o = 1;
  const salt = cookie.subarray(o, o + 16);
  o += 16;
  const ch1MessageHash = cookie.subarray(o, o + 32);
  o += 32;
  const ch1ImmutableHash = cookie.subarray(o, o + 32);
  o += 32;
  const flags = cookie[o++];
  const group = cookie.readUInt16BE(o);
  o += 2;
  const issuedAt = cookie.readUInt32BE(o);
  o += 4;
  const mac = cookie.subarray(o, o + 16);

  const expected = macAddressCookie(
    secret,
    ADDRESS_COOKIE_VERSION,
    salt,
    ch1MessageHash,
    ch1ImmutableHash,
    flags,
    group,
    issuedAt,
    peerKey,
  );
  try {
    if (!timingSafeEqual(mac, expected)) return undefined;
  } catch {
    return undefined;
  }

  const now = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAge = opts?.maxAgeSec ?? ADDRESS_COOKIE_MAX_AGE_SEC;
  if (issuedAt > now + ADDRESS_COOKIE_CLOCK_SKEW_SEC) return undefined;
  if (now - issuedAt > maxAge) return undefined;

  const payload: AddressCookiePayload = {
    ch1MessageHash: Buffer.from(ch1MessageHash),
    ch1ImmutableHash: Buffer.from(ch1ImmutableHash),
    issuedAt,
  };
  if (flags & 0x01) payload.selectedGroup = group;
  return payload;
}

/**
 * @deprecated Prefer mintAddressCookie. Kept for unit tests of simple MAC cookies.
 */
export function mintCookie(secret: Buffer, binding: Buffer): Buffer {
  const salt = randomBytes(16);
  const mac = createHmac("sha256", secret)
    .update(salt)
    .update(binding)
    .digest()
    .subarray(0, 16);
  return Buffer.concat([salt, mac]);
}

/**
 * @deprecated Prefer verifyAddressCookie.
 */
export function verifyCookie(
  secret: Buffer,
  cookie: Buffer,
  binding: Buffer,
): boolean {
  if (cookie.length !== 32) return false;
  const salt = cookie.subarray(0, 16);
  const mac = cookie.subarray(16, 32);
  const expected = createHmac("sha256", secret)
    .update(salt)
    .update(binding)
    .digest()
    .subarray(0, 16);
  try {
    return timingSafeEqual(mac, expected);
  } catch {
    return false;
  }
}

/** Format peer key from address tuple. */
export function peerKeyFromAddr(
  addr?:
    | { address?: string; port?: number }
    | [string, number]
    | readonly [string, number]
    | string,
): string {
  if (!addr) return "unknown";
  if (typeof addr === "string") return addr;
  if (Array.isArray(addr)) return `${addr[0]}:${addr[1]}`;
  const obj = addr as { address?: string; port?: number };
  if (obj.address != null && obj.port != null) {
    return `${obj.address}:${obj.port}`;
  }
  return "unknown";
}
