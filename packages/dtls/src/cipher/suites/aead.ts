import {
  type CipherChaCha20Poly1305Types,
  type CipherGCMTypes,
  createCipheriv,
  createDecipheriv,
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
  key: Buffer,
  nonce: Buffer,
  authTagLength: number,
) {
  return algorithm === CHACHA20_POLY1305
    ? createCipheriv(algorithm, key, nonce, { authTagLength })
    : createCipheriv(algorithm, key, nonce, { authTagLength });
}

function createAeadDecipheriv(
  algorithm: CipherGCMTypes | CipherChaCha20Poly1305Types,
  key: Buffer,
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
    const writeKey = isClient ? this.clientWriteKey : this.serverWriteKey;
    if (!iv || !writeKey) throw new Error();

    let nonce: Buffer;
    let explicitNonce: Buffer;
    if (this.nonceScheme === AeadNonceScheme.xor) {
      nonce = this.xorNonce(iv, header);
      explicitNonce = Buffer.alloc(0);
    } else {
      iv.writeUInt16BE(header.epoch, this.nonceImplicitLength);
      iv.writeUIntBE(header.sequenceNumber, this.nonceImplicitLength + 2, 6);
      nonce = iv;
      explicitNonce = iv.subarray(this.nonceImplicitLength);
    }

    const additionalBuffer = this.encodeAdditionalBuffer(header, data.length);

    const cipher = createAeadCipheriv(
      this.blockAlgorithm!,
      writeKey,
      nonce,
      this.authTagLength,
    );

    cipher.setAAD(additionalBuffer, {
      plaintextLength: data.length,
    });

    const headPart = cipher.update(data);
    const finalPart = cipher.final();
    const authTag = cipher.getAuthTag();

    return Buffer.concat([explicitNonce, headPart, finalPart, authTag]);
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
    const seq = Buffer.alloc(6);
    seq.writeUIntBE(header.sequenceNumber, 0, 6);
    for (let i = 0; i < 6; i++) nonce[offset + 2 + i] ^= seq[i];
    return nonce;
  }

  encodeAdditionalBuffer(header: CipherHeader, dataLength: number) {
    const additionalBuffer = Buffer.alloc(13);

    additionalBuffer.writeUInt16BE(header.epoch, 0);
    additionalBuffer.writeUintBE(header.sequenceNumber, 2, 6);
    additionalBuffer.writeUInt8(header.type, 8);
    additionalBuffer.writeUInt16BE(header.version, 9);
    additionalBuffer.writeUInt16BE(dataLength, 11);

    return additionalBuffer;
  }

  /**
   * Decrypt message.
   */
  decrypt(type: SessionTypes, data: Buffer, header: CipherHeader) {
    const isClient = type === SessionType.CLIENT;
    const iv = isClient ? this.serverNonce : this.clientNonce;
    const writeKey = isClient ? this.serverWriteKey : this.clientWriteKey;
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

    const additionalBuffer = this.encodeAdditionalBuffer(
      header,
      encrypted.length,
    );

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
