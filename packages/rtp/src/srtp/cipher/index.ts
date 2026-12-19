import { createSecretKey, type KeyObject } from "crypto";
import type { RtcpHeader } from "../../rtcp/header";
import type { RtpHeader } from "../../rtp/rtp";

/**
 * `createSecretKey()` of a Buffer key, made once instead of converting the
 * Buffer on every packet. `get(source)` rebuilds it when `source` is not the
 * Buffer it was made from, so a replaced key is never used again.
 *
 * @internal
 */
export class SecretKeySlot {
  private source?: Buffer;
  private key?: KeyObject;

  get(source: Buffer): KeyObject {
    if (this.source !== source || !this.key) {
      this.key = createSecretKey(source);
      this.source = source;
    }
    return this.key;
  }
}

export abstract class CipherAesBase {
  public srtpSessionKey: Buffer;
  public srtpSessionSalt: Buffer;
  public srtcpSessionKey: Buffer;
  public srtcpSessionSalt: Buffer;
  /** Key objects of `srtpSessionKey` / `srtcpSessionKey`. @internal */
  protected readonly srtpKeySlot = new SecretKeySlot();
  /** @internal */
  protected readonly srtcpKeySlot = new SecretKeySlot();

  constructor(
    srtpSessionKey: Buffer,
    srtpSessionSalt: Buffer,
    srtcpSessionKey: Buffer,
    srtcpSessionSalt: Buffer,
  ) {
    this.srtpSessionKey = srtpSessionKey;
    this.srtpSessionSalt = srtpSessionSalt;
    this.srtcpSessionKey = srtcpSessionKey;
    this.srtcpSessionSalt = srtcpSessionSalt;
  }

  /** `srtpSessionKey` as a key object for the per-packet cipher. @internal */
  protected srtpKey() {
    return this.srtpKeySlot.get(this.srtpSessionKey);
  }

  /** `srtcpSessionKey` as a key object for the per-packet cipher. @internal */
  protected srtcpKey() {
    return this.srtcpKeySlot.get(this.srtcpSessionKey);
  }

  encryptRtp(
    header: RtpHeader,
    payload: Buffer,
    rolloverCounter: number,
  ): Buffer {
    return Buffer.from([]);
  }

  decryptRtp(
    cipherText: Buffer,
    rolloverCounter: number,
    header?: RtpHeader,
  ): [Buffer, RtpHeader] {
    return [] as any;
  }

  encryptRTCP(rawRtcp: Buffer, srtcpIndex: number): Buffer {
    return Buffer.from([]);
  }

  decryptRTCP(encrypted: Buffer): [Buffer, RtcpHeader] {
    return [] as any;
  }
}
