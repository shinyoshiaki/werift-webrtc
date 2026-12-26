// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * An opaque imported key of an {@link SrtpAesProvider}. The provider creates
 * it once per key generation (`importKey`) and turns it into whatever its
 * crypto backend needs (the Node.js provider a `KeyObject`), so the backend
 * does not convert a raw Buffer key per packet. A backend without key objects
 * (`crypto-browserify`) may return the Buffer itself.
 */
export type SrtpKeyHandle = object;

/**
 * The AES and HMAC primitives SRTP needs: the AES-CM key derivation and
 * AES-128-CTR of RFC 3711, AES-128-GCM of RFC 7714, and HMAC-SHA1 of the
 * AES-CM profile. The SRTP contexts and ciphers receive an implementation
 * instead of importing `node:crypto`, so they stay Sans-I/O (the pinned
 * scriptc `--lib` cannot lower `createCipheriv` /
 * `createDecipheriv`). `SrtpSession` / `SrtcpSession` pass the Node.js
 * implementation `nodeSrtpAes` (`nodeAes.ts`).
 *
 * `iv` / `counter` are reused for the next packet: an implementation must not
 * keep them after the call returned.
 */
export interface SrtpAesProvider {
  /** Import `key` for the per-packet operations (`ctr`, `gcmSeal`, `gcmOpen`, `hmacSha1`). */
  importKey(key: Buffer): SrtpKeyHandle;
  /** AES-128-ECB of one 16-byte block without padding (SRTP KDF). */
  ecbEncryptBlock(key: Buffer, block: Buffer): Buffer;
  /** AES-128-CTR keystream XOR with the initial counter block (encrypt and decrypt). */
  ctr(key: SrtpKeyHandle, counter: Buffer, data: Buffer): Buffer;
  /** AES-128-GCM encryption: the ciphertext and its 16-byte tag. */
  gcmSeal(
    key: SrtpKeyHandle,
    iv: Buffer,
    aad: Buffer,
    plaintext: Buffer,
  ): SrtpAeadSealed;
  /** AES-128-GCM decryption, or undefined when the tag does not verify. */
  gcmOpen(
    key: SrtpKeyHandle,
    iv: Buffer,
    aad: Buffer,
    ciphertext: Buffer,
    tag: Buffer,
  ): Buffer | undefined;
  /** Full HMAC-SHA1 of the concatenation of `parts` with an imported key. */
  hmacSha1(key: SrtpKeyHandle, ...parts: Buffer[]): Buffer;
}

/** Output of {@link SrtpAesProvider.gcmSeal}. */
export interface SrtpAeadSealed {
  ciphertext: Buffer;
  tag: Buffer;
}
