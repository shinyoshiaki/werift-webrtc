// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import {
  NONCE_COOKIE,
  type PasswordAlgorithm,
  parsePasswordAlgorithms,
  supportedPasswordAlgorithmOf,
} from "../../../ice-server/src/turn/passwordAlgorithm";

export { NONCE_COOKIE, parsePasswordAlgorithms };

/** STUN Security Features a server announced in its nonce cookie. */
export interface NonceSecurityFeatures {
  /** Bit 0: PASSWORD-ALGORITHMS / PASSWORD-ALGORITHM negotiation. */
  passwordAlgorithms: boolean;
  /** Bit 1: USERHASH instead of USERNAME. */
  usernameAnonymity: boolean;
}

/**
 * Security Features of a NONCE that starts with the nonce cookie: "obMatJos2"
 * followed by 4 base64 characters encoding the 24-bit feature set
 * (RFC 8489 §9.2, §18.1). Undefined for a NONCE without the cookie, which
 * announces no feature.
 *
 * RFC 8489 numbers the bits from the most significant side in §9.2 and, as
 * corrected by erratum 6290, from the least significant side in §18.1. Both
 * readings are accepted so a feature is never missed: the client cannot use
 * either feature, and the other positions are unassigned.
 */
export function parseNonceSecurityFeatures(
  nonce: Buffer,
): NonceSecurityFeatures | undefined {
  const text = nonce.toString("latin1");
  if (!text.startsWith(NONCE_COOKIE)) {
    return undefined;
  }
  const encoded = text.slice(NONCE_COOKIE.length, NONCE_COOKIE.length + 4);
  // A malformed feature set cannot be trusted to announce nothing.
  if (!/^[A-Za-z0-9+/]{4}$/.test(encoded)) {
    return { passwordAlgorithms: true, usernameAnonymity: true };
  }
  const bits = Buffer.from(encoded, "base64").readUIntBE(0, 3);
  const bit = (n: number) =>
    (bits & (1 << n)) !== 0 || (bits & (1 << (23 - n))) !== 0;
  return { passwordAlgorithms: bit(0), usernameAnonymity: bit(1) };
}

/** The long-term credentials a request was sent with. */
export interface SentCredentials {
  /** The request carried MESSAGE-INTEGRITY or MESSAGE-INTEGRITY-SHA256. */
  authenticated: boolean;
  /** REALM the request was signed with, when authenticated. */
  realm?: string;
}

/** The password algorithm a challenge's PASSWORD-ALGORITHMS led to. */
export interface PasswordAlgorithmNegotiation {
  /** PASSWORD-ALGORITHMS of the challenge, echoed unchanged. */
  passwordAlgorithms: Buffer;
  /** The first algorithm of the list werift implements. */
  algorithm: PasswordAlgorithm;
}

/** Realm and nonce to sign the retry of a challenged request with. */
export interface CredentialRetry {
  realm: string;
  nonce: Buffer;
  /** Undefined when the challenge has no PASSWORD-ALGORITHMS. */
  passwordAlgorithm?: PasswordAlgorithmNegotiation;
}

/**
 * The credentials to retry with, or why the error is final.
 * @see tests/ice/turn-long-term-credential.test.ts "TURN credential retry diagnostics"
 */
export type CredentialRetryDecision =
  | { retry: CredentialRetry }
  | { reason: string };

/**
 * The attributes of a 401 / 438 error response that the long-term credential
 * mechanism looks at. `credentialChallengeOf` in `credentialMessage.ts` reads
 * them from a STUN `Message`; this file stays free of `Message` so that it is
 * buildable with the Sans-I/O scriptc `--lib` build.
 */
export interface CredentialChallenge {
  /** ERROR-CODE number, undefined without ERROR-CODE. */
  errorCode?: number;
  /** The first NONCE, undefined without NONCE. */
  nonce?: Buffer;
  /** How many NONCE attributes the response carries on the wire. */
  nonceCount: number;
  /** REALM, undefined without REALM. */
  realm?: string;
  /** The first PASSWORD-ALGORITHMS, undefined without it. */
  passwordAlgorithms?: Buffer;
  /** How many PASSWORD-ALGORITHMS attributes the response carries on the wire. */
  passwordAlgorithmsCount: number;
}

