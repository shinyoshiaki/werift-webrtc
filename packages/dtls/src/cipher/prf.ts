import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
} from "node:crypto";

import {
  binaryData,
  encodeDerBitString,
  encodeDerInteger,
  encodeDerOctetString,
  encodeDerOid,
  encodeDerSequence,
} from "../imports/commonSansIo";
import { NamedCurveAlgorithm, type NamedCurveAlgorithms } from "./const";
import { p256PreMasterSecret } from "./ec";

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

export function hmac(algorithm: string, secret: Buffer, data: Buffer) {
  const hash = createHmac(algorithm, secret);
  hash.update(data);
  return hash.digest();
}

export function prfPHash(
  secret: Buffer,
  seed: Buffer,
  requestedLegth: number,
  algorithm = "sha256",
) {
  const totalLength = requestedLegth;
  const bufs: Buffer[] = [];
  let Ai = seed; // A0

  do {
    Ai = hmac(algorithm, secret, Ai); // A(i) = HMAC(secret, A(i-1))
    const output = hmac(algorithm, secret, Buffer.concat([Ai, seed]));

    bufs.push(output);
    requestedLegth -= output.length; // eslint-disable-line no-param-reassign
  } while (requestedLegth > 0);

  return Buffer.concat(bufs, totalLength);
}

export function prfMasterSecret(
  preMasterSecret: Buffer,
  clientRandom: Buffer,
  serverRandom: Buffer,
) {
  const seed = Buffer.concat([
    Buffer.from("master secret"),
    clientRandom,
    serverRandom,
  ]);
  return prfPHash(preMasterSecret, seed, 48);
}

export function prfExtendedMasterSecret(
  preMasterSecret: Buffer,
  handshakes: Buffer,
) {
  const sessionHash = hash("sha256", handshakes);
  const label = "extended master secret";
  return prfPHash(
    preMasterSecret,
    Buffer.concat([Buffer.from(label), sessionHash]),
    48,
  );
}

export function exportKeyingMaterial(
  label: string,
  length: number,
  masterSecret: Buffer,
  localRandom: Buffer,
  remoteRandom: Buffer,
  isClient: boolean,
) {
  const clientRandom = isClient ? localRandom : remoteRandom;
  const serverRandom = isClient ? remoteRandom : localRandom;
  const seed = Buffer.concat([Buffer.from(label), clientRandom, serverRandom]);
  return prfPHash(masterSecret, seed, length);
}

export function hash(algorithm: string, data: Buffer) {
  return createHash(algorithm).update(data).digest();
}

export function prfVerifyData(
  masterSecret: Buffer,
  handshakes: Buffer,
  label: string,
  size = 12,
) {
  const bytes = hash("sha256", handshakes);
  return prfPHash(
    masterSecret,
    Buffer.concat([Buffer.from(label), bytes]),
    size,
  );
}

export function prfVerifyDataClient(masterSecret: Buffer, handshakes: Buffer) {
  return prfVerifyData(masterSecret, handshakes, "client finished");
}

export function prfVerifyDataServer(masterSecret: Buffer, handshakes: Buffer) {
  return prfVerifyData(masterSecret, handshakes, "server finished");
}

export function prfEncryptionKeys(
  masterSecret: Buffer,
  clientRandom: Buffer,
  serverRandom: Buffer,
  prfKeyLen: number,
  prfIvLen: number,
  prfNonceLen: number,
  algorithm = "sha256",
) {
  const size = prfKeyLen * 2 + prfIvLen * 2;
  const secret = masterSecret;
  const seed = Buffer.concat([serverRandom, clientRandom]);
  const keyBlock = prfPHash(
    secret,
    Buffer.concat([Buffer.from("key expansion"), seed]),
    size,
    algorithm,
  );
  const stream = new binaryData.BinaryReader(keyBlock);

  const clientWriteKey = stream.readBuffer(prfKeyLen);
  const serverWriteKey = stream.readBuffer(prfKeyLen);

  const clientNonceImplicit = stream.readBuffer(prfIvLen);
  const serverNonceImplicit = stream.readBuffer(prfIvLen);

  const clientNonce = Buffer.alloc(prfNonceLen, 0);
  const serverNonce = Buffer.alloc(prfNonceLen, 0);

  clientNonceImplicit.copy(clientNonce, 0);
  serverNonceImplicit.copy(serverNonce, 0);

  return { clientWriteKey, serverWriteKey, clientNonce, serverNonce };
}
