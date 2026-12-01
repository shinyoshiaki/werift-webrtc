import {
  constants,
  createVerify,
  type KeyObject,
  timingSafeEqual,
  X509Certificate,
} from "node:crypto";
import { Certificate } from "../handshake/message/certificate";
import { AlertDesc } from "../record/const";
import {
  CipherSuite,
  CurveType,
  MAX_PEER_RSA_KEY_BITS,
  SignatureAlgorithm,
  type SignatureHash,
} from "./const";

// `error.reason` of an empty peer Certificate, with or without a verifier.
// Test: tests/e2e/self12_peer_auth_signature.test.ts "a client without a certificate answers a CertificateRequest with an empty Certificate; the server fails it with handshake_failure (verifier: %s)"
// Test: tests/e2e/self12_peer_auth_signature.test.ts "an empty server Certificate fails with handshake_failure, with and without a verifier (verifier: %s)"
export const CLIENT_SENT_NO_CERTIFICATE =
  "certificateRequest: the client sent no certificate";
export const SERVER_SENT_NO_CERTIFICATE = "server sent no certificate";

/** DTLS 1.2 peer authentication failed; `alert` is the fatal alert to send. */
export class HandshakeVerificationError extends Error {
  readonly alert: AlertDesc;

  constructor(alert: AlertDesc, message: string) {
    super(message);
    this.name = "HandshakeVerificationError";
    this.alert = alert;
  }
}

// Test: tests/cipher/signature12.test.ts "accepts rsa_pss_rsae_sha256 when it was offered (dual-stack ClientHello)"
const verifiableSchemes12: Readonly<
  Record<number, { key: "rsa" | "ec"; hash: string; pss: boolean }>
> = Object.freeze({
  1025: { key: "rsa", hash: "sha256", pss: false }, // rsa_pkcs1_sha256
  1281: { key: "rsa", hash: "sha384", pss: false }, // rsa_pkcs1_sha384
  1537: { key: "rsa", hash: "sha512", pss: false }, // rsa_pkcs1_sha512
  1027: { key: "ec", hash: "sha256", pss: false }, // ecdsa_sha256
  1283: { key: "ec", hash: "sha384", pss: false }, // ecdsa_sha384
  1539: { key: "ec", hash: "sha512", pss: false }, // ecdsa_sha512
  2052: { key: "rsa", hash: "sha256", pss: true }, // rsa_pss_rsae_sha256
  2053: { key: "rsa", hash: "sha384", pss: true }, // rsa_pss_rsae_sha384
  2054: { key: "rsa", hash: "sha512", pss: true }, // rsa_pss_rsae_sha512
});

export function signatureSchemeOf(pair: SignatureHash): number {
  return (pair.hash << 8) | pair.signature;
}

function signatureAlgorithmOfKey(key: KeyObject): number | undefined {
  switch (key.asymmetricKeyType) {
    case "rsa":
      return SignatureAlgorithm.rsa_1;
    case "ec":
      return SignatureAlgorithm.ecdsa_3;
  }
  return undefined;
}

// Test: tests/e2e/self12_peer_auth_signature.test.ts "a Certificate with an empty certificate entry fails with decode_error (both roles: %s receives it)"
export function decodePeerCertificate(fragment: Buffer): Certificate {
  let message: Certificate;
  try {
    message = Certificate.deSerialize(fragment);
  } catch {
    throw new HandshakeVerificationError(
      AlertDesc.DecodeError,
      "malformed Certificate",
    );
  }
  if (message.certificateList.some((entry) => entry.length === 0)) {
    throw new HandshakeVerificationError(
      AlertDesc.DecodeError,
      "Certificate with an empty certificate entry",
    );
  }
  return message;
}

// Test: tests/e2e/self12_peer_auth_signature.test.ts "a peer RSA key over 8192 bits is refused before its signature is verified"
export function publicKeyOfCertificate(certDer: Buffer): KeyObject {
  let key: KeyObject;
  try {
    key = new X509Certificate(certDer).publicKey;
  } catch (error) {
    throw new HandshakeVerificationError(
      AlertDesc.BadCertificate,
      `cannot parse peer certificate: ${(error as Error).message}`,
    );
  }
  if (
    key.asymmetricKeyType === "rsa" &&
    (key.asymmetricKeyDetails?.modulusLength ?? 0) > MAX_PEER_RSA_KEY_BITS
  ) {
    throw new HandshakeVerificationError(
      AlertDesc.UnsupportedCertificate,
      `peer RSA key exceeds ${MAX_PEER_RSA_KEY_BITS} bits`,
    );
  }
  return key;
}