/**
 * The Security Features of a 401/438 (RFC 8489 §9.2.5): the password
 * algorithm to retry with, none (RFC 5389 style), or why there is no retry.
 * USERHASH (username anonymity) is not implemented.
 * @see tests/turn/credential.test.ts "$name の PASSWORD-ALGORITHMS では最初に対応している algorithm を選ぶ"
 * @see tests/turn/credential.test.ts "$name ではリトライしない理由を返す"
 */
function passwordAlgorithmOf(
  challenge: CredentialChallenge,
  nonce: Buffer,
): { negotiation?: PasswordAlgorithmNegotiation } | { reason: string } {
  const features = parseNonceSecurityFeatures(nonce);
  const passwordAlgorithms = challenge.passwordAlgorithms;
  if (features?.passwordAlgorithms && passwordAlgorithms === undefined) {
    return {
      reason:
        "nonce cookie announces password algorithms without PASSWORD-ALGORITHMS",
    };
  }
  if (features?.usernameAnonymity) {
    return { reason: "nonce cookie announces username anonymity" };
  }
  if (passwordAlgorithms === undefined) {
    return {};
  }
  if (challenge.passwordAlgorithmsCount !== 1) {
    return { reason: "duplicate PASSWORD-ALGORITHMS" };
  }
  const entries = parsePasswordAlgorithms(passwordAlgorithms);
  if (!entries) {
    return { reason: "malformed PASSWORD-ALGORITHMS" };
  }
  for (const entry of entries) {
    const algorithm = supportedPasswordAlgorithmOf(entry);
    if (algorithm !== undefined) {
      return { negotiation: { passwordAlgorithms, algorithm } };
    }
  }
  return { reason: "PASSWORD-ALGORITHMS lists no supported algorithm" };
}

/**
 * Decide whether a 401 (Unauthenticated) or 438 (Stale Nonce) error response
 * allows one retry with new credentials (RFC 8489 §9.2.5), and with which
 * realm, nonce and password algorithm; otherwise say why the error is final.
 * `credentialRetryDecisionOf` in `credentialMessage.ts` applies this to a STUN
 * `Message`.
 *
 * - NONCE is required, once, and the Security Features must allow the retry
 *   (passwordAlgorithmOf).
 * - 401 to an unauthenticated request (the first Allocate): retry with the
 *   REALM and NONCE of the response.
 * - 401 to an authenticated request: the username and password never change,
 *   so only a new REALM allows the retry.
 * - 438: retry with the new NONCE and the current realm, which a REALM in
 *   the response must not contradict.
 * @see tests/turn/credential.test.ts "credentialRetryDecisionOfChallenge"
 */
export function credentialRetryDecisionOfChallenge(
  challenge: CredentialChallenge,
  sent: SentCredentials,
  currentRealm: string | undefined,
): CredentialRetryDecision {
  const errorCode = challenge.errorCode;
  if (errorCode !== 401 && errorCode !== 438) {
    return { reason: `error code ${errorCode} is not 401 or 438` };
  }

  const nonce = challenge.nonce;
  if (!nonce?.length) {
    return { reason: "no NONCE" };
  }
  if (challenge.nonceCount !== 1) {
    return { reason: "duplicate NONCE" };
  }
  const features = passwordAlgorithmOf(challenge, nonce);
  if ("reason" in features) {
    return features;
  }
  const passwordAlgorithm = features.negotiation;

  const realm = challenge.realm;
  if (errorCode === 401) {
    if (!realm) {
      return { reason: "401 without REALM" };
    }
    if (sent.authenticated && realm === sent.realm) {
      return { reason: "401 with the REALM the request was signed with" };
    }
    return { retry: { realm, nonce, passwordAlgorithm } };
  }

  if (!currentRealm) {
    return { reason: "438 without a current REALM" };
  }
  if (realm !== undefined && realm !== currentRealm) {
    return { reason: "438 with another REALM" };
  }
  return { retry: { realm: currentRealm, nonce, passwordAlgorithm } };
}

/**
 * The retry {@link credentialRetryDecisionOfChallenge} allows, or undefined
 * when the error is final.
 */
export function credentialRetryOfChallenge(
  challenge: CredentialChallenge,
  sent: SentCredentials,
  currentRealm: string | undefined,
): CredentialRetry | undefined {
  const decision = credentialRetryDecisionOfChallenge(
    challenge,
    sent,
    currentRealm,
  );
  return "retry" in decision ? decision.retry : undefined;
}
