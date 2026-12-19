import {
  type CipherChaCha20Poly1305Types,
  type CipherGCMTypes,
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  type KeyObject,
} from "crypto";

import { dumpBuffer } from "../../helper";
import { debug } from "../../imports/common";
import { getObjectSummary } from "../../objectSummary";
import { prfEncryptionKeys } from "../prf";
import Cipher, {
  type CipherHeader,
  SessionType,
  type SessionTypes,
} from "./abstract";

const err = debug(
  "werift-dtls : packages/dtls/src/cipher/suites/aead.ts : err",
);

const CHACHA20_POLY1305 = "chacha20-poly1305";

// Both branches make the same call at runtime. The comparison only narrows
// the union, so TypeScript picks the ChaCha20-Poly1305 or the GCM overload of
// `node:crypto` (a union matches neither, and a cast would hide a wrong name).
// The same applies to createAeadDecipheriv below.
function createAeadCipheriv(
  algorithm: CipherGCMTypes | CipherChaCha20Poly1305Types,
  key: KeyObject,
  nonce: Buffer,
  authTagLength: number,
) {
  return algorithm === CHACHA20_POLY1305
    ? createCipheriv(algorithm, key, nonce, { authTagLength })
    : createCipheriv(algorithm, key, nonce, { authTagLength });
}

function createAeadDecipheriv(
  algorithm: CipherGCMTypes | CipherChaCha20Poly1305Types,
  key: KeyObject,
  nonce: Buffer,
  authTagLength: number,
) {
  return algorithm === CHACHA20_POLY1305
    ? createDecipheriv(algorithm, key, nonce, { authTagLength })
    : createDecipheriv(algorithm, key, nonce, { authTagLength });
}

/**
 * How a DTLS 1.2 AEAD record builds its per-record nonce.
 *
 * - `explicit`: RFC 5288 §3 (AES-GCM). `salt (4, from the key block) ‖
 *   explicit nonce (8)`; the explicit part is `epoch ‖ sequence_number` and is
 *   sent in front of the ciphertext.
 * - `xor`: RFC 7905 §2 (ChaCha20-Poly1305). The 12-byte `write_IV` XORed with
 *   `epoch ‖ sequence_number` left-padded to 12 bytes; nothing is sent.
 */
export const AeadNonceScheme = {
  explicit: "explicit",
  xor: "xor",
} as const;
/** @enum */
export type AeadNonceScheme =
  (typeof AeadNonceScheme)[keyof typeof AeadNonceScheme];

/**
 * This class implements AEAD cipher family.
 */
export default class AEADCipher extends Cipher {
  nonceScheme: AeadNonceScheme = AeadNonceScheme.explicit;
  keyLength = 0;
  nonceLength = 0;
  ivLength = 0;
  authTagLength = 0;

  nonceImplicitLength = 0;
  nonceExplicitLength = 0;

  clientWriteKey?: Buffer;
  serverWriteKey?: Buffer;

  clientNonce?: Buffer;
  serverNonce?: Buffer;

  /**
   * `createSecretKey()` of `clientWriteKey` / `serverWriteKey`, made once per
   * key instead of converting the Buffer key on every record. `source` is the
   * Buffer the key object was made from: assigning a new write key (a new
   * `init()`, or a direct assignment) makes the next record rebuild it, so a
   * replaced key is never used again.
   */
  private clientKeyObject?: { source: Buffer; key: KeyObject };
  private serverKeyObject?: { source: Buffer; key: KeyObject };
  /** Scratch AAD (13 bytes); `setAAD` copies it before the next record. */
  private readonly additionalData = Buffer.alloc(13);

  constructor() {
    super();
  }

  get summary() {
    return getObjectSummary(this);
  }

  init(masterSecret: Buffer, serverRandom: Buffer, clientRandom: Buffer) {
    const keys = prfEncryptionKeys(
      masterSecret,
      clientRandom,
      serverRandom,
      this.keyLength,
      this.ivLength,
      this.nonceLength,
      this.hashAlgorithm,
    );

    this.clientWriteKey = keys.clientWriteKey;
    this.serverWriteKey = keys.serverWriteKey;
    this.clientNonce = keys.clientNonce;
    this.serverNonce = keys.serverNonce;
  }

  /**
   * Encrypt message.
   */
  encrypt(type: SessionTypes, data: Buffer, header: CipherHeader) {
    const isClient = type === SessionType.CLIENT;
    const iv = isClient ? this.clientNonce : this.serverNonce;
    const writeKey = this.keyObject(isClient);
    if (!iv || !writeKey) throw new Error();

    let nonce: Buffer;
    let explicitNonceLength = 0;
    if (this.nonceScheme === AeadNonceScheme.xor) {
      nonce = this.xorNonce(iv, header);
    } else {
      iv.writeUInt16BE(header.epoch, this.nonceImplicitLength);
      iv.writeUIntBE(header.sequenceNumber, this.nonceImplicitLength + 2, 6);
      nonce = iv;
      explicitNonceLength = iv.length - this.nonceImplicitLength;
    }

    const cipher = createAeadCipheriv(
      this.blockAlgorithm!,
      writeKey,
      nonce,
      this.authTagLength,
    );

    cipher.setAAD(this.writeAdditionalData(header, data.length), {
      plaintextLength: data.length,
    });

    const headPart = cipher.update(data);
    const finalPart = cipher.final();
    const authTag = cipher.getAuthTag();

    // explicit nonce ‖ ciphertext ‖ tag in one allocation.
    const out = Buffer.allocUnsafe(
      explicitNonceLength + headPart.length + finalPart.length + authTag.length,
    );
    let offset = iv.copy(
      out,
      0,
      this.nonceImplicitLength,
      this.nonceImplicitLength + explicitNonceLength,
    );
    offset += headPart.copy(out, offset);
    offset += finalPart.copy(out, offset);
    authTag.copy(out, offset);
    return out;
  }

