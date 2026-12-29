// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { SrtpAesProvider, SrtpKeyHandle } from "./provider";

/**
 * Session keys and the AES implementation shared by the SRTP ciphers
 * (`CipherAesCtr`, `CipherAesGcm`). The packet methods live on
 * the concrete ciphers; `Context.cipher` is their union.
 */
export abstract class CipherAesBase {
  public srtpSessionKey: Buffer;
  public srtpSessionSalt: Buffer;
  public srtcpSessionKey: Buffer;
  public srtcpSessionSalt: Buffer;
  /** AES implementation (injected so the cipher stays Sans-I/O). */
  protected readonly aes: SrtpAesProvider;
  private srtpKeySource?: Buffer;
  private srtpKeyHandle?: SrtpKeyHandle;
  private srtcpKeySource?: Buffer;
  private srtcpKeyHandle?: SrtpKeyHandle;

  constructor(
    srtpSessionKey: Buffer,
    srtpSessionSalt: Buffer,
    srtcpSessionKey: Buffer,
    srtcpSessionSalt: Buffer,
    aes: SrtpAesProvider,
  ) {
    this.srtpSessionKey = srtpSessionKey;
    this.srtpSessionSalt = srtpSessionSalt;
    this.srtcpSessionKey = srtcpSessionKey;
    this.srtcpSessionSalt = srtcpSessionSalt;
    this.aes = aes;
  }

  /**
   * The imported handle of `srtpSessionKey`, rebuilt when the Buffer key was
   * replaced (re-key) since it was imported so an old key is never reused.
   */
  protected srtpKey(): SrtpKeyHandle {
    if (
      this.srtpKeyHandle === undefined ||
      this.srtpKeySource !== this.srtpSessionKey
    ) {
      // Import first: if importKey throws, the cache still describes the
      // previous key and the next call retries the new one.
      const handle = this.aes.importKey(this.srtpSessionKey);
      this.srtpKeySource = this.srtpSessionKey;
      this.srtpKeyHandle = handle;
    }
    return this.srtpKeyHandle;
  }

  /** The imported handle of `srtcpSessionKey` (see {@link srtpKey}). */
  protected srtcpKey(): SrtpKeyHandle {
    if (
      this.srtcpKeyHandle === undefined ||
      this.srtcpKeySource !== this.srtcpSessionKey
    ) {
      // Import first: if importKey throws, the cache still describes the
      // previous key and the next call retries the new one.
      const handle = this.aes.importKey(this.srtcpSessionKey);
      this.srtcpKeySource = this.srtcpSessionKey;
      this.srtcpKeyHandle = handle;
    }
    return this.srtcpKeyHandle;
  }
}
