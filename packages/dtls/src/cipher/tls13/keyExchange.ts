import type { KeyObject } from "node:crypto";
import * as nodeCrypto from "node:crypto";

import {
  encodeDerBitString,
  encodeDerOid,
  encodeDerSequence,
} from "../../imports/common";
import {
  type Dtls13NamedGroups,
  HybridNamedGroup,
  NamedCurveAlgorithm,
  type NamedCurveAlgorithms,
} from "../const";
import { generateKeyPair } from "../namedCurve";
import { prfPreMasterSecret } from "../prf";

/**
 * DTLS 1.3 key_share key exchange (RFC 8446 §4.2.8 / §7.4) over ECDHE groups
 * (X25519, P-256) and the hybrid X25519MLKEM768 KEM group
 * (draft-ietf-tls-ecdhe-mlkem; NamedGroup 0x11EC).
 *
 * Three steps cover both ECDH (symmetric) and KEM (asymmetric):
 * 1. client: {@link createClientKeyShare} → key_exchange for ClientHello + secret
 * 2. server: {@link createServerKeyShare} → key_exchange for ServerHello + shared secret
 *    (ECDH: ephemeral key pair + DH; hybrid: ML-KEM encapsulate + X25519 DH)
 * 3. client: {@link deriveClientSharedSecret} → shared secret
 *    (ECDH: DH; hybrid: ML-KEM decapsulate + X25519 DH)
 *
 * X25519MLKEM768 wire layout (ML-KEM first, unlike SecP256r1MLKEM768):
 * - client key_exchange: ML-KEM-768 encapsulation key (1184) ‖ X25519 public (32) = 1216
 * - server key_exchange: ML-KEM-768 ciphertext (1088) ‖ X25519 public (32) = 1120
 * - shared secret (key schedule IKM): ML-KEM shared secret (32) ‖ X25519 shared secret (32) = 64
 *
 * ML-KEM comes from `node:crypto` only (Node.js 24.7+ built with OpenSSL 3.5+);
 * check {@link isX25519MLKEM768Supported} first.
 */

/** ML-KEM-768 encapsulation key length (FIPS 203). */
export const MLKEM768_ENCAPSULATION_KEY_LENGTH = 1184;
/** ML-KEM-768 ciphertext length (FIPS 203). */
export const MLKEM768_CIPHERTEXT_LENGTH = 1088;
/** ML-KEM shared secret length (FIPS 203). */
export const MLKEM_SHARED_SECRET_LENGTH = 32;
const X25519_KEY_LENGTH = 32;
/** X25519MLKEM768 client key_exchange length (encapsulation key ‖ X25519). */
export const X25519MLKEM768_CLIENT_SHARE_LENGTH =
  MLKEM768_ENCAPSULATION_KEY_LENGTH + X25519_KEY_LENGTH;
/** X25519MLKEM768 server key_exchange length (ciphertext ‖ X25519). */
export const X25519MLKEM768_SERVER_SHARE_LENGTH =
  MLKEM768_CIPHERTEXT_LENGTH + X25519_KEY_LENGTH;

/** id-alg-ml-kem-768 (NIST CSOR, RFC 9935 SubjectPublicKeyInfo). */
const mlKem768Oid = "2.16.840.1.101.3.4.4.2";
/**
 * SubjectPublicKeyInfo DER prefix for a raw ML-KEM-768 encapsulation key.
 * SPKI import works on every Node.js release with ML-KEM (the `raw-public`
 * key format came later) and runs the FIPS 203 §7.2 modulus check.
 */
const mlKem768PublicKeyPrefix = encodeDerSequence(
  encodeDerSequence(encodeDerOid(mlKem768Oid)),
  encodeDerBitString(Buffer.alloc(MLKEM768_ENCAPSULATION_KEY_LENGTH)),
).subarray(0, -MLKEM768_ENCAPSULATION_KEY_LENGTH);

