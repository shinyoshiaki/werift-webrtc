// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { AttributeKey } from "../stun/attributes";
import { Message } from "../stun/message";
import {
  type CredentialChallenge,
  type CredentialRetry,
  type CredentialRetryDecision,
  credentialRetryDecisionOfChallenge,
  type SentCredentials,
} from "./credential";

/** @see tests/turn/credential.test.ts "ワイヤ上の $name はリトライしない" */
function wireCountOf(message: Message, key: AttributeKey) {
  return Message.wireStateOf(message).wire.filter(
    (attribute) => attribute.kind === "known" && attribute.name === key,
  ).length;
}

/**
 * Reads the attributes the long-term credential mechanism needs from an
 * error response. Split from credential.ts while `Message` was not
 * buildable with the Sans-I/O scriptc `--lib` build; both files are Sans-I/O
 * now, and the split stays so the public import paths do not change.
 * @see tests/turn/credential.test.ts "credentialChallengeOf"
 */
export function credentialChallengeOf(response: Message): CredentialChallenge {
  const [errorCode] = response.getAttributeValue("ERROR-CODE") ?? [];
  return {
    errorCode,
    nonce: response.getAttributeValue("NONCE"),
    nonceCount: wireCountOf(response, "NONCE"),
    realm: response.getAttributeValue("REALM"),
    passwordAlgorithms: response.getAttributeValue("PASSWORD-ALGORITHMS"),
    passwordAlgorithmsCount: wireCountOf(response, "PASSWORD-ALGORITHMS"),
  };
}

/**
 * {@link credentialRetryDecisionOfChallenge} for a STUN error response:
 * whether a 401 / 438 allows one retry with new credentials, and with which
 * realm, nonce and password algorithm; otherwise why the error is final.
 */
export function credentialRetryDecisionOf(
  response: Message,
  sent: SentCredentials,
  currentRealm: string | undefined,
): CredentialRetryDecision {
  return credentialRetryDecisionOfChallenge(
    credentialChallengeOf(response),
    sent,
    currentRealm,
  );
}

/**
 * The retry {@link credentialRetryDecisionOf} allows, or undefined when the
 * error is final.
 */
export function credentialRetryOf(
  response: Message,
  sent: SentCredentials,
  currentRealm: string | undefined,
): CredentialRetry | undefined {
  const decision = credentialRetryDecisionOf(response, sent, currentRealm);
  return "retry" in decision ? decision.retry : undefined;
}
