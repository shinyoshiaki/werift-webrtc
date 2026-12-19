import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  timingSafeEqual,
} from "crypto";
import type { RtcpHeader } from "../../rtcp/header";
import type { RtpHeader } from "../../rtp/rtp";
import { SrtpAuthenticationError } from "../error";
import {
  finalizeSrtpRtpHeader,
  parseSrtcpHeader,
  parseSrtpRtpHeader,
} from "../packet";
import { CipherAesBase, SecretKeySlot } from ".";

export class CipherAesCtr extends CipherAesBase {
  private srtpSessionAuthTag: Buffer;
  private srtcpSessionAuthTag: Buffer;
  /** Key objects of the HMAC-SHA1 session auth keys. */
  private readonly srtpAuthKeySlot = new SecretKeySlot();
  private readonly srtcpAuthKeySlot = new SecretKeySlot();

  readonly authTagLength = 10;

  constructor(
    srtpSessionKey: Buffer,
    srtpSessionSalt: Buffer,
    srtcpSessionKey: Buffer,
    srtcpSessionSalt: Buffer,
    srtpSessionAuthTag: Buffer,
    srtcpSessionAuthTag: Buffer,
  ) {
    super(srtpSessionKey, srtpSessionSalt, srtcpSessionKey, srtcpSessionSalt);
    this.srtpSessionAuthTag = srtpSessionAuthTag;
    this.srtcpSessionAuthTag = srtcpSessionAuthTag;
  }

  encryptRtp(header: RtpHeader, payload: Buffer, rolloverCounter: number) {
    const headerBuffer = header.serialize(header.serializeSize);

    const counter = this.generateCounter(
      header.sequenceNumber,
      rolloverCounter,
      header.ssrc,
      this.srtpSessionSalt,
    );

    const cipher = createCipheriv("aes-128-ctr", this.srtpKey(), counter);
    const enc = cipher.update(payload);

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

    const counter = this.generateCounter(
      header.sequenceNumber,
      rolloverCounter,
      header.ssrc,
      this.srtpSessionSalt,
    );
    const cipher = createDecipheriv("aes-128-ctr", this.srtpKey(), counter);
    const payload = encryptedPacket.subarray(header.payloadOffset);
    const buf = cipher.update(payload);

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

    const counter = this.generateCounter(
      srtcpIndex & 0xffff,
      srtcpIndex >> 16,
      ssrc,
      this.srtcpSessionSalt,
    );
    const cipher = createCipheriv("aes-128-ctr", this.srtcpKey(), counter);
    // Encrypt everything after header
    const buf = cipher.update(out.slice(8));
    buf.copy(out, 8);
    out = Buffer.concat([out, Buffer.alloc(4)]);
    out.writeUInt32BE(srtcpIndex, out.length - 4);
    out[out.length - 4] |= 0x80;
    const authTag = this.generateSrtcpAuthTag(out);
    out = Buffer.concat([out, authTag]);

    return out;
  }

  decryptRTCP(encrypted: Buffer): [Buffer, RtcpHeader] {
    const header = parseSrtcpHeader(
      encrypted,
      this.authTagLength,
      srtcpIndexSize,
    );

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

    const isEncrypted = encrypted[tailOffset] >>> 7;
    if (isEncrypted === 0) return [out, header];

    let srtcpIndex = encrypted.readUInt32BE(tailOffset);
    srtcpIndex &= ~(1 << 31);

    const ssrc = encrypted.readUInt32BE(4);

    const counter = this.generateCounter(
      srtcpIndex & 0xffff,
      srtcpIndex >> 16,
      ssrc,
      this.srtcpSessionSalt,
    );
    const cipher = createDecipheriv("aes-128-ctr", this.srtcpKey(), counter);
    const buf = cipher.update(out.subarray(8));
    buf.copy(out, 8);
    return [out, header];
  }

  generateSrtcpAuthTag(buf: Buffer) {
    const srtcpSessionAuth = createHmac(
      "sha1",
      this.srtcpAuthKeySlot.get(this.srtcpSessionAuthTag),
    );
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
    const srtpSessionAuth = createHmac(
      "sha1",
      this.srtpAuthKeySlot.get(this.srtpSessionAuthTag),
    );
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