/** The `node:crypto` ML-KEM API (Node.js 24.7+; absent from @types/node 22). */
interface MlKemCrypto {
  generateKeyPairSync(type: "ml-kem-768"): {
    publicKey: KeyObject;
    privateKey: KeyObject;
  };
  encapsulate(key: KeyObject): { sharedKey: Buffer; ciphertext: Buffer };
  decapsulate(key: KeyObject, ciphertext: Buffer): Buffer;
}

/**
 * Typed view of `node:crypto`'s ML-KEM functions, or undefined when the
 * runtime lacks them (Node.js 22, Node.js linked to OpenSSL < 3.5).
 */
function mlKemCrypto(): MlKemCrypto | undefined {
  const api = nodeCrypto as unknown as Partial<MlKemCrypto>;
  if (
    typeof api.encapsulate !== "function" ||
    typeof api.decapsulate !== "function"
  ) {
    return undefined;
  }
  return api as MlKemCrypto;
}

function requireMlKem(): MlKemCrypto {
  const api = mlKemCrypto();
  if (!api) {
    throw new Error(
      "X25519MLKEM768 needs ML-KEM-768 in node:crypto (Node.js 24.7+ with OpenSSL 3.5+)",
    );
  }
  return api;
}

/**
 * True when this runtime can run the X25519MLKEM768 hybrid key exchange
 * (`node:crypto` has `encapsulate` / `decapsulate` and can generate an
 * ML-KEM-768 key pair). False on Node.js 22 and on Node.js linked to
 * OpenSSL < 3.5. Evaluated on every call (no process-wide cache).
 * @see tests/cipher/tls13/keyExchange.test.ts "isX25519MLKEM768Supported reports the ML-KEM-768 runtime support"
 */
export function isX25519MLKEM768Supported(): boolean {
  const api = mlKemCrypto();
  if (!api) return false;
  try {
    api.generateKeyPairSync("ml-kem-768");
    return true;
  } catch {
    return false;
  }
}

/** True for hybrid (KEM-based) groups such as X25519MLKEM768. */
export function isHybridNamedGroup(group: number): boolean {
  return group === HybridNamedGroup.X25519MLKEM768;
}

/** Every group the DTLS 1.3 key_share supports. */
export const DTLS13_NAMED_GROUPS: readonly Dtls13NamedGroups[] = [
  NamedCurveAlgorithm.x25519_29,
  NamedCurveAlgorithm.secp256r1_23,
  HybridNamedGroup.X25519MLKEM768,
];

/** Default DTLS 1.3 group preference (unchanged: X25519 then P-256). */
export const DEFAULT_DTLS13_NAMED_GROUPS: readonly Dtls13NamedGroups[] = [
  NamedCurveAlgorithm.x25519_29,
  NamedCurveAlgorithm.secp256r1_23,
];

/**
 * Validate a `namedGroups` option: every entry is a DTLS 1.3 group, no
 * duplicates, and a hybrid group only when the runtime supports it. Throws
 * instead of silently dropping an unsupported group (a caller that wants to
 * drop it builds the list from {@link isX25519MLKEM768Supported}).
 * @param hybridSupported runtime check (test seam; default {@link isX25519MLKEM768Supported})
 * @see tests/cipher/tls13/keyExchange.test.ts "assertDtls13NamedGroups rejects X25519MLKEM768 on a runtime without ML-KEM"
 */
export function assertDtls13NamedGroups(
  groups: readonly number[],
  hybridSupported: () => boolean = isX25519MLKEM768Supported,
): void {
  const seen = new Set<number>();
  for (const group of groups) {
    if (!DTLS13_NAMED_GROUPS.includes(group as Dtls13NamedGroups)) {
      throw new Error(
        `namedGroups: unsupported DTLS 1.3 named group 0x${group.toString(16)}`,
      );
    }
    if (seen.has(group)) {
      throw new Error(
        `namedGroups: duplicate named group 0x${group.toString(16)}`,
      );
    }
    seen.add(group);
  }
  if (groups.some(isHybridNamedGroup) && !hybridSupported()) {
    throw new Error(
      "namedGroups: X25519MLKEM768 (0x11ec) needs ML-KEM-768 in node:crypto (Node.js 24.7+ with OpenSSL 3.5+); this runtime has none. Check isX25519MLKEM768Supported() and drop the group to fall back to X25519 / P-256",
    );
  }
}

