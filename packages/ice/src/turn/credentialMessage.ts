import type { Message } from "../stun/message";
import {
  type CredentialChallenge,
  type CredentialRetry,
  credentialRetryOfChallenge,
  type SentCredentials,
} from "./credential";

/**
 * Reads the attributes the long-term credential mechanism needs from an
 * error response. Kept out of credential.ts: `Message` is not buildable with
 * the Sans-I/O scriptc `--lib` build.
 */
export function credentialChallengeOf(response: Message): CredentialChallenge {
  const [errorCode] = response.getAttributeValue("ERROR-CODE") ?? [];
  return {
    errorCode,
    nonce: response.getAttributeValue("NONCE"),
    realm: response.getAttributeValue("REALM"),
    passwordAlgorithms:
      response.getAttributeValue("PASSWORD-ALGORITHMS") !== undefined,
  };
}

/**
 * {@link credentialRetryOfChallenge} for a STUN error response: whether a 401
 * / 438 allows one retry with new credentials, and with which realm and nonce.
 */
export function credentialRetryOf(
  response: Message,
  sent: SentCredentials,
  currentRealm: string | undefined,
): CredentialRetry | undefined {
  return credentialRetryOfChallenge(
    credentialChallengeOf(response),
    sent,
    currentRealm,
  );
}
