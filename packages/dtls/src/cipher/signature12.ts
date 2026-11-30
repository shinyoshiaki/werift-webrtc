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

/**
 * `error.reason` message of an empty client Certificate (see also
 * {@link SERVER_SENT_NO_CERTIFICATE}), shared by the checks
 * at the Certificate (with `verifyRemoteCertificate`) and at the end of the
 * peer's flight, so both report the same reason.
 */
export const CLIENT_SENT_NO_CERTIFICATE =
  "certificateRequest: the client sent no certificate";
/** See {@link CLIENT_SENT_NO_CERTIFICATE}: the server's empty Certificate. */
export const SERVER_SENT_NO_CERTIFICATE = "server sent no certificate";

/**
 * A DTLS 1.2 handshake message failed peer authentication (signature,
 * Finished, required message or algorithm checks). Carries the fatal alert
 * the receiving side sends before ending the association.
 */
export class HandshakeVerificationError extends Error {
  /** The fatal alert the receiving side sends for this failure. */
  readonly alert: AlertDesc;

  constructor(alert: AlertDesc, message: string) {
    super(message);
    this.name = "HandshakeVerificationError";
    this.alert = alert;
  }
}

/**
 * SignatureAndHashAlgorithm / SignatureScheme code points this verifier
 * understands in a TLS 1.2 ServerKeyExchange / CertificateVerify, with the
 * certificate key type they require. A scheme is only accepted when this
 * side offered it (ClientHello signature_algorithms or CertificateRequest).
 */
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

/** 16-bit code point of a TLS 1.2 SignatureAndHashAlgorithm pair. */
export function signatureSchemeOf(pair: SignatureHash): number {
  return (pair.hash << 8) | pair.signature;
}

/** Signature algorithm the certificate key can produce in TLS 1.2. */
function signatureAlgorithmOfKey(key: KeyObject): number | undefined {
  switch (key.asymmetricKeyType) {
    case "rsa":
      return SignatureAlgorithm.rsa_1;
    case "ec":
      return SignatureAlgorithm.ecdsa_3;
  }
  return undefined;
}

/**
 * Decode the peer's DTLS 1.2 Certificate message. A body that does not parse
 * or a zero-length certificate entry fails with decode_error (RFC 5246
 * §7.4.2: `opaque ASN.1Cert<1..2^24-1>`), before the certificate is cached
 * or handed to `verifyRemoteCertificate`.
 * Test: tests/e2e/self12_peer_auth_signature.test.ts "a Certificate with an empty certificate entry fails with decode_error (both roles: %s receives it)"
 */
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

/**
 * Public key of the peer's end-entity certificate (DER). An RSA key over
 * {@link MAX_PEER_RSA_KEY_BITS} is refused before any signature is verified.
 * Test: tests/e2e/self12_peer_auth_signature.test.ts "a peer RSA key over 8192 bits is refused before its signature is verified"
 */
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

/**
 * Check that `scheme` was offered by this side and matches the certificate
 * key type, then verify `signature` over `data`.
 *
 * rsa_pkcs1_* is PKCS#1 v1.5 and ecdsa_* is DER-encoded, which is what
 * `createVerify` expects by default and what `CipherContext.signatureData` /
 * `generateKeySignature` produce; rsa_pss_rsae_* (offered by the dual-stack
 * ClientHello, RFC 8446 §4.2.3 also allows it in TLS 1.2) uses a salt as
 * long as the digest.
 */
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

/** Certificate key type each DTLS 1.2 ECDHE cipher suite requires. */
function signatureAlgorithmForSuite(cipherSuite: number): number | undefined {
  switch (cipherSuite) {
    case CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195:
      return SignatureAlgorithm.ecdsa_3;
    case CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199:
      return SignatureAlgorithm.rsa_1;
  }
  return undefined;
}

/**
 * The ServerECDHParams bytes of a ServerKeyExchange body
 * (`curve_type(1) || named_curve(2) || pubkey_len(1) || pubkey`), sliced
 * from the received bytes so the signed value never depends on re-encoding.
 */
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

/**
 * RFC 5246 §7.4.3 / RFC 8422 §5.4: verify the ServerKeyExchange signature
 * over `client_random || server_random || ServerECDHParams` with the server
 * certificate key, and check the key type against the selected cipher suite.
 */
export function verifyServerKeyExchangeSignature(args: {
  certDer: Buffer;
  clientRandom: Buffer;
  serverRandom: Buffer;
  /** Received ServerKeyExchange body (handshake fragment). */
  serverKeyExchangeBody: Buffer;
  hashAlgorithm: number;
  signatureAlgorithm: number;
  signature: Buffer;
  cipherSuite: number;
  /** signature_algorithms (16-bit schemes) this side offered in ClientHello. */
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

/**
 * RFC 5246 §7.4.8: verify the client CertificateVerify signature over the
 * handshake messages from ClientHello up to (not including) CertificateVerify.
 * `algorithm` is the 16-bit SignatureAndHashAlgorithm (hash << 8 | signature).
 */
export function verifyCertificateVerify12(args: {
  certDer: Buffer;
  transcript: Buffer;
  algorithm: number;
  signature: Buffer;
  /** supported_signature_algorithms (16-bit schemes) sent in CertificateRequest. */
  allowed: readonly number[];
}) {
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

/**
 * RFC 5246 §7.4.9: compare the peer's Finished verify_data with the value
 * computed from this side's transcript (constant time, length checked first).
 */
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
