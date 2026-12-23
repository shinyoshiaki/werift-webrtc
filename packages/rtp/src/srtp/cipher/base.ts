// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { SrtpAesProvider } from "./provider";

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
}
