import { createHash } from "node:crypto";

import { HybridNamedGroup } from "./const";
import { hkdfExpand, hkdfExtract } from "./tls13/hkdf";
import {
  type ClientKeyShare,
  createClientKeyShare,
  createServerKeyShare,
  deriveClientSharedSecret,
  MLKEM768_CIPHERTEXT_LENGTH,
  MLKEM768_ENCAPSULATION_KEY_LENGTH,
  X25519MLKEM768_CLIENT_SHARE_LENGTH,
  X25519MLKEM768_SERVER_SHARE_LENGTH,
} from "./tls13/keyExchange";

/**
 * Minimal HPKE (RFC 9180): base mode, KEM MLKEM768-X25519 (0x647a,
 * draft-ietf-hpke-pq; the X-Wing construction), KDF HKDF-SHA256 and the
 * export-only AEAD. Only the secret export interface exists, nothing is
 * encrypted. Experimental, used by SDP HPKE.
 *
 * Public key and encapsulated secret have the layout of the X25519MLKEM768
 * key shares (ML-KEM part ‖ X25519 part), so the key generation, the length
 * checks and the X25519 / ML-KEM input checks of keyExchange.ts are reused;
 * only the combiner differs.
 * @see tests/cipher/hpke.test.ts "draft-ietf-hpke-pq test vector: decapsulation and exports match"
 */

const KEM_ID = 0x647a;
const KDF_HKDF_SHA256 = 0x0001;
/** Export-only AEAD (RFC 9180 §7.3). */
export const HPKE_AEAD_EXPORT_ONLY = 0xffff;

/** MLKEM768-X25519 public key length (Npk). */
export const HPKE_PUBLIC_KEY_LENGTH = X25519MLKEM768_CLIENT_SHARE_LENGTH;
/** MLKEM768-X25519 encapsulated secret length (Nenc). */
export const HPKE_ENC_LENGTH = X25519MLKEM768_SERVER_SHARE_LENGTH;

const HASH_LENGTH = 32;
const MODE_BASE = 0;
/** Combiner label of MLKEM768-X25519 (`\.//^\`). */
const KEM_LABEL = Buffer.from("5c2e2f2f5e5c", "hex");

const u16 = (value: number) => {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(value, 0);
  return buf;
};

const suiteId = (aeadId: number) =>
  Buffer.concat([
    Buffer.from("HPKE"),
    u16(KEM_ID),
    u16(KDF_HKDF_SHA256),
    u16(aeadId),
  ]);

const labeledExtract = (
  suite: Buffer,
  salt: Buffer,
  label: string,
  ikm: Buffer,
) =>
  hkdfExtract(
    salt,
    Buffer.concat([Buffer.from("HPKE-v1"), suite, Buffer.from(label), ikm]),
  );

const labeledExpand = (
  suite: Buffer,
  prk: Buffer,
  label: string,
  info: Buffer,
  length: number,
) =>
  hkdfExpand(
    prk,
    Buffer.concat([
      u16(length),
      Buffer.from("HPKE-v1"),
      suite,
      Buffer.from(label),
      info,
    ]),
    length,
  );

/** SHA3-256(ss_M ‖ ss_X ‖ ct_X ‖ pk_X ‖ label): the MLKEM768-X25519 combiner. */
function combine(componentSecrets: Buffer, enc: Buffer, publicKey: Buffer) {
  return createHash("sha3-256")
    .update(componentSecrets)
    .update(enc.subarray(MLKEM768_CIPHERTEXT_LENGTH))
    .update(publicKey.subarray(MLKEM768_ENCAPSULATION_KEY_LENGTH))
    .update(KEM_LABEL)
    .digest();
}

/** Exporter of an established HPKE context (RFC 9180 §5.3). */
export class HpkeExporter {
  private secret?: Buffer;
  private readonly suite: Buffer;

  constructor(sharedSecret: Buffer, info: Buffer, aeadId: number) {
    this.suite = suiteId(aeadId);
    const empty = Buffer.alloc(0);
    const context = Buffer.concat([
      Buffer.from([MODE_BASE]),
      labeledExtract(this.suite, empty, "psk_id_hash", empty),
      labeledExtract(this.suite, empty, "info_hash", info),
    ]);
    const secret = labeledExtract(this.suite, sharedSecret, "secret", empty);
    this.secret = labeledExpand(
      this.suite,
      secret,
      "exp",
      context,
      HASH_LENGTH,
    );
    secret.fill(0);
  }

  export(exporterContext: Buffer, length: number): Buffer {
    if (!this.secret) throw new Error("HPKE exporter was destroyed");
    return labeledExpand(
      this.suite,
      this.secret,
      "sec",
      exporterContext,
      length,
    );
  }

  /** Erase the exporter secret; later exports throw. */
  destroy(): void {
    this.secret?.fill(0);
    this.secret = undefined;
  }
}

/**
 * Recipient key pair for exactly one encapsulated secret: {@link open} and
 * {@link destroy} drop the private key.
 */
export class HpkeRecipientKey {
  readonly publicKey: Buffer;
  private share?: ClientKeyShare;

  constructor(
    share: ClientKeyShare = createClientKeyShare(
      HybridNamedGroup.X25519MLKEM768,
    ),
  ) {
    this.share = share;
    this.publicKey = share.keyExchange;
  }

  /**
   * SetupBaseR with the export-only AEAD. ML-KEM rejects implicitly: a
   * modified `enc` of the right length yields other keys, not an error.
   * @see tests/pbt/hpke/hpkeProperty.test.ts "only the same info, context and enc export the same secret, once"
   */
  open(enc: Buffer, info: Buffer, aeadId = HPKE_AEAD_EXPORT_ONLY) {
    const share = this.share;
    if (!share) throw new Error("HPKE private key was already used");
    try {
      const secrets = deriveClientSharedSecret(share, enc);
      const shared = combine(secrets, enc, this.publicKey);
      secrets.fill(0);
      const exporter = new HpkeExporter(shared, info, aeadId);
      shared.fill(0);
      return exporter;
    } finally {
      this.destroy();
    }
  }

  destroy(): void {
    this.share?.ecdhPrivateKey.fill(0);
    this.share = undefined;
  }
}

/**
 * SetupBaseS with the export-only AEAD. Throws for a public key of the wrong
 * length, one failing the ML-KEM modulus check or a low-order X25519 point.
 */
export function hpkeEncapsulate(
  publicKey: Buffer,
  info: Buffer,
): { enc: Buffer; exporter: HpkeExporter } {
  const { keyExchange: enc, sharedSecret } = createServerKeyShare(
    HybridNamedGroup.X25519MLKEM768,
    publicKey,
  );
  const shared = combine(sharedSecret, enc, publicKey);
  sharedSecret.fill(0);
  const exporter = new HpkeExporter(shared, info, HPKE_AEAD_EXPORT_ONLY);
  shared.fill(0);
  return { enc, exporter };
}