  /**
   * The key object of the client (`true`) or server write key, rebuilt when
   * the Buffer key was replaced since it was made.
   */
  private keyObject(client: boolean): KeyObject | undefined {
    const source = client ? this.clientWriteKey : this.serverWriteKey;
    if (!source) return undefined;
    const cached = client ? this.clientKeyObject : this.serverKeyObject;
    if (cached?.source === source) return cached.key;
    const made = { source, key: createSecretKey(source) };
    if (client) this.clientKeyObject = made;
    else this.serverKeyObject = made;
    return made.key;
  }

  /**
   * RFC 7905 §2: `write_IV XOR (0^32 ‖ epoch ‖ sequence_number)`. Returns a
   * new buffer, so the per-direction `write_IV` is never modified.
   */
  // Test: tests/cipher/chacha.test.ts "the nonce is write_IV XOR (epoch ‖ sequence_number) as in RFC 7905 (%s)"
  xorNonce(writeIv: Buffer, header: CipherHeader) {
    const nonce = Buffer.from(writeIv);
    const offset = nonce.length - 8;
    nonce.writeUInt16BE(nonce.readUInt16BE(offset) ^ header.epoch, offset);
    // XOR the 48-bit sequence number in place, high 16 bits then low 32 bits.
    const seq = header.sequenceNumber;
    const high = Math.floor(seq / 0x100000000);
    nonce.writeUInt16BE(nonce.readUInt16BE(offset + 2) ^ high, offset + 2);
    nonce.writeUInt32BE(
      (nonce.readUInt32BE(offset + 4) ^ seq) >>> 0,
      offset + 4,
    );
    return nonce;
  }

  encodeAdditionalBuffer(header: CipherHeader, dataLength: number) {
    return writeAdditionalData(Buffer.alloc(13), header, dataLength);
  }

  /** `encodeAdditionalBuffer` into the per-instance scratch buffer. */
  private writeAdditionalData(header: CipherHeader, dataLength: number) {
    return writeAdditionalData(this.additionalData, header, dataLength);
  }

  /**
   * Decrypt message.
   */
  decrypt(type: SessionTypes, data: Buffer, header: CipherHeader) {
    const isClient = type === SessionType.CLIENT;
    const iv = isClient ? this.serverNonce : this.clientNonce;
    const writeKey = this.keyObject(!isClient);
    if (!iv || !writeKey) throw new Error();

    // Test: tests/cipher/chacha.test.ts "a record shorter than the tag is rejected before decryption (%i bytes)"
    if (data.length < this.nonceExplicitLength + this.authTagLength) {
      throw new Error(
        `AEAD record too short (${data.length} < ${this.nonceExplicitLength + this.authTagLength})`,
      );
    }

    let nonce: Buffer;
    if (this.nonceScheme === AeadNonceScheme.xor) {
      nonce = this.xorNonce(iv, header);
    } else {
      data
        .subarray(0, this.nonceExplicitLength)
        .copy(iv, this.nonceImplicitLength);
      nonce = iv;
    }

    const encrypted = data.subarray(
      this.nonceExplicitLength,
      data.length - this.authTagLength,
    );
    const authTag = data.subarray(data.length - this.authTagLength);

    const additionalBuffer = this.writeAdditionalData(header, encrypted.length);

    const decipher = createAeadDecipheriv(
      this.blockAlgorithm!,
      writeKey,
      nonce,
      this.authTagLength,
    );

    decipher.setAuthTag(authTag);
    decipher.setAAD(additionalBuffer, {
      plaintextLength: encrypted.length,
    });

    const headPart = decipher.update(encrypted);
    try {
      const finalPart = decipher.final();
      return finalPart.length > 0
        ? Buffer.concat([headPart, finalPart])
        : headPart;
    } catch (error) {
      err(
        "decrypt failed",
        error,
        type,
        dumpBuffer(data),
        header,
        this.summary,
      );
      throw error;
    }
  }
}

/** DTLS 1.2 AEAD additional data (RFC 5246 §6.2.3.3) written into `out`. */
function writeAdditionalData(
  out: Buffer,
  header: CipherHeader,
  dataLength: number,
) {
  out.writeUInt16BE(header.epoch, 0);
  out.writeUintBE(header.sequenceNumber, 2, 6);
  out.writeUInt8(header.type, 8);
  out.writeUInt16BE(header.version, 9);
  out.writeUInt16BE(dataLength, 11);
  return out;
}
