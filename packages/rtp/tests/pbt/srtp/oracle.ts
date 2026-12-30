/**
 * The SRTP / SRTCP contexts as they were before planning and committing a
 * packet became separate steps (werift 0.29.4): the oracle of the
 * property test. Frozen on purpose; do not follow changes of `src/srtp` here.
 * One exception: `commitPacketIndex` has the later fix that advances over a jump
 * of more than half a cycle at ROC=0. `../srtpRollover` checks that
 * rule on its own, against the indexes really sent.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { RTCP_HEADER_SIZE, RtcpHeader } from "../../../src/rtcp/header";
import { RtpHeader } from "../../../src/rtp/rtp";
import type { SrtpAesProvider } from "../../../src/srtp/cipher/provider";
import {
  ProtectionProfileAeadAes128Gcm,
  ProtectionProfileAes128CmHmacSha1_80,
  type SrtpProfile,
} from "../../../src/srtp/const";
import {
  SrtpAuthenticationError,
  SrtpReplayError,
  SrtpRolloverCounterOverflowError,
} from "../../../src/srtp/error";

/**
 * RFC 3711 requires at least 64. Match libwebrtc (1024) so a NACK
 * retransmission of a lost packet still fits after the stream moved on.
 */
const SRTP_REPLAY_WINDOW_SIZE = 1024;

/**
 * RFC 3711 §3.3.2 receiver replay list: a sliding window over the packet
 * index (SRTP: ROC * 2^16 + SEQ, SRTCP: the 31-bit SRTCP index).
 *
 * `check()` runs before the packet is accepted and `accept()` only after it
 * authenticated, so a forged packet cannot advance or poison the window.
 */
export class SrtpReplayWindow {
  readonly size: number;
  private highest = -1;
  /** Bit i set = index (highest - i) was received. */
  private received = 0n;
  private readonly sizeMask: bigint;

  constructor(size = SRTP_REPLAY_WINDOW_SIZE) {
    this.size = size;
    this.sizeMask = (1n << BigInt(size)) - 1n;
  }

  /** True when `index` is neither a replay nor older than the window. */
  check(index: number): boolean {
    if (this.highest < 0 || index > this.highest) return true;
    const delta = this.highest - index;
    if (delta >= this.size) return false;
    return ((this.received >> BigInt(delta)) & 1n) === 0n;
  }

  /** Record an authenticated `index`. */
  accept(index: number): void {
    if (this.highest < 0) {
      this.highest = index;
      this.received = 1n;
      return;
    }
    if (index > this.highest) {
      const shift = index - this.highest;
      this.received =
        shift >= this.size
          ? 1n
          : ((this.received << BigInt(shift)) | 1n) & this.sizeMask;
      this.highest = index;
      return;
    }
    this.received |= 1n << BigInt(this.highest - index);
  }
}

const minRtpHeaderSize = 12;
const minRtcpPacketSize = 8;

function parseSrtpRtpHeader(
  packet: Buffer,
  authTagLength: number,
  message = "Failed to authenticate SRTP packet",
) {
  const authTagOffset = packet.length - authTagLength;
  assertAuthenticatedPacketLength(
    packet.length >= minRtpHeaderSize + authTagLength,
    message,
  );

  const header = wrapAuthenticationError(
    () =>
      RtpHeader.deSerialize(packet.subarray(0, authTagOffset), {
        // Ciphertext: last octet is not the RFC 3550 padding length yet.
        validatePadding: false,
      }),
    message,
  );
  header.paddingSize = 0;

  assertAuthenticatedPacketLength(
    header.payloadOffset >= minRtpHeaderSize &&
      header.payloadOffset <= authTagOffset,
    message,
  );

  return header;
}

function parseSrtcpHeader(
  packet: Buffer,
  authTagLength: number,
  srtcpIndexSize: number,
  message = "Failed to authenticate SRTCP packet",
) {
  assertAuthenticatedPacketLength(
    packet.length >= minRtcpPacketSize + authTagLength + srtcpIndexSize,
    message,
  );

  return wrapAuthenticationError(
    () => RtcpHeader.deSerialize(packet.subarray(0, RTCP_HEADER_SIZE)),
    message,
  );
}

