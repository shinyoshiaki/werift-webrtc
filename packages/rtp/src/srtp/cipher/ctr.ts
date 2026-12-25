// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { timingSafeEqual } from "crypto";
import type { RtcpHeader } from "../../rtcp/header";
import type { RtpHeader } from "../../rtp/rtp";
import { SrtpAuthenticationError } from "../error";
import {
  finalizeSrtpRtpHeader,
  parseSrtcpHeader,
  parseSrtpRtpHeader,
  readSrtcpTrailer,
} from "../packet";
import { CipherAesBase } from "./base";
import type { SrtpAesProvider, SrtpKeyHandle } from "./provider";

export class CipherAesCtr extends CipherAesBase {
  private srtpSessionAuthTag: Buffer;
  private srtcpSessionAuthTag: Buffer;
  private srtpAuthKeySource?: Buffer;
  private srtpAuthKeyHandle?: SrtpKeyHandle;
  private srtcpAuthKeySource?: Buffer;
  private srtcpAuthKeyHandle?: SrtpKeyHandle;

  readonly authTagLength = 10;

  constructor(
    srtpSessionKey: Buffer,
    srtpSessionSalt: Buffer,
    srtcpSessionKey: Buffer,
    srtcpSessionSalt: Buffer,
    srtpSessionAuthTag: Buffer,
    srtcpSessionAuthTag: Buffer,
    aes: SrtpAesProvider,
  ) {
    super(
      srtpSessionKey,
      srtpSessionSalt,
      srtcpSessionKey,
      srtcpSessionSalt,
      aes,
    );
    this.srtpSessionAuthTag = srtpSessionAuthTag;
    this.srtcpSessionAuthTag = srtcpSessionAuthTag;
  }

  encryptRtp(header: RtpHeader, payload: Buffer, rolloverCounter: number) {
    const headerBuffer = header.serialize(header.serializeSize);

    const counter = this.rtpIv(
      header.ssrc,
      header.sequenceNumber,
      rolloverCounter,
    );

    const enc = this.aes.ctr(this.srtpKey(), counter, payload);

    const authTag = this.generateSrtpAuthTag(
      rolloverCounter,
      headerBuffer,
      enc,
    );
    return Buffer.concat([headerBuffer, enc, authTag]);
  }

  decryptRtp(
    cipherText: Buffer,
    rolloverCounter: number,
    header = parseSrtpRtpHeader(cipherText, this.authTagLength),
  ): [Buffer, RtpHeader] {
    const payload = this.openRtp(cipherText, rolloverCounter, header);
    const headerBuffer = cipherText.subarray(0, header.payloadOffset);
    return [Buffer.concat([headerBuffer, payload]), header];
  }

  /**
   * The authenticated, decrypted payload (padding included) of the packet
   * `header` was parsed from; sets `header.paddingSize`.
   */
  openRtp(
    cipherText: Buffer,
    rolloverCounter: number,
    header: RtpHeader,
  ): Buffer {
    const authTagOffset = cipherText.length - this.authTagLength;
    const encrypted = cipherText.subarray(header.payloadOffset, authTagOffset);
    assertAuthTag(
      cipherText.subarray(authTagOffset),
      this.generateSrtpAuthTag(
        rolloverCounter,
        cipherText.subarray(0, header.payloadOffset),
        encrypted,
      ),
      "Failed to authenticate SRTP packet",
    );

    const counter = this.rtpIv(
      header.ssrc,
      header.sequenceNumber,
      rolloverCounter,
    );
    const payload = this.aes.ctr(this.srtpKey(), counter, encrypted);
    finalizeSrtpRtpHeader(header, payload);
    return payload;
  }

  encryptRTCP(rtcpPacket: Buffer, srtcpIndex: number): Buffer {
    let out = Buffer.from(rtcpPacket);
    const ssrc = out.readUInt32BE(4);

    const counter = this.rtcpIv(ssrc, srtcpIndex);
    // Encrypt everything after header
    const buf = this.aes.ctr(this.srtcpKey(), counter, out.slice(8));
    buf.copy(out, 8);
    out = Buffer.concat([out, Buffer.alloc(4)]);
    out.writeUInt32BE(srtcpIndex, out.length - 4);
    out[out.length - 4] |= 0x80;
    const authTag = this.generateSrtcpAuthTag(out);
    out = Buffer.concat([out, authTag]);

    return out;
  }

