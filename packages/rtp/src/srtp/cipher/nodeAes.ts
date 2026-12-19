import { createCipheriv, createDecipheriv } from "crypto";

import type { SrtpAesProvider } from "./provider";

/**
 * {@link SrtpAesProvider} on `node:crypto`; the default of `SrtpSession` /
 * `SrtcpSession`. Stateless (every call creates its own cipher), so one
 * shared object serves every session.
 */
/** AES-128-ECB single-block encrypt for SRTP KDF (no padding). */
export function aes128EcbEncrypt(key: Buffer, plaintext: Buffer): Buffer {
  return nodeSrtpAes.ecbEncryptBlock(key, plaintext);
}

export const nodeSrtpAes: SrtpAesProvider = {
  ecbEncryptBlock(key, block) {
    const cipher = createCipheriv("aes-128-ecb", key, Buffer.alloc(0));
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(block), cipher.final()]);
  },
  ctr(key, counter, data) {
    return createCipheriv("aes-128-ctr", key, counter).update(data);
  },
  gcmSeal(key, iv, aad, plaintext) {
    const cipher = createCipheriv("aes-128-gcm", key, iv);
    cipher.setAAD(aad);
    const ciphertext = cipher.update(plaintext);
    cipher.final();
    return { ciphertext, tag: cipher.getAuthTag() };
  },
  gcmOpen(key, iv, aad, ciphertext, tag) {
    const decipher = createDecipheriv("aes-128-gcm", key, iv);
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
};