/**
 * Validate a `keyShareGroups` option against the `namedGroups` in use
 * (`DEFAULT_DTLS13_NAMED_GROUPS` when unset): not empty, no duplicates, every
 * entry one of the named groups (so a hybrid entry already passed the
 * runtime check of {@link assertDtls13NamedGroups}), and in namedGroups
 * order (a subsequence, gaps allowed), because the key_share entries must
 * follow the supported_groups order (RFC 8446 §4.2.8). Throws.
 * @see tests/cipher/tls13/keyExchange.test.ts "assertDtls13KeyShareGroups rejects %s"
 */
export function assertDtls13KeyShareGroups(
  keyShareGroups: readonly number[],
  namedGroups: readonly number[] = DEFAULT_DTLS13_NAMED_GROUPS,
  hybridSupported: () => boolean = isX25519MLKEM768Supported,
): void {
  if (keyShareGroups.length === 0) {
    throw new Error(
      "keyShareGroups: empty; omit it for the default, or list at least one of namedGroups",
    );
  }
  const seen = new Set<number>();
  let previousIndex = -1;
  for (const group of keyShareGroups) {
    if (seen.has(group)) {
      throw new Error(
        `keyShareGroups: duplicate named group 0x${group.toString(16)}`,
      );
    }
    seen.add(group);
    const index = namedGroups.indexOf(group);
    if (index < 0) {
      throw new Error(
        `keyShareGroups: 0x${group.toString(16)} is not in namedGroups; a key share is only sent for a group the ClientHello lists`,
      );
    }
    // RFC 8446 §4.2.8: KeyShareEntry values MUST appear in the same order as
    // in supported_groups (namedGroups); a server may abort with
    // illegal_parameter otherwise.
    if (index < previousIndex) {
      throw new Error(
        `keyShareGroups: 0x${group.toString(16)} comes before 0x${namedGroups[previousIndex]!.toString(16)} in namedGroups; list the key shares in namedGroups order (RFC 8446 §4.2.8)`,
      );
    }
    previousIndex = index;
  }
  assertDtls13NamedGroups(keyShareGroups, hybridSupported);
}

/**
 * Groups the client puts in the first ClientHello key_share:
 * `keyShareGroups` when given (validated to follow the `groups` order, as
 * RFC 8446 §4.2.8 requires); otherwise, when a hybrid group
 * leads and a classic (ECDHE) group follows, only the first classic group
 * (the hybrid group stays first in supported_groups, and a server that
 * prefers it asks for it with a HelloRetryRequest, so the first ClientHello
 * fits one datagram, ~250 bytes, for servers that refuse a fragmented first
 * ClientHello); a hybrid-only list (required mode) sends its one share;
 * otherwise only the preferred group (unchanged classic behavior).
 * @see tests/cipher/tls13/keyExchange.test.ts "initialKeyShareGroups: %s"
 * @see tests/e2e/self13_hybrid.test.ts "client hybrid preferred × classic server: X25519 share from the first ClientHello, no HRR"
 */
export function initialKeyShareGroups(
  groups: readonly Dtls13NamedGroups[],
  keyShareGroups?: readonly Dtls13NamedGroups[],
): Dtls13NamedGroups[] {
  if (keyShareGroups?.length) return [...keyShareGroups];
  const [first] = groups;
  if (first === undefined) return [];
  if (!isHybridNamedGroup(first)) return [first];
  const classic = groups.find((g) => !isHybridNamedGroup(g));
  return classic === undefined ? [first] : [classic];
}

