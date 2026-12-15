// scriptc --lib facade for the Sans-I/O modules of packages/ice.
// Wraps Buffer based APIs in number and bytes functions for the C ABI.

import {
  isStunMessage,
  TCP_CHECK_RESPONSE_TIMEOUT_MS,
} from "../../../packages/ice/src/stun/const.ts";
import {
  encodeTcpFrame,
  splitTcpFrames,
} from "../../../packages/ice/src/stun/tcpFrame.ts";

/** Frames the payload (RFC 4571) and returns it after splitting it again. */
export function tcpFrameRoundTrip(data: Uint8Array): Uint8Array {
  const { frames } = splitTcpFrames(encodeTcpFrame(Buffer.from(data)));
  if (frames.length !== 1) return Buffer.alloc(0);
  return Buffer.from(frames[0]);
}

export function stunIsMessage(data: Uint8Array): boolean {
  return isStunMessage(Buffer.from(data));
}

export function tcpCheckResponseTimeoutMs(): number {
  return TCP_CHECK_RESPONSE_TIMEOUT_MS;
}