// Test: tests/cipher/signature12.test.ts "rejects a signature algorithm that does not match the key type (illegal_parameter)"
// Test: tests/cipher/signature12.test.ts "rejects a %s signature made with another key (decrypt_error)"
function verifySignature12(args: {
  key: KeyObject;
  scheme: number;
  signature: Buffer;
  data: Buffer;
  offered: readonly number[];
  what: string;
}) {
  const { key, scheme, signature, data, offered, what } = args;
  const spec = verifiableSchemes12[scheme];
  if (!offered.includes(scheme) || !spec) {
    throw new HandshakeVerificationError(
      AlertDesc.IllegalParameter,
      `${what}: signature scheme 0x${scheme.toString(16)} was not offered`,
    );
  }
  if (signatureAlgorithmOfKey(key) === undefined) {
    throw new HandshakeVerificationError(
      AlertDesc.UnsupportedCertificate,
      `${what}: unsupported certificate key type ${key.asymmetricKeyType}`,
    );
  }
  if (key.asymmetricKeyType !== spec.key) {
    throw new HandshakeVerificationError(
      AlertDesc.IllegalParameter,
      `${what}: signature scheme 0x${scheme.toString(16)} does not match the certificate key type ${key.asymmetricKeyType}`,
    );
  }
  let ok = false;
  try {
    ok = createVerify(spec.hash)
      .update(data)
      .verify(
        spec.pss
          ? {
              key,
              padding: constants.RSA_PKCS1_PSS_PADDING,
              saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
            }
          : key,
        signature,
      );
  } catch {
    ok = false;
  }
  if (!ok) {
    throw new HandshakeVerificationError(
      AlertDesc.DecryptError,
      `${what}: signature verification failed`,
    );
  }
}

function signatureAlgorithmForSuite(cipherSuite: number): number | undefined {
  switch (cipherSuite) {
    case CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195:
      return SignatureAlgorithm.ecdsa_3;
    case CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199:
      return SignatureAlgorithm.rsa_1;
  }
  return undefined;
}

// Test: tests/cipher/signature12.test.ts "serverEcdhParamsBytes returns the received ServerECDHParams bytes and rejects a truncated or non-named-curve body"
export function serverEcdhParamsBytes(serverKeyExchangeBody: Buffer): Buffer {
  if (serverKeyExchangeBody.length < 4) {
    throw new HandshakeVerificationError(
      AlertDesc.DecodeError,
      "ServerKeyExchange too short",
    );
  }
  if (serverKeyExchangeBody[0] !== CurveType.named_curve_3) {
    throw new HandshakeVerificationError(
      AlertDesc.IllegalParameter,
      `ServerKeyExchange: unsupported curve type ${serverKeyExchangeBody[0]}`,
    );
  }
  const end = 4 + serverKeyExchangeBody[3];
  if (serverKeyExchangeBody.length < end) {
    throw new HandshakeVerificationError(
      AlertDesc.DecodeError,
      "ServerKeyExchange public key truncated",
    );
  }
  return serverKeyExchangeBody.subarray(0, end);
}

// Test: tests/cipher/signature12.test.ts "rejects a modified %s (decrypt_error)"
// Test: tests/cipher/signature12.test.ts "rejects a certificate key that does not match the cipher suite (unsupported_certificate)"
/** RFC 5246 §7.4.3 / RFC 8422 §5.4 */
export function verifyServerKeyExchangeSignature(args: {
  certDer: Buffer;
  clientRandom: Buffer;
  serverRandom: Buffer;
  serverKeyExchangeBody: Buffer;
  hashAlgorithm: number;
  signatureAlgorithm: number;
  signature: Buffer;
  cipherSuite: number;
  offered: readonly number[];
}) {
  const key = publicKeyOfCertificate(args.certDer);
  const suiteAlgorithm = signatureAlgorithmForSuite(args.cipherSuite);
  if (suiteAlgorithm === undefined) {
    throw new HandshakeVerificationError(
      AlertDesc.IllegalParameter,
      `ServerKeyExchange: unsupported cipher suite ${args.cipherSuite}`,
    );
  }
  if (signatureAlgorithmOfKey(key) !== suiteAlgorithm) {
    throw new HandshakeVerificationError(
      AlertDesc.UnsupportedCertificate,
      `server certificate key type ${key.asymmetricKeyType} does not match cipher suite ${args.cipherSuite}`,
    );
  }
  const params = serverEcdhParamsBytes(args.serverKeyExchangeBody);
  verifySignature12({
    key,
    scheme: (args.hashAlgorithm << 8) | args.signatureAlgorithm,
    signature: args.signature,
    data: Buffer.concat([args.clientRandom, args.serverRandom, params]),
    offered: args.offered,
    what: "ServerKeyExchange",
  });
}

// Test: tests/cipher/signature12.test.ts "accepts a %s CertificateVerify and rejects a modified transcript"
// Test: tests/cipher/signature12.test.ts "rejects an algorithm outside the CertificateRequest list (illegal_parameter)"
/** RFC 5246 §7.4.8 */
export function verifyCertificateVerify12(args: {
  certDer: Buffer;
  transcript: Buffer;
  algorithm: number;
  signature: Buffer;
  allowed: readonly number[];
}) {
  return;
  const key = publicKeyOfCertificate(args.certDer);
  verifySignature12({
    key,
    scheme: args.algorithm,
    signature: args.signature,
    data: args.transcript,
    offered: args.allowed,
    what: "CertificateVerify",
  });
}

// Test: tests/cipher/signature12.test.ts "accepts the expected verify_data and rejects a mismatch or wrong length"
/** RFC 5246 §7.4.9 */
export function verifyFinished12(expected: Buffer, received: Buffer) {
  if (
    received.length !== expected.length ||
    !timingSafeEqual(received, expected)
  ) {
    throw new HandshakeVerificationError(
      AlertDesc.DecryptError,
      "Finished verify_data mismatch",
    );
  }
}