  decryptRTCP(
    encrypted: Buffer,
    header = parseSrtcpHeader(encrypted, this.authTagLength, srtcpIndexSize),
  ): [Buffer, RtcpHeader] {
    const tailOffset = encrypted.length - (this.authTagLength + srtcpIndexSize);
    const authenticatedPortion = encrypted.subarray(
      0,
      encrypted.length - this.authTagLength,
    );
    const actualTag = encrypted.subarray(encrypted.length - this.authTagLength);
    const expectedTag = this.generateSrtcpAuthTag(authenticatedPortion);
    assertAuthTag(
      actualTag,
      expectedTag,
      "Failed to authenticate SRTCP packet",
    );

    const out = Buffer.from(encrypted).slice(0, tailOffset);

    const trailer = readSrtcpTrailer(encrypted, tailOffset);
    if (!trailer.encrypted) return [out, header];

    const counter = this.rtcpIv(encrypted.readUInt32BE(4), trailer.index);
    const buf = this.aes.ctr(this.srtcpKey(), counter, out.subarray(8));
    buf.copy(out, 8);
    return [out, header];
  }

  /** Initial counter block of an SRTP packet (RFC 3711 §4.1.1). */
  rtpIv(ssrc: number, sequenceNumber: number, rolloverCounter: number): Buffer {
    return this.generateCounter(
      sequenceNumber,
      rolloverCounter,
      ssrc,
      this.srtpSessionSalt,
    );
  }

  /** Initial counter block of an SRTCP packet. */
  rtcpIv(ssrc: number, srtcpIndex: number): Buffer {
    return this.generateCounter(
      srtcpIndex & 0xffff,
      srtcpIndex >> 16,
      ssrc,
      this.srtcpSessionSalt,
    );
  }

  generateSrtcpAuthTag(buf: Buffer) {
    return this.aes
      .hmacSha1(this.srtcpAuthKey(), buf)
      .subarray(0, this.authTagLength);
  }

  generateCounter(
    sequenceNumber: number,
    rolloverCounter: number,
    ssrc: number,
    sessionSalt: Buffer,
  ) {
    const counter = Buffer.alloc(16);
    counter.writeUInt32BE(ssrc, 4);
    counter.writeUInt32BE(rolloverCounter, 8);
    counter.writeUInt32BE(Number(BigInt(sequenceNumber) << 16n), 12);

    for (let i = 0; i < sessionSalt.length; i++) {
      counter[i] ^= sessionSalt[i];
    }
    return counter;
  }

  generateSrtpAuthTag(roc: number, ...buffers: Buffer[]) {
    const rocRaw = Buffer.alloc(4);
    rocRaw.writeUInt32BE(roc);
    return this.aes
      .hmacSha1(this.srtpAuthKey(), ...buffers, rocRaw)
      .subarray(0, this.authTagLength);
  }

  private srtpAuthKey(): SrtpKeyHandle {
    if (
      this.srtpAuthKeyHandle === undefined ||
      this.srtpAuthKeySource !== this.srtpSessionAuthTag
    ) {
      // Import first: if importKey throws, the cache still describes the
      // previous key and the next call retries the new one.
      const handle = this.aes.importKey(this.srtpSessionAuthTag);
      this.srtpAuthKeySource = this.srtpSessionAuthTag;
      this.srtpAuthKeyHandle = handle;
    }
    return this.srtpAuthKeyHandle;
  }

  private srtcpAuthKey(): SrtpKeyHandle {
    if (
      this.srtcpAuthKeyHandle === undefined ||
      this.srtcpAuthKeySource !== this.srtcpSessionAuthTag
    ) {
      // Import first: if importKey throws, the cache still describes the
      // previous key and the next call retries the new one.
      const handle = this.aes.importKey(this.srtcpSessionAuthTag);
      this.srtcpAuthKeySource = this.srtcpSessionAuthTag;
      this.srtcpAuthKeyHandle = handle;
    }
    return this.srtcpAuthKeyHandle;
  }
}

const srtcpIndexSize = 4;

function assertAuthTag(actual: Buffer, expected: Buffer, message: string) {
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new SrtpAuthenticationError(message);
  }
}
