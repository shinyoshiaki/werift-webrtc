import { createPrivateKey, createPublicKey, diffieHellman } from "node:crypto";

import {
  encodeDerBitString,
  encodeDerInteger,
  encodeDerOctetString,
  encodeDerOid,
  encodeDerSequence,
} from "../imports/commonSansIo";
import { NamedCurveAlgorithm, type NamedCurveAlgorithms } from "./const";
import { p256PreMasterSecret } from "./ec";

/*
 * (EC)DH premaster secret of DTLS 1.2 / the DTLS 1.3 key share. Kept out of
 * prf.ts because it needs the key APIs of node:crypto, which the Sans-I/O
 * rule keeps out of marked files (wave 4b of docs/design/sans-io-followup-plan.md).
 */

const x25519Oid = "1.3.101.110";
const x25519RawKeyLength = 32;

const x25519AlgorithmIdentifier = encodeDerSequence(encodeDerOid(x25519Oid));
const emptyX25519RawKey = Buffer.alloc(x25519RawKeyLength);
const x25519PrivateKeyPrefix = encodeDerSequence(
  encodeDerInteger(0),
  x25519AlgorithmIdentifier,
  encodeDerOctetString(encodeDerOctetString(emptyX25519RawKey)),
).subarray(0, -x25519RawKeyLength);
const x25519PublicKeyPrefix = encodeDerSequence(
  x25519AlgorithmIdentifier,
  encodeDerBitString(emptyX25519RawKey),
).subarray(0, -x25519RawKeyLength);

export function prfPreMasterSecret(
  publicKey: Buffer,
  privateKey: Buffer,
  curve: NamedCurveAlgorithms,
) {
  switch (curve) {
    case NamedCurveAlgorithm.secp256r1_23:
      return p256PreMasterSecret({ publicKey, privateKey });
    case NamedCurveAlgorithm.x25519_29: {
      // The DER prefixes assume 32-byte raw keys; reject anything else instead
      // of letting trailing bytes be silently ignored.
      if (privateKey.length !== x25519RawKeyLength) {
        throw new Error(
          `invalid X25519 private key length: ${privateKey.length}`,
        );
      }
      if (publicKey.length !== x25519RawKeyLength) {
        throw new Error(
          `invalid X25519 public key length: ${publicKey.length}`,
        );
      }
      // Reject low-order / all-zero contributions (RFC 7748 / TLS 1.3 §7.4.2)
      if (publicKey.every((b) => b === 0)) {
        throw new Error("X25519 peer public key is all-zero (low-order point)");
      }
      const shared = diffieHellman({
        privateKey: createPrivateKey({
          key: Buffer.concat([x25519PrivateKeyPrefix, privateKey]),
          format: "der",
          type: "pkcs8",
        }),
        publicKey: createPublicKey({
          key: Buffer.concat([x25519PublicKeyPrefix, publicKey]),
          format: "der",
          type: "spki",
        }),
      });
      if (shared.every((b) => b === 0)) {
        throw new Error("X25519 shared secret is all-zero (low-order point)");
      }
      return shared;
    }
    default:
      throw new Error();
  }
}
