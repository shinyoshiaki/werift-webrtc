// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * The AES primitives SRTP needs: the AES-CM key derivation and AES-128-CTR of
 * RFC 3711, and AES-128-GCM of RFC 7714. The SRTP contexts and ciphers receive
 * an implementation instead of importing `node:crypto`, so they stay Sans-I/O
 * (the pinned scriptc `--lib` cannot lower `createCipheriv` /
 * `createDecipheriv`). `SrtpSession` / `SrtcpSession` pass
 * the Node.js implementation `nodeSrtpAes` (`nodeAes.ts`).
 */
export interface SrtpAesProvider {
  /** AES-128-ECB of one 16-byte block without padding (SRTP KDF). */
  ecbEncryptBlock(key: Buffer, block: Buffer): Buffer;
  /** AES-128-CTR keystream XOR with the initial counter block (encrypt and decrypt). */
  ctr(key: Buffer, counter: Buffer, data: Buffer): Buffer;
  /** AES-128-GCM encryption: the ciphertext and its 16-byte tag. */
  gcmSeal(
    key: Buffer,
    iv: Buffer,
    aad: Buffer,
    plaintext: Buffer,
  ): SrtpAeadSealed;
  /** AES-128-GCM decryption, or undefined when the tag does not verify. */
  gcmOpen(
    key: Buffer,
    iv: Buffer,
    aad: Buffer,
    ciphertext: Buffer,
    tag: Buffer,
  ): Buffer | undefined;
}

/** Output of {@link SrtpAesProvider.gcmSeal}. */
export interface SrtpAeadSealed {
  ciphertext: Buffer;
  tag: Buffer;
}