/** Client side of a key_share: what was sent and the secret to finish it. */
export interface ClientKeyShare {
  group: Dtls13NamedGroups;
  /** key_exchange sent in the ClientHello KeyShareEntry. */
  keyExchange: Buffer;
  /** ECDHE private key (X25519 / P-256 raw, or the X25519 half of a hybrid). */
  ecdhPrivateKey: Buffer;
  /** ML-KEM decapsulation key (hybrid only). */
  mlKemPrivateKey?: KeyObject;
}

/** Server side of a key_share: ServerHello key_exchange and the shared secret. */
export interface ServerKeyShare {
  keyExchange: Buffer;
  sharedSecret: Buffer;
}

function ecdheGroupOf(group: number): NamedCurveAlgorithms {
  switch (group) {
    case NamedCurveAlgorithm.x25519_29:
    case NamedCurveAlgorithm.secp256r1_23:
      return group;
    case HybridNamedGroup.X25519MLKEM768:
      return NamedCurveAlgorithm.x25519_29;
    default:
      throw new Error(
        `key_share: unsupported named group 0x${group.toString(16)}`,
      );
  }
}

/** Import a peer ML-KEM-768 encapsulation key (FIPS 203 §7.2 checks). */
function importMlKemEncapsulationKey(raw: Buffer): KeyObject {
  if (raw.length !== MLKEM768_ENCAPSULATION_KEY_LENGTH) {
    throw new Error(
      `illegal_parameter: ML-KEM-768 encapsulation key length ${raw.length} (expected ${MLKEM768_ENCAPSULATION_KEY_LENGTH})`,
    );
  }
  try {
    return nodeCrypto.createPublicKey({
      key: Buffer.concat([mlKem768PublicKeyPrefix, raw]),
      format: "der",
      type: "spki",
    });
  } catch (e) {
    throw new Error(
      `illegal_parameter: ML-KEM-768 encapsulation key failed the modulus check (${e instanceof Error ? e.message : String(e)})`,
    );
  }
}

/** Raw ML-KEM-768 encapsulation key of a generated key pair. */
function exportMlKemEncapsulationKey(publicKey: KeyObject): Buffer {
  const spki = publicKey.export({ format: "der", type: "spki" });
  const prefix = spki.subarray(
    0,
    spki.length - MLKEM768_ENCAPSULATION_KEY_LENGTH,
  );
  if (!prefix.equals(mlKem768PublicKeyPrefix)) {
    throw new Error("ML-KEM-768 public key has an unexpected SPKI encoding");
  }
  return Buffer.from(spki.subarray(prefix.length));
}

/**
 * Step 1 (client): generate the key_share for `group`. Every call makes a
 * fresh key pair (one ML-KEM key pair per ClientHello share, never reused).
 * @see tests/cipher/tls13/keyExchange.test.ts "X25519MLKEM768 client and server derive the same 64-byte secret, ML-KEM secret first"
 */
export function createClientKeyShare(group: Dtls13NamedGroups): ClientKeyShare {
  const ecdh = generateKeyPair(ecdheGroupOf(group));
  if (!isHybridNamedGroup(group)) {
    return {
      group,
      keyExchange: ecdh.publicKey,
      ecdhPrivateKey: ecdh.privateKey,
    };
  }
  const mlKem = requireMlKem().generateKeyPairSync("ml-kem-768");
  return {
    group,
    keyExchange: Buffer.concat([
      exportMlKemEncapsulationKey(mlKem.publicKey),
      ecdh.publicKey,
    ]),
    ecdhPrivateKey: ecdh.privateKey,
    mlKemPrivateKey: mlKem.privateKey,
  };
}

/**
 * Step 2 (server): answer the client's key_exchange for `group`. Throws an
 * Error whose message names the failure (wrong length, ML-KEM modulus check,
 * X25519 all-zero / low-order); the engine maps it to illegal_parameter.
 * @see tests/cipher/tls13/keyExchange.test.ts "the server rejects an encapsulation key that fails the modulus check"
 */
