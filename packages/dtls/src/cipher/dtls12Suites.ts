import {
  CipherSuite,
  CipherSuiteList,
  type CipherSuites,
  SignatureAlgorithm,
  type SignatureAlgorithms,
} from "./const";

/**
 * Signature algorithm (certificate key type) each DTLS 1.2 cipher suite
 * authenticates with. The client checks the ServerKeyExchange signature
 * against it; the server picks from the suites of its own key type.
 */
export const Dtls12CipherSuiteSignature: Readonly<
  Record<number, SignatureAlgorithms>
> = Object.freeze({
  [CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195]:
    SignatureAlgorithm.ecdsa_3,
  [CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199]:
    SignatureAlgorithm.rsa_1,
  [CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393]:
    SignatureAlgorithm.ecdsa_3,
  [CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392]:
    SignatureAlgorithm.rsa_1,
});

/**
 * The DTLS 1.2 server's preference for a certificate key type: AES-128-GCM,
 * then ChaCha20-Poly1305. The server picks the first of these the client
 * offers and ignores the client's order.
 */
// Test: tests/handshake/server_cipher_suite.test.ts "a %s certificate offered %s selects %s"
export const dtls12ServerCipherSuitePreference = (
  signature: SignatureAlgorithms | undefined,
): CipherSuites[] =>
  CipherSuiteList.filter(
    (suite) =>
      signature !== undefined &&
      Dtls12CipherSuiteSignature[suite] === signature,
  );
