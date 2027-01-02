import type { KeyObject } from "node:crypto";
import * as nodeCrypto from "node:crypto";

import {
  type CertificateNameAttribute,
  createSelfSignedCertificatePem,
} from "../../context/certificate";

/**
 * ML-DSA-44 (FIPS 204) for the experimental post-quantum peer authentication.
 * `node:crypto` only: Node.js 24.7+ built with OpenSSL 3.5+; check
 * {@link isMlDsa44Supported} first.
 */

/** `KeyObject.asymmetricKeyType` of an ML-DSA-44 key (absent from @types/node 22). */
const ML_DSA_44_KEY_TYPE = "ml-dsa-44";

/** The `node:crypto` ML-DSA API (Node.js 24.7+; absent from @types/node 22). */
interface MlDsaCrypto {
  generateKeyPairSync(type: "ml-dsa-44"): {
    publicKey: KeyObject;
    privateKey: KeyObject;
  };
}

const mlDsaCrypto = () => nodeCrypto as unknown as MlDsaCrypto;

/**
 * True when this runtime can create ML-DSA-44 keys (Node.js 24.7+ with
 * OpenSSL 3.5+; false on Node.js 22). Evaluated on every call by generating a
 * key pair (about 0.1 ms).
 */
export function isMlDsa44Supported(): boolean {
  try {
    mlDsaCrypto().generateKeyPairSync("ml-dsa-44");
    return true;
  } catch {
    return false;
  }
}

export function isMlDsa44Key(key: KeyObject): boolean {
  return (key.asymmetricKeyType as string | undefined) === ML_DSA_44_KEY_TYPE;
}

function generateMlDsa44KeyPair() {
  try {
    return mlDsaCrypto().generateKeyPairSync("ml-dsa-44");
  } catch (cause) {
    throw new Error(
      "ML-DSA-44 needs ML-DSA in node:crypto (Node.js 24.7+ with OpenSSL 3.5+)",
      { cause },
    );
  }
}

/**
 * New ML-DSA-44 key pair and its certificate: self-signed (RFC 9881), or
 * without a signature (`unsigned`, RFC 9925), which is ~2.4 KB smaller.
 * @see tests/pbt/mlDsa/mlDsaProperty.test.ts "only the unchanged signature of the certificate's key verifies"
 */
export function createMlDsa44Certificate({
  unsigned = false,
  name = [["CN", "werift"]],
}: {
  unsigned?: boolean;
  name?: [CertificateNameAttribute, string][];
} = {}): { certPem: string; keyPem: string } {
  const { publicKey, privateKey } = generateMlDsa44KeyPair();
  const notBefore = new Date();
  const certPem = createSelfSignedCertificatePem({
    publicKey,
    privateKey,
    signatureAlgorithm: unsigned ? "unsigned" : "ml-dsa-44",
    name,
    notBefore,
    notAfter: new Date(notBefore.getTime() + 10 * 365 * 24 * 60 * 60 * 1000),
  });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  return { certPem, keyPem };
}