function assertAuthenticatedPacketLength(condition: boolean, message: string) {
  if (!condition) {
    throw new SrtpAuthenticationError(message);
  }
}

function wrapAuthenticationError<T>(parse: () => T, message: string) {
  try {
    return parse();
  } catch {
    throw new SrtpAuthenticationError(message);
  }
}

function finalizeSrtpRtpHeader(
  header: RtpHeader,
  packet: Buffer,
  message = "Failed to authenticate SRTP packet",
) {
  if (!header.padding) {
    header.paddingSize = 0;
    return header;
  }

  assertAuthenticatedPacketLength(
    packet.length > header.payloadOffset,
    message,
  );

  const paddingSize = packet[packet.length - 1];
  assertAuthenticatedPacketLength(
    paddingSize > 0 && paddingSize <= packet.length - header.payloadOffset,
    message,
  );

  header.paddingSize = paddingSize;
  return header;
}

/**
 * Session keys and the AES implementation shared by the SRTP ciphers
 * (`CipherAesCtr`, `CipherAesGcm`). The packet methods live on
 * the concrete ciphers; `Context.cipher` is their union.
 */
abstract class CipherAesBase {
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

class CipherAesCtr extends CipherAesBase {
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

    const counter = this.generateCounter(
      header.sequenceNumber,
      rolloverCounter,
      header.ssrc,
      this.srtpSessionSalt,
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

    const counter = this.generateCounter(
      header.sequenceNumber,
      rolloverCounter,
      header.ssrc,
      this.srtpSessionSalt,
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

    const counter = this.generateCounter(
      srtcpIndex & 0xffff,
      srtcpIndex >> 16,
      ssrc,
      this.srtcpSessionSalt,
    );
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
    const buf = this.aes.ctr(this.srtcpSessionKey, counter, out.subarray(8));
    buf.copy(out, 8);
    return [out, header];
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

function assertAuthTag(actual: Buffer, expected: Buffer, message: string) {
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new SrtpAuthenticationError(message);
  }
}

class CipherAesGcm extends CipherAesBase {
  readonly aeadAuthTagLen = 16;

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

    const sealed = this.aes.gcmSeal(this.srtpSessionKey, iv, hdr, payload);

    const dst = Buffer.concat([hdr, sealed.ciphertext, sealed.tag]);
    return dst;
  }

  decryptRtp(
    cipherText: Buffer,
    rolloverCounter: number,
    header = parseSrtpRtpHeader(cipherText, this.aeadAuthTagLen),
  ): [Buffer, RtpHeader] {
    const headerBuffer = cipherText.subarray(0, header.payloadOffset);
    const authTagOffset = cipherText.length - this.aeadAuthTagLen;
    const authTag = cipherText.subarray(authTagOffset);

    const dst = Buffer.alloc(cipherText.length - this.aeadAuthTagLen);
    headerBuffer.copy(dst);

    const iv = this.rtpInitializationVector(
      header.ssrc,
      header.sequenceNumber,
      rolloverCounter,
    );

    const enc = cipherText.slice(header.payloadOffset, authTagOffset);

    const dec = openOrThrow(
      this.aes.gcmOpen(this.srtpSessionKey, iv, headerBuffer, enc, authTag),
      "SRTP",
    );

    dec.copy(dst, header.payloadOffset);

    return [
      dst,
      finalizeSrtpRtpHeader(header, dst, "Failed to authenticate SRTP packet"),
    ];
  }

  encryptRTCP(rtcpPacket: Buffer, srtcpIndex: number): Buffer {
    const ssrc = rtcpPacket.readUInt32BE(4);

    const addPos = rtcpPacket.length + this.aeadAuthTagLen;
    const dst = Buffer.alloc(addPos + srtcpIndexSize);
    rtcpPacket.slice(0, 8).copy(dst);

    const iv = this.rtcpInitializationVector(ssrc, srtcpIndex);
    const aad = this.rtcpAdditionalAuthenticatedData(rtcpPacket, srtcpIndex);

    const sealed = this.aes.gcmSeal(
      this.srtcpSessionKey,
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
        this.srtcpSessionKey,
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
    const iv = Buffer.alloc(12);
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

class Context {
  public masterKey: Buffer;
  public masterSalt: Buffer;
  public profile: SrtpProfile;

  srtpSSRCStates: { [ssrc: number]: SrtpSsrcState } = {};
  srtpSessionKey: Buffer;
  srtpSessionSalt: Buffer;
  srtpSessionAuthTag: Buffer;
  srtpSessionAuth: ReturnType<typeof createHmac>;
  srtcpSSRCStates: { [ssrc: number]: SrtcpSSRCState } = {};
  srtcpSessionKey: Buffer;
  srtcpSessionSalt: Buffer;
  srtcpSessionAuthTag: Buffer;
  srtcpSessionAuth: ReturnType<typeof createHmac>;

  cipher: CipherAesCtr | CipherAesGcm;
  /** AES implementation (injected so the context stays Sans-I/O). */
  protected readonly aes: SrtpAesProvider;

  constructor(
    masterKey: Buffer,
    masterSalt: Buffer,
    profile: SrtpProfile,
    aes: SrtpAesProvider,
  ) {
    this.aes = aes;
    this.masterKey = masterKey;
    this.masterSalt = masterSalt;
    this.profile = profile;
    {
      // AES-ECB plaintext require 16byte
      // so need to padding to 14 byte
      const diff = 14 - masterSalt.length;
      if (diff > 0) {
        this.masterSalt = Buffer.concat([masterSalt, Buffer.alloc(diff)]);
      }
    }

    this.srtpSessionKey = this.generateSessionKey(0);
    this.srtpSessionSalt = this.generateSessionSalt(2);
    this.srtpSessionAuthTag = this.generateSessionAuthTag(1);
    this.srtpSessionAuth = createHmac("sha1", this.srtpSessionAuthTag);

    this.srtcpSessionKey = this.generateSessionKey(3);
    this.srtcpSessionSalt = this.generateSessionSalt(5);
    this.srtcpSessionAuthTag = this.generateSessionAuthTag(4);
    this.srtcpSessionAuth = createHmac("sha1", this.srtcpSessionAuthTag);

    switch (profile) {
      case ProtectionProfileAes128CmHmacSha1_80:
        this.cipher = new CipherAesCtr(
          this.srtpSessionKey,
          this.srtpSessionSalt,
          this.srtcpSessionKey,
          this.srtcpSessionSalt,
          this.srtpSessionAuthTag,
          this.srtcpSessionAuthTag,
          aes,
        );
        break;
      case ProtectionProfileAeadAes128Gcm:
        this.cipher = new CipherAesGcm(
          this.srtpSessionKey,
          this.srtpSessionSalt,
          this.srtcpSessionKey,
          this.srtcpSessionSalt,
          aes,
        );
        break;
    }
  }

  generateSessionKey(label: number) {
    let sessionKey = Buffer.from(this.masterSalt);

    const labelAndIndexOverKdr = Buffer.from([
      label,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
    ]);
    for (
      let i = labelAndIndexOverKdr.length - 1, j = sessionKey.length - 1;
      i >= 0;
      i--, j--
    ) {
      sessionKey[j] = sessionKey[j] ^ labelAndIndexOverKdr[i];
    }

    sessionKey = Buffer.concat([sessionKey, Buffer.from([0x00, 0x00])]);
    return this.aes.ecbEncryptBlock(this.masterKey, sessionKey);
  }

  generateSessionSalt(label: number) {
    let sessionSalt: Buffer = Buffer.from(this.masterSalt);
    const labelAndIndexOverKdr = Buffer.from([
      label,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
    ]);
    for (
      let i = labelAndIndexOverKdr.length - 1, j = sessionSalt.length - 1;
      i >= 0;
      i--, j--
    ) {
      sessionSalt[j] = sessionSalt[j] ^ labelAndIndexOverKdr[i];
    }
    sessionSalt = Buffer.concat([sessionSalt, Buffer.from([0x00, 0x00])]);
    sessionSalt = this.aes.ecbEncryptBlock(this.masterKey, sessionSalt);
    return sessionSalt.subarray(0, 14);
  }

  generateSessionAuthTag(label: number) {
    const sessionAuthTag = Buffer.from(this.masterSalt);
    const labelAndIndexOverKdr = Buffer.from([
      label,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
    ]);
    for (
      let i = labelAndIndexOverKdr.length - 1, j = sessionAuthTag.length - 1;
      i >= 0;
      i--, j--
    ) {
      sessionAuthTag[j] = sessionAuthTag[j] ^ labelAndIndexOverKdr[i];
    }
    let firstRun: Buffer = Buffer.concat([
      sessionAuthTag,
      Buffer.from([0x00, 0x00]),
    ]);
    let secondRun: Buffer = Buffer.concat([
      sessionAuthTag,
      Buffer.from([0x00, 0x01]),
    ]);
    firstRun = this.aes.ecbEncryptBlock(this.masterKey, firstRun);
    secondRun = this.aes.ecbEncryptBlock(this.masterKey, secondRun);
    return Buffer.concat([firstRun, secondRun.subarray(0, 4)]);
  }

  getSrtpSsrcState(ssrc: number) {
    let s = this.srtpSSRCStates[ssrc];
    if (s) return s;
    s = {
      ssrc,
      rolloverCounter: 0,
      lastSequenceNumber: 0,
    };
    this.srtpSSRCStates[ssrc] = s;
    return s;
  }

  getSrtcpSsrcState(ssrc: number) {
    let s = this.srtcpSSRCStates[ssrc];
    if (s) return s;
    s = {
      srtcpIndex: 0,
      ssrc,
    };
    this.srtcpSSRCStates[ssrc] = s;
    return s;
  }

  // RFC 3711 3.3.1.  Packet Index Determination, and ROC, s_l Update
  // The state keeps only the highest accepted index (ROC, s_l). Each packet
  // estimates its own ROC from it, so out-of-order packets, duplicates and
  // retransmissions never shift the ROC of later packets.

  /**
   * Estimates the ROC of a packet without touching the state
   * (RFC 3711 Appendix A).
   *
   * A packet guessed to belong to the cycle before ROC=0 is clamped to 0
   * (negative ROC is not representable, see #94).
   *
   * @throws {SrtpRolloverCounterOverflowError} when the packet belongs to the
   * cycle after ROC=0xFFFFFFFF (re-keying is required).
   */
  estimateRolloverCounter(sequenceNumber: number, s: SrtpSsrcState): number {
    const roc = guessRolloverCounter(sequenceNumber, s);
    if (roc < 0) {
      return 0;
    }
    if (roc > MaxRolloverCounter) {
      throw new SrtpRolloverCounterOverflowError(s.ssrc);
    }
    return roc;
  }

  /**
   * Advances the highest accepted index (ROC, s_l) only when the packet is
   * newer than it. Older packets and duplicates leave the state unchanged.
   */
  commitPacketIndex(
    sequenceNumber: number,
    rolloverCounter: number,
    s: SrtpSsrcState,
  ) {
    if (!s.rolloverHasProcessed) {
      s.rolloverHasProcessed = true;
      s.rolloverCounter = rolloverCounter;
      s.lastSequenceNumber = sequenceNumber;
      return;
    }
    const delta =
      packetIndex(rolloverCounter, sequenceNumber) -
      packetIndex(s.rolloverCounter, s.lastSequenceNumber);
    if (delta > 0) {
      s.rolloverCounter = rolloverCounter;
      s.lastSequenceNumber = sequenceNumber;
    }
  }

  /**
   * @deprecated Use {@link Context.estimateRolloverCounter} and
   * {@link Context.commitPacketIndex}. Kept for compatibility.
   * @returns the ROC to use for this packet
   */
  updateRolloverCount(sequenceNumber: number, s: SrtpSsrcState) {
    const roc = this.estimateRolloverCounter(sequenceNumber, s);
    this.commitPacketIndex(sequenceNumber, roc, s);
    return roc;
  }

  generateSrtpAuthTag(buf: Buffer, roc: number) {
    this.srtpSessionAuth = createHmac("sha1", this.srtpSessionAuthTag);
    const rocRaw = Buffer.alloc(4);
    rocRaw.writeUInt32BE(roc);

    return this.srtpSessionAuth
      .update(buf)
      .update(rocRaw)
      .digest()
      .slice(0, 10);
  }

  index(ssrc: number) {
    const s = this.srtcpSSRCStates[ssrc];
    if (!s) {
      return 0;
    }
    return s.srtcpIndex;
  }

  setIndex(ssrc: number, index: number) {
    const s = this.getSrtcpSsrcState(ssrc);
    s.srtcpIndex = index % 0x7fffffff;
  }
}

interface SrtpSsrcState {
  ssrc: number;
  /** ROC of the highest accepted packet index (RFC 3711 ROC) */
  rolloverCounter: number;
  /** whether the highest accepted packet index has been initialized */
  rolloverHasProcessed?: boolean;
  /** sequence number of the highest accepted packet index (RFC 3711 s_l) */
  lastSequenceNumber: number;
}

type SrtcpSSRCState = {
  srtcpIndex: number;
  ssrc: number;
};

const SequenceNumberCycle = 0x10000;
const HalfSequenceNumberCycle = 0x8000;
const MaxRolloverCounter = 0xffffffff;

/** 48bit packet index (fits in Number.MAX_SAFE_INTEGER) */
const packetIndex = (rolloverCounter: number, sequenceNumber: number) =>
  rolloverCounter * SequenceNumberCycle + sequenceNumber;

/** RFC 3711 Appendix A. may return -1 or 2^32 */
const guessRolloverCounter = (sequenceNumber: number, s: SrtpSsrcState) => {
  if (!s.rolloverHasProcessed) {
    return 0;
  }
  const { rolloverCounter, lastSequenceNumber } = s;
  if (lastSequenceNumber < HalfSequenceNumberCycle) {
    return sequenceNumber - lastSequenceNumber > HalfSequenceNumberCycle
      ? rolloverCounter - 1
      : rolloverCounter;
  }
  return lastSequenceNumber - HalfSequenceNumberCycle > sequenceNumber
    ? rolloverCounter + 1
    : rolloverCounter;
};

export class SrtpContext extends Context {
  /** Receive-side replay windows (RFC 3711 §3.3.2), per SSRC. */
  /** @internal */
  readonly rtpReplayWindows: { [ssrc: number]: SrtpReplayWindow } = {};

  constructor(
    masterKey: Buffer,
    masterSalt: Buffer,
    profile: SrtpProfile,
    aes: SrtpAesProvider,
  ) {
    super(masterKey, masterSalt, profile, aes);
  }

  encryptRtp(payload: Buffer, header: RtpHeader) {
    const s = this.getSrtpSsrcState(header.ssrc);
    const roc = this.estimateRolloverCounter(header.sequenceNumber, s);

    // Narrowed to one cipher class before the call: an RtpHeader passed to a
    // method of the CipherAesCtr | CipherAesGcm union makes the Sans-I/O
    // scriptc --lib build fail (SC4005).
    const cipher = this.cipher;
    const enc =
      cipher instanceof CipherAesGcm
        ? cipher.encryptRtp(header, payload, roc)
        : cipher.encryptRtp(header, payload, roc);
    this.commitPacketIndex(header.sequenceNumber, roc, s);
    return enc;
  }

  decryptRtp(cipherText: Buffer): [Buffer, RtpHeader] {
    const header = parseSrtpRtpHeader(cipherText, this.rtpAuthTagLength);

    const existingState = this.srtpSSRCStates[header.ssrc];
    // A field-by-field copy: object spread has no scriptc --lib lowering.
    const nextState: SrtpSsrcState = existingState
      ? {
          ssrc: existingState.ssrc,
          rolloverCounter: existingState.rolloverCounter,
          rolloverHasProcessed: existingState.rolloverHasProcessed,
          lastSequenceNumber: existingState.lastSequenceNumber,
        }
      : {
          ssrc: header.ssrc,
          rolloverCounter: 0,
          lastSequenceNumber: 0,
        };
    let roc: number;
    try {
      roc = this.estimateRolloverCounter(header.sequenceNumber, nextState);
    } catch (error) {
      if (error instanceof SrtpRolloverCounterOverflowError) {
        throw new SrtpAuthenticationError(error.message);
      }
      throw error;
    }

    // RFC 3711 §3.3.2: reject replayed / too-old packets by packet index.
    // A new SSRC gets its window only after authentication, so forged
    // packets with arbitrary SSRCs cannot grow receiver state.
    const index = roc * 0x10000 + header.sequenceNumber;
    const existingReplay = this.rtpReplayWindows[header.ssrc];
    if (existingReplay && !existingReplay.check(index)) {
      throw new SrtpReplayError(
        `SRTP replay rejected (ssrc=${header.ssrc} index=${index})`,
      );
    }

    // Narrowed per cipher class for scriptc --lib (see encryptRtp).
    const cipher = this.cipher;
    const dec =
      cipher instanceof CipherAesGcm
        ? cipher.decryptRtp(cipherText, roc, header)
        : cipher.decryptRtp(cipherText, roc, header);
    const replay = existingReplay ?? new SrtpReplayWindow();
    replay.accept(index);
    this.rtpReplayWindows[header.ssrc] = replay;
    this.commitPacketIndex(header.sequenceNumber, roc, nextState);
    if (existingState) {
      // Field by field rather than Object.assign (no scriptc --lib lowering).
      existingState.rolloverCounter = nextState.rolloverCounter;
      existingState.rolloverHasProcessed = nextState.rolloverHasProcessed;
      existingState.lastSequenceNumber = nextState.lastSequenceNumber;
    } else {
      this.srtpSSRCStates[header.ssrc] = nextState;
    }

    return dec;
  }

  private get rtpAuthTagLength() {
    return this.profile === ProtectionProfileAeadAes128Gcm ? 16 : 10;
  }
}

export class SrtcpContext extends Context {
  /** Receive-side replay windows (RFC 3711 §3.3.2), per SSRC. */
  /** @internal */
  readonly rtcpReplayWindows: { [ssrc: number]: SrtpReplayWindow } = {};

  constructor(
    masterKey: Buffer,
    masterSalt: Buffer,
    profile: SrtpProfile,
    aes: SrtpAesProvider,
  ) {
    super(masterKey, masterSalt, profile, aes);
  }

  encryptRTCP(rawRtcp: Buffer) {
    const ssrc = rawRtcp.readUInt32BE(4);
    const s = this.getSrtcpSsrcState(ssrc);
    s.srtcpIndex++;
    if (s.srtcpIndex >> maxSRTCPIndex) {
      s.srtcpIndex = 0;
    }
    const enc = this.cipher.encryptRTCP(rawRtcp, s.srtcpIndex);
    return enc;
  }

  decryptRTCP(encrypted: Buffer): [Buffer, RtcpHeader] {
    // RFC 3711 §3.3.2: the E-flag + 31-bit SRTCP index trails the packet
    // (before the auth tag for AES-CM, after the AEAD tag for AES-GCM).
    const indexOffset =
      this.profile === ProtectionProfileAeadAes128Gcm
        ? encrypted.length - srtcpIndexSize
        : encrypted.length - srtcpAuthTagLength - srtcpIndexSize;
    if (indexOffset < 8) {
      // Too short to carry an index; let the cipher report it.
      return this.cipher.decryptRTCP(encrypted);
    }
    const ssrc = encrypted.readUInt32BE(4);
    const index = encrypted.readUInt32BE(indexOffset) & maxSRTCPIndex;
    // A new SSRC gets its window only after authentication (see SrtpContext).
    const existingReplay = this.rtcpReplayWindows[ssrc];
    if (existingReplay && !existingReplay.check(index)) {
      throw new SrtpReplayError(
        `SRTCP replay rejected (ssrc=${ssrc} index=${index})`,
      );
    }
    const dec = this.cipher.decryptRTCP(encrypted);
    const replay = existingReplay ?? new SrtpReplayWindow();
    replay.accept(index);
    this.rtcpReplayWindows[ssrc] = replay;
    return dec;
  }
}

const maxSRTCPIndex = 0x7fffffff;
/** HMAC-SHA1-80 tag length of the AES-CM SRTCP profile. */
const srtcpAuthTagLength = 10;
