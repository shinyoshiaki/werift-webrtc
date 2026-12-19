// scriptc --lib facade for the Sans-I/O modules of packages/ice-server.
// Wraps Buffer based APIs in number and bytes functions for the C ABI.

import {
  COOKIE,
  isComprehensionRequiredAttribute,
  isStunMessage,
} from "../../../packages/ice-server/src/stun/const.ts";
import {
  packErrorCode,
  packXorAddress,
  unpackErrorCode,
  unpackXorAddress,
} from "../../../packages/ice-server/src/stun/attributes.ts";
import {
  bufferToIpAddress,
  ipAddressToBuffer,
  isIpV4Address,
  isIpV6Address,
} from "../../../packages/ice-server/src/stun/ip.ts";
import {
  encodeNonceCookie,
  encodePasswordAlgorithms,
  parsePasswordAlgorithm,
  parsePasswordAlgorithms,
  supportedPasswordAlgorithmOf,
} from "../../../packages/ice-server/src/turn/passwordAlgorithm.ts";

export function stunIsMessage(data: Uint8Array): boolean {
  return isStunMessage(Buffer.from(data));
}

export function stunComprehensionRequired(type: number): boolean {
  return isComprehensionRequiredAttribute(type);
}

export function stunCookie(): number {
  return COOKIE;
}

/**
 * Re-encodes a PASSWORD-ALGORITHMS value after parsing it (empty bytes when
 * it is malformed).
 */
export function passwordAlgorithmsRoundTrip(value: Uint8Array): Uint8Array {
  const entries = parsePasswordAlgorithms(Buffer.from(value));
  if (!entries) return Buffer.alloc(0);
  return encodePasswordAlgorithms(entries);
}

/**
 * The algorithm number of a PASSWORD-ALGORITHM value when werift implements
 * it, otherwise 0.
 */
export function supportedPasswordAlgorithm(value: Uint8Array): number {
  const entry = parsePasswordAlgorithm(Buffer.from(value));
  if (!entry) return 0;
  return supportedPasswordAlgorithmOf(entry) ?? 0;
}

/**
 * The nonce cookie announcing the given Security Features (bit 0: password
 * algorithms, bit 1: username anonymity).
 */
export function nonceCookie(features: number): string {
  return encodeNonceCookie({
    passwordAlgorithms: (features & 1) !== 0,
    usernameAnonymity: (features & 2) !== 0,
  });
}

export function stunIpv4(address: string): boolean {
  return isIpV4Address(address);
}

export function stunIpv6(address: string): boolean {
  return isIpV6Address(address);
}

export function stunIpPack(address: string): Uint8Array {
  return ipAddressToBuffer(address);
}

export function stunIpUnpack(data: Uint8Array): string {
  return bufferToIpAddress(Buffer.from(data));
}

export function stunXorAddressPack(
  address: string,
  port: number,
  transactionId: Uint8Array,
): Uint8Array {
  return packXorAddress([address, port], Buffer.from(transactionId));
}

export function stunXorAddressUnpackHost(
  data: Uint8Array,
  transactionId: Uint8Array,
): string {
  return unpackXorAddress(Buffer.from(data), Buffer.from(transactionId))[0];
}

export function stunErrorCodeRoundTrip(code: number, reason: string): string {
  const [decodedCode, decodedReason] = unpackErrorCode(
    packErrorCode([code, reason]),
  );
  return `${decodedCode}:${decodedReason}`;
}
