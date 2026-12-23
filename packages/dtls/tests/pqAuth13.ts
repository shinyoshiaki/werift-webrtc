/**
 * Shared Arrange for the experimental DTLS 1.3 peer authentication tests:
 * ML-DSA-44 certificates (`signatureSchemes`) and external PSK (`externalPsk`).
 */
import {
  createHash,
  createPrivateKey,
  type KeyObject,
  X509Certificate,
} from "node:crypto";

import { DtlsVersion } from "../src";
import { createMlDsa44Certificate } from "../src/cipher/tls13/mlDsa";
import { SignatureScheme13 } from "../src/handshake/extensions/signatureAlgorithms";
import type { DtlsInternalOptions } from "../src/internal";
import { groupModes } from "./hybrid13";
import { createDtlsPair, observeDtlsPair, waitUntil } from "./utils";

export type InternalOverrides = Partial<DtlsInternalOptions>;

/** DTLS 1.3-only options of the experiments: always the hybrid key exchange. */
const base = (extra: InternalOverrides): InternalOverrides => ({
  protocolVersions: [DtlsVersion.V1_3],
  addressValidation: "none",
  namedGroups: [...groupModes.hybridRequired],
  ...extra,
});

/** A fresh ML-DSA-44 certificate and `signatureSchemes: [mldsa44]`. */
export const mlDsaOptions = (
  extra: InternalOverrides = {},
  { unsigned = false } = {},
): InternalOverrides => {
  const { certPem: cert, keyPem: key } = createMlDsa44Certificate({ unsigned });
  return base({
    cert,
    key,
    signatureSchemes: [SignatureScheme13.mldsa44],
    ...extra,
  });
};

export const PSK = {
  identity: Buffer.from("sdp-hpke sha256"),
  key: Buffer.alloc(32, 7),
};

/** An external PSK and no certificate. */
export const pskOptions = (extra: InternalOverrides = {}): InternalOverrides =>
  base({ cert: undefined, key: undefined, externalPsk: PSK, ...extra });

/** The default certificate authentication (RSA fixture of `createDtlsPair`). */
export const classicOptions = (extra: InternalOverrides = {}) => base(extra);

export const createPqAuthPair = (options: {
  client: InternalOverrides;
  server: InternalOverrides;
}) => createDtlsPair(options);

export type PqAuthPair = ReturnType<typeof createPqAuthPair>;

export const closePair = async (pair: PqAuthPair) => {
  await pair.client.close().catch(() => {});
  await pair.server.close().catch(() => {});
};

/** Connect (or fail) and return what both sides saw. */
export const runHandshake = async (pair: PqAuthPair, timeoutMs = 15_000) => {
  const seen = observeDtlsPair(pair);
  void pair.client.connect().catch(() => {});
  await waitUntil(
    () =>
      (seen.clientConnected && seen.serverConnected) ||
      seen.clientErrors.length + seen.serverErrors.length > 0,
    timeoutMs,
  );
  return seen;
};

/** Send one message each way and wait for both. */
export const echo = async (
  pair: PqAuthPair,
  seen: ReturnType<typeof observeDtlsPair>,
) => {
  await pair.client.send(Buffer.from("ping"));
  await pair.server.send(Buffer.from("pong"));
  await waitUntil(
    () => seen.serverData.length > 0 && seen.clientData.length > 0,
  );
  return [String(seen.serverData[0]), String(seen.clientData[0])];
};

export const derOf = (certPem: string) => new X509Certificate(certPem).raw;

/** PKCS#8 of a 32-byte X25519 private key / 64-byte ML-KEM-768 seed. */
const pkcs8 = (prefixHex: string, key: Buffer): KeyObject =>
  createPrivateKey({
    key: Buffer.concat([Buffer.from(prefixHex, "hex"), key]),
    format: "der",
    type: "pkcs8",
  });

/**
 * MLKEM768-X25519 private key of a 32-byte seed (draft-irtf-cfrg-concrete-hybrid-kems):
 * SHAKE256(seed) = ML-KEM d ‖ z (64) ‖ X25519 private key (32).
 */
export const hpkePrivateKeyFromSeed = (seed: Buffer) => {
  const expanded = createHash("shake256", { outputLength: 96 })
    .update(seed)
    .digest();
  return {
    // SEQUENCE { 0, { id-alg-ml-kem-768 }, OCTET STRING { [0] seed } }
    mlKemPrivateKey: pkcs8(
      "3054020100300b060960864801650304040204428040",
      expanded.subarray(0, 64),
    ),
    ecdhPrivateKey: Buffer.from(expanded.subarray(64)),
  };
};
