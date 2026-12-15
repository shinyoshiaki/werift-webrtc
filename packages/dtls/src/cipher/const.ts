// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

export const SignatureAlgorithm = {
  rsa_1: 1,
  ecdsa_3: 3,
} as const;
export type SignatureAlgorithms =
  (typeof SignatureAlgorithm)[keyof typeof SignatureAlgorithm];

export const HashAlgorithm = {
  sha256_4: 4,
} as const;
export type HashAlgorithms = (typeof HashAlgorithm)[keyof typeof HashAlgorithm];

export type SignatureHash = {
  hash: HashAlgorithms;
  signature: SignatureAlgorithms;
};

export const CipherSuite = {
  TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195: 0xc02b, //49195,
  TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199: 0xc02f, //49199
  /** DTLS 1.2 ECDHE-RSA with AEAD_CHACHA20_POLY1305 (RFC 7905). */
  TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392: 0xcca8, //52392
  /** DTLS 1.2 ECDHE-ECDSA with AEAD_CHACHA20_POLY1305 (RFC 7905). */
  TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393: 0xcca9, //52393
  /** TLS 1.3 AES-128-GCM-SHA256 */
  TLS_AES_128_GCM_SHA256_0x1301: 0x1301,
} as const;
export type CipherSuites = (typeof CipherSuite)[keyof typeof CipherSuite];
/**
 * DTLS 1.2 cipher suites only (default negotiation list), in the order a
 * client offers them: AES-128-GCM first, ChaCha20-Poly1305 after it. Every
 * DTLS 1.2 ClientHello (1.2-only, dual-version and the DTLS 1.3 engine's
 * dual-version first ClientHello) offers this list.
 */
export const CipherSuiteList: CipherSuites[] = [
  CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195,
  CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199,
  CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393,
  CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
];

export const TLS13_CIPHER_SUITES = [
  CipherSuite.TLS_AES_128_GCM_SHA256_0x1301,
] as const;

export const NamedCurveAlgorithm = {
  x25519_29: 29,
  secp256r1_23: 23,
} as const;
export type NamedCurveAlgorithms =
  (typeof NamedCurveAlgorithm)[keyof typeof NamedCurveAlgorithm];
export const NamedCurveAlgorithmList: NamedCurveAlgorithms[] =
  Object.values(NamedCurveAlgorithm);

/**
 * DTLS 1.3-only hybrid post-quantum key exchange groups (TLS NamedGroup
 * codepoints). Kept out of {@link NamedCurveAlgorithm} so the DTLS 1.2
 * `supported_elliptic_curves` list and curve selection never see them.
 *
 * - `X25519MLKEM768` (0x11EC): ML-KEM-768 ‖ X25519 hybrid
 *   (draft-ietf-tls-ecdhe-mlkem; IANA TLS Supported Groups registry, value 4588).
 *   Needs ML-KEM-768 in `node:crypto` (Node.js 24.7+ with OpenSSL 3.5+); see
 *   `isX25519MLKEM768Supported()`.
 *
 * Only the key exchange is post-quantum: certificates, CertificateVerify and
 * the SDP fingerprint stay RSA / ECDSA.
 */
export const HybridNamedGroup = {
  X25519MLKEM768: 0x11ec,
} as const;
/** @enum */
export type HybridNamedGroups =
  (typeof HybridNamedGroup)[keyof typeof HybridNamedGroup];
/** Named groups a DTLS 1.3 key_share can use (`Options.namedGroups`). */
export type Dtls13NamedGroups = NamedCurveAlgorithms | HybridNamedGroups;

export const CurveType = { named_curve_3: 3 } as const;
export type CurveTypes = (typeof CurveType)[keyof typeof CurveType];

export const SignatureScheme = {
  rsa_pkcs1_sha256: 0x0401,
  ecdsa_secp256r1_sha256: 0x0403,
  /** TLS 1.3 RSA-PSS with RSAE keys */
  rsa_pss_rsae_sha256: 0x0804,
} as const;
export type SignatureSchemes =
  (typeof SignatureScheme)[keyof typeof SignatureScheme];

export const certificateTypes = [
  1, // clientCertificateTypeRSASign
  64, // clientCertificateTypeECDSASign
];

export const signatures = [
  { hash: HashAlgorithm.sha256_4, signature: SignatureAlgorithm.rsa_1 },
  { hash: HashAlgorithm.sha256_4, signature: SignatureAlgorithm.ecdsa_3 },
];

/**
 * Largest peer RSA modulus (bits) a DTLS signature is verified with (as Go's
 * crypto/tls and pion/dtls): a larger key would let a peer make this side
 * spend CPU before any check fails.
 * @see tests/e2e/self12_peer_auth_signature.test.ts "a peer RSA key over 8192 bits is refused before its signature is verified"
 */
export const MAX_PEER_RSA_KEY_BITS = 8192;
