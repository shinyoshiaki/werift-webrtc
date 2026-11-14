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
import {
  credentialRetryOfChallenge,
  parseNonceSecurityFeatures,
} from "../../../packages/ice/src/turn/credential.ts";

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

/** Realm to retry a 401 / 438 with ("" when the error is final). */
export function credentialRetryRealm(
  errorCode: number,
  nonce: Uint8Array,
  realm: string,
  sentRealm: string,
  currentRealm: string,
): string {
  const retry = credentialRetryOfChallenge(
    {
      errorCode,
      nonce: Buffer.from(nonce),
      realm: realm === "" ? undefined : realm,
      passwordAlgorithms: false,
    },
    sentRealm === ""
      ? { authenticated: false }
      : { authenticated: true, realm: sentRealm },
    currentRealm === "" ? undefined : currentRealm,
  );
  return retry?.realm ?? "";
}

/** Security Features bits of a NONCE (bit 0: password algorithms, bit 1: username anonymity, -1: no cookie). */
export function nonceSecurityFeatures(nonce: Uint8Array): number {
  const features = parseNonceSecurityFeatures(Buffer.from(nonce));
  if (!features) return -1;
  return (
    (features.passwordAlgorithms ? 1 : 0) + (features.usernameAnonymity ? 2 : 0)
  );
}
