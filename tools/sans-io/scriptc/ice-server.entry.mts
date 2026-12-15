// scriptc --lib facade for the Sans-I/O modules of packages/ice-server.
// Wraps Buffer based APIs in number and bytes functions for the C ABI.

import {
  COOKIE,
  isComprehensionRequiredAttribute,
  isStunMessage,
} from "../../../packages/ice-server/src/stun/const.ts";

export function stunIsMessage(data: Uint8Array): boolean {
  return isStunMessage(Buffer.from(data));
}

export function stunComprehensionRequired(type: number): boolean {
  return isComprehensionRequiredAttribute(type);
}

export function stunCookie(): number {
  return COOKIE;
}
