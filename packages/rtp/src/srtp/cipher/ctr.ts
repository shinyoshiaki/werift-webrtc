// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { createHmac, timingSafeEqual } from "crypto";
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
import type { SrtpAesProvider } from "./provider";

export class CipherAesCtr extends CipherAesBase {
  private srtpSessionAuthTag: Buffer;
  private srtcpSessionAuthTag: Buffer;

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

    const enc = this.aes.ctr(this.srtpSessionKey, counter, payload);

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
    const authTagOffset = cipherText.length - this.authTagLength;
    const encryptedPacket = cipherText.subarray(0, authTagOffset);
    const actualAuthTag = cipherText.subarray(authTagOffset);

    const expectedAuthTag = this.generateSrtpAuthTag(
      rolloverCounter,
      encryptedPacket.subarray(0, header.payloadOffset),
      encryptedPacket.subarray(header.payloadOffset),
    );
    assertAuthTag(
      actualAuthTag,
      expectedAuthTag,
      "Failed to authenticate SRTP packet",
    );

    const counter = this.rtpIv(
      header.ssrc,
      header.sequenceNumber,
      rolloverCounter,
    );
    const payload = encryptedPacket.subarray(header.payloadOffset);
    const buf = this.aes.ctr(this.srtpSessionKey, counter, payload);

    const dst = Buffer.concat([
      encryptedPacket.subarray(0, header.payloadOffset),
      buf,
    ]);

    return [
      dst,
      finalizeSrtpRtpHeader(header, dst, "Failed to authenticate SRTP packet"),
    ];
  }

  encryptRTCP(rtcpPacket: Buffer, srtcpIndex: number): Buffer {
    let out = Buffer.from(rtcpPacket);
    const ssrc = out.readUInt32BE(4);

    const counter = this.rtcpIv(ssrc, srtcpIndex);
    // Encrypt everything after header
    const buf = this.aes.ctr(this.srtcpSessionKey, counter, out.slice(8));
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
    const buf = this.aes.ctr(this.srtcpSessionKey, counter, out.subarray(8));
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
    const srtcpSessionAuth = createHmac("sha1", this.srtcpSessionAuthTag);
    return srtcpSessionAuth.update(buf).digest().slice(0, 10);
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
    const srtpSessionAuth = createHmac("sha1", this.srtpSessionAuthTag);
    const rocRaw = Buffer.alloc(4);
    rocRaw.writeUInt32BE(roc);

    for (const buf of buffers) {
      srtpSessionAuth.update(buf);
    }
    return srtpSessionAuth.update(rocRaw).digest().subarray(0, 10);
  }
}

const srtcpIndexSize = 4;

function assertAuthTag(actual: Buffer, expected: Buffer, message: string) {
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new SrtpAuthenticationError(message);
  }
}
