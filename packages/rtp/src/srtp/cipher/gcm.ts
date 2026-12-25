// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { RtcpHeader } from "../../rtcp/header";
import type { RtpHeader } from "../../rtp/rtp";
import { SrtpAuthenticationError } from "../error";
import {
  finalizeSrtpRtpHeader,
  parseSrtcpHeader,
  parseSrtpRtpHeader,
} from "../packet";
import { CipherAesBase } from "./base";
import type { SrtpAesProvider } from "./provider";

export class CipherAesGcm extends CipherAesBase {
  readonly aeadAuthTagLen = 16;
  /** The IV of the current packet: the provider uses it within the call. */
  private readonly srtpIv = Buffer.alloc(12);

  constructor(
    srtpSessionKey: Buffer,
    srtpSessionSalt: Buffer,
    srtcpSessionKey: Buffer,
    srtcpSessionSalt: Buffer,
    aes: SrtpAesProvider,
  ) {
    super(
      srtpSessionKey,
      srtpSessionSalt,
      srtcpSessionKey,
      srtcpSessionSalt,
      aes,
    );
  }

  encryptRtp(header: RtpHeader, payload: Buffer, rolloverCounter: number) {
    const hdr = header.serialize(header.serializeSize);

    const iv = this.rtpInitializationVector(
      header.ssrc,
      header.sequenceNumber,
      rolloverCounter,
    );

    const sealed = this.aes.gcmSeal(this.srtpKey(), iv, hdr, payload);

    const dst = Buffer.concat([hdr, sealed.ciphertext, sealed.tag]);
    return dst;
  }

  decryptRtp(
    cipherText: Buffer,
    rolloverCounter: number,
    header = parseSrtpRtpHeader(cipherText, this.aeadAuthTagLen),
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
    const authTagOffset = cipherText.length - this.aeadAuthTagLen;
    const iv = this.rtpInitializationVector(
      header.ssrc,
      header.sequenceNumber,
      rolloverCounter,
    );
    const payload = openOrThrow(
      this.aes.gcmOpen(
        this.srtpKey(),
        iv,
        cipherText.subarray(0, header.payloadOffset),
        cipherText.subarray(header.payloadOffset, authTagOffset),
        cipherText.subarray(authTagOffset),
      ),
      "SRTP",
    );
    finalizeSrtpRtpHeader(header, payload);
    return payload;
  }

  encryptRTCP(rtcpPacket: Buffer, srtcpIndex: number): Buffer {
    const ssrc = rtcpPacket.readUInt32BE(4);

    const addPos = rtcpPacket.length + this.aeadAuthTagLen;
    const dst = Buffer.alloc(addPos + srtcpIndexSize);
    rtcpPacket.slice(0, 8).copy(dst);

    const iv = this.rtcpInitializationVector(ssrc, srtcpIndex);
    const aad = this.rtcpAdditionalAuthenticatedData(rtcpPacket, srtcpIndex);

    const sealed = this.aes.gcmSeal(
      this.srtcpKey(),
      iv,
      aad,
      rtcpPacket.slice(8),
    );
    sealed.ciphertext.copy(dst, 8);
    sealed.tag.copy(dst, 8 + sealed.ciphertext.length);
    aad.slice(8, 12).copy(dst, addPos);

    return dst;
  }

  decryptRTCP(encrypted: Buffer): [Buffer, RtcpHeader] {
    const header = parseSrtcpHeader(
      encrypted,
      this.aeadAuthTagLen,
      srtcpIndexSize,
    );
    const srtcpIndexOffset = encrypted.length - srtcpIndexSize;
    const authTagOffset = srtcpIndexOffset - this.aeadAuthTagLen;

    const ssrc = encrypted.readUInt32BE(4);
    const encodedSrtcpIndex = encrypted.readUInt32BE(srtcpIndexOffset);
    const isEncrypted = encodedSrtcpIndex >>> 31 === 1;
    const srtcpIndex = encodedSrtcpIndex & ~(rtcpEncryptionFlag << 24);

    const iv = this.rtcpInitializationVector(ssrc, srtcpIndex);
    const aad = isEncrypted
      ? Buffer.concat([
          encrypted.subarray(0, 8),
          encrypted.subarray(srtcpIndexOffset),
        ])
      : Buffer.concat([
          encrypted.subarray(0, authTagOffset),
          encrypted.subarray(srtcpIndexOffset),
        ]);
    const cipherText = isEncrypted
      ? encrypted.slice(8, authTagOffset)
      : Buffer.alloc(0);
    const dst = isEncrypted
      ? Buffer.alloc(authTagOffset)
      : Buffer.from(encrypted.subarray(0, authTagOffset));
    if (isEncrypted) {
      encrypted.slice(0, 8).copy(dst);
    }

    const dec = openOrThrow(
      this.aes.gcmOpen(
        this.srtcpKey(),
        iv,
        aad,
        cipherText,
        encrypted.subarray(authTagOffset, srtcpIndexOffset),
      ),
      "SRTCP",
    );

    if (isEncrypted) {
      dec.copy(dst, 8);
    }

    return [dst, header];
  }

  // https://tools.ietf.org/html/rfc7714#section-8.1
  // The IV / AAD bytes are written directly rather than with
  // createBufferWriter: its (number | bigint)[] values make the Sans-I/O
  // scriptc --lib build fail (SC4005) once another caller passes a bigint.
  // It takes the SSRC / sequence number rather than the RtpHeader: passing the
  // header object on to another method also fails that build (SC4005).
  private rtpInitializationVector(
    ssrc: number,
    sequenceNumber: number,
    rolloverCounter: number,
  ) {
    // 00 00 || SSRC || ROC || SEQ
    const iv = this.srtpIv;
    iv.writeUInt16BE(0, 0);
    iv.writeUInt32BE(ssrc, 2);
    iv.writeUInt32BE(rolloverCounter, 6);
    iv.writeUInt16BE(sequenceNumber, 10);
    for (let i = 0; i < iv.length; i++) {
      iv[i] ^= this.srtpSessionSalt[i];
    }
    return iv;
  }

  // https://tools.ietf.org/html/rfc7714#section-9.1
  private rtcpInitializationVector(ssrc: number, srtcpIndex: number) {
    // 00 00 || SSRC || 00 00 || SRTCP index
    const iv = Buffer.alloc(12);
    iv.writeUInt32BE(ssrc, 2);
    iv.writeUInt32BE(srtcpIndex, 8);
    for (let i = 0; i < iv.length; i++) {
      iv[i] ^= this.srtcpSessionSalt[i];
    }
    return iv;
  }

  // https://datatracker.ietf.org/doc/html/rfc7714#section-17
  private rtcpAdditionalAuthenticatedData(
    rtcpPacket: Buffer,
    srtcpIndex: number,
  ) {
    const index = Buffer.alloc(4);
    index.writeUInt32BE(srtcpIndex, 0);
    const aad = Buffer.concat([rtcpPacket.subarray(0, 8), index]);
    aad[8] |= rtcpEncryptionFlag;
    return aad;
  }
}

const srtcpIndexSize = 4;
const rtcpEncryptionFlag = 0x80;

/** The opened plaintext, or SrtpAuthenticationError when the tag did not verify. */
function openOrThrow(
  plaintext: Buffer | undefined,
  packetType: "SRTP" | "SRTCP",
): Buffer {
  if (plaintext === undefined) {
    throw new SrtpAuthenticationError(
      `Failed to authenticate ${packetType} packet`,
    );
  }
  return plaintext;
}
