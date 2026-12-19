// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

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
 * The DTLS 1.2 cipher suites of an association in preference order:
 * `Options.cipherSuites`, or {@link CipherSuiteList} (AES-128-GCM, then
 * ChaCha20-Poly1305) when it is omitted. A client offers them in this order.
 */
export const dtls12CipherSuites = (
  configured: readonly CipherSuites[] | undefined,
): readonly CipherSuites[] => configured ?? CipherSuiteList;

/**
 * Constructor check of `Options.cipherSuites`: a non-empty list of distinct
 * DTLS 1.2 suites of {@link CipherSuiteList}.
 * @see tests/handshake/server_cipher_suite.test.ts "cipherSuites %j is rejected in the constructor"
 */
export function assertDtls12CipherSuitesOption(
  configured: readonly number[] | undefined,
): void {
  if (configured === undefined) return;
  if (!Array.isArray(configured) || configured.length === 0) {
    throw new TypeError("cipherSuites must be a non-empty array");
  }
  for (let i = 0; i < configured.length; i++) {
    const suite = configured[i];
    if (!(CipherSuiteList as readonly number[]).includes(suite)) {
      throw new TypeError(
        `cipherSuites[${i}] (${suite}) is not a supported DTLS 1.2 cipher suite`,
      );
    }
    if (configured.indexOf(suite) !== i) {
      throw new TypeError(`cipherSuites[${i}] (${suite}) is a duplicate`);
    }
  }
}

/**
 * The DTLS 1.2 server's preference for a certificate key type: the suites of
 * `configured` (default AES-128-GCM, then ChaCha20-Poly1305) that
 * authenticate with that key type, in that order. The server picks the first
 * of these the client offers and ignores the client's order.
 */
// Test: tests/handshake/server_cipher_suite.test.ts "a %s certificate offered %s selects %s"
// Test: tests/handshake/server_cipher_suite.test.ts "a %s certificate with cipherSuites %s offered %s selects %s"
export const dtls12ServerCipherSuitePreference = (
  signature: SignatureAlgorithms | undefined,
  configured?: readonly CipherSuites[],
): CipherSuites[] =>
  dtls12CipherSuites(configured).filter(
    (suite) =>
      signature !== undefined &&
      Dtls12CipherSuiteSignature[suite] === signature,
  );