export function createServerKeyShare(
  group: Dtls13NamedGroups,
  clientKeyExchange: Buffer,
): ServerKeyShare {
  const ecdh = generateKeyPair(ecdheGroupOf(group));
  if (!isHybridNamedGroup(group)) {
    return {
      keyExchange: ecdh.publicKey,
      sharedSecret: prfPreMasterSecret(
        clientKeyExchange,
        ecdh.privateKey,
        ecdh.curve,
      ),
    };
  }
  if (clientKeyExchange.length !== X25519MLKEM768_CLIENT_SHARE_LENGTH) {
    throw new Error(
      `illegal_parameter: X25519MLKEM768 client key_exchange length ${clientKeyExchange.length} (expected ${X25519MLKEM768_CLIENT_SHARE_LENGTH})`,
    );
  }
  const api = requireMlKem();
  const encapsulationKey = importMlKemEncapsulationKey(
    clientKeyExchange.subarray(0, MLKEM768_ENCAPSULATION_KEY_LENGTH),
  );
  // X25519 half first: its all-zero / low-order checks reject before encapsulating
  const x25519Secret = prfPreMasterSecret(
    clientKeyExchange.subarray(MLKEM768_ENCAPSULATION_KEY_LENGTH),
    ecdh.privateKey,
    ecdh.curve,
  );
  const { sharedKey, ciphertext } = api.encapsulate(encapsulationKey);
  return {
    keyExchange: Buffer.concat([ciphertext, ecdh.publicKey]),
    sharedSecret: Buffer.concat([sharedKey, x25519Secret]),
  };
}

/**
 * Step 3 (client): shared secret from the ServerHello key_exchange. ML-KEM
 * decapsulation uses implicit rejection: a wrong ciphertext of the right
 * length yields a different secret (Finished then fails), not an exception.
 * @see tests/cipher/tls13/keyExchange.test.ts "a tampered ciphertext of the right length does not throw and yields a different secret"
 */
export function deriveClientSharedSecret(
  share: ClientKeyShare,
  serverKeyExchange: Buffer,
): Buffer {
  const curve = ecdheGroupOf(share.group);
  if (!isHybridNamedGroup(share.group)) {
    return prfPreMasterSecret(serverKeyExchange, share.ecdhPrivateKey, curve);
  }
  if (serverKeyExchange.length !== X25519MLKEM768_SERVER_SHARE_LENGTH) {
    throw new Error(
      `illegal_parameter: X25519MLKEM768 server key_exchange length ${serverKeyExchange.length} (expected ${X25519MLKEM768_SERVER_SHARE_LENGTH})`,
    );
  }
  if (!share.mlKemPrivateKey) {
    throw new Error("X25519MLKEM768 client key_share has no ML-KEM key");
  }
  const x25519Secret = prfPreMasterSecret(
    serverKeyExchange.subarray(MLKEM768_CIPHERTEXT_LENGTH),
    share.ecdhPrivateKey,
    curve,
  );
  const mlKemSecret = requireMlKem().decapsulate(
    share.mlKemPrivateKey,
    serverKeyExchange.subarray(0, MLKEM768_CIPHERTEXT_LENGTH),
  );
  return Buffer.concat([mlKemSecret, x25519Secret]);
}

/**
 * Expected key_exchange length of `group` in one direction, or undefined for
 * groups the parser does not know (rejected later by negotiation).
 */
export function expectedKeyExchangeLength(
  group: number,
  direction: "client" | "server",
): number | undefined {
  switch (group) {
    case NamedCurveAlgorithm.x25519_29:
      return X25519_KEY_LENGTH;
    case NamedCurveAlgorithm.secp256r1_23:
      return 65; // uncompressed point 0x04 || X || Y
    case HybridNamedGroup.X25519MLKEM768:
      return direction === "client"
        ? X25519MLKEM768_CLIENT_SHARE_LENGTH
        : X25519MLKEM768_SERVER_SHARE_LENGTH;
    default:
      return undefined;
  }
}
