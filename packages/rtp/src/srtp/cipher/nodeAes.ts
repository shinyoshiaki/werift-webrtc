import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createSecretKey,
  type KeyObject,
} from "crypto";

import type { SrtpAesProvider, SrtpKeyHandle } from "./provider";

/**
 * {@link SrtpAesProvider} on `node:crypto`; the default of `SrtpSession` /
 * `SrtcpSession`. One shared object serves every session; each encryption
 * key becomes a `KeyObject` once per key generation (`importKey`), not once
 * per packet.
 */
/** AES-128-ECB single-block encrypt for SRTP KDF (no padding). */
export function aes128EcbEncrypt(key: Buffer, plaintext: Buffer): Buffer {
  return nodeSrtpAes.ecbEncryptBlock(key, plaintext);
}

const keyObjectOf = (key: SrtpKeyHandle) => key as KeyObject;

/**
 * `crypto-browserify`, the browser polyfill of `crypto`, has no
 * `createSecretKey`; its ciphers and HMAC take the Buffer key itself, so
 * there the handle is the Buffer.
 * Test: packages/rtp/tests/pbt/bufferKey/bufferKeyProperty.test.ts "makes and opens the same packets as the KeyObject path"
 */
const hasKeyObject = typeof createSecretKey === "function";

export const nodeSrtpAes: SrtpAesProvider = {
  importKey(key) {
    return hasKeyObject ? createSecretKey(key) : key;
  },
  ecbEncryptBlock(key, block) {
    const cipher = createCipheriv("aes-128-ecb", key, Buffer.alloc(0));
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(block), cipher.final()]);
  },
  ctr(key, counter, data) {
    return createCipheriv("aes-128-ctr", keyObjectOf(key), counter).update(
      data,
    );
  },
  gcmSeal(key, iv, aad, plaintext) {
    const cipher = createCipheriv("aes-128-gcm", keyObjectOf(key), iv);
    cipher.setAAD(aad);
    const ciphertext = cipher.update(plaintext);
    cipher.final();
    return { ciphertext, tag: cipher.getAuthTag() };
  },
  gcmOpen(key, iv, aad, ciphertext, tag) {
    const decipher = createDecipheriv("aes-128-gcm", keyObjectOf(key), iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = decipher.update(ciphertext);
    try {
      decipher.final();
    } catch {
      // タグが一致しない。呼び出し側が SrtpAuthenticationError にする
      return undefined;
    }
    return plaintext;
  },
  hmacSha1(key, ...parts) {
    const hmac = createHmac("sha1", keyObjectOf(key));
    for (const part of parts) hmac.update(part);
    return hmac.digest();
  },
};
