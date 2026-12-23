// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { createHash } from "crypto";

import { PasswordAlgorithm } from "./passwordAlgorithm";

export * from "./passwordAlgorithm";

export function makeTurnIntegrityKey(
  username: string,
  realm: string,
  password: string,
) {
  return createHash("md5")
    .update(Buffer.from([username, realm, password].join(":")))
    .digest();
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
