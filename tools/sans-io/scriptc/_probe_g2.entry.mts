// scriptc --lib facade for the Sans-I/O modules of packages/rtp.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import { assertRtpCodecPayloadLength } from "../../../packages/rtp/src/codec/assertPayload.ts";
import { leb128encode } from "../../../packages/rtp/src/codec/leb128.ts";
import { uint16Add } from "../../../packages/rtp/src/imports/commonSansIo.ts";
import { MTU } from "../../../packages/rtp/src/const.ts";
import ExpGolomb from "../../../packages/rtp/src/extra/container/mp4/exp-golomb.ts";
import { annexb2avcc } from "../../../packages/rtp/src/extra/container/mp4/h264.ts";
import SPSParser from "../../../packages/rtp/src/extra/container/mp4/sps-parser.ts";
import {
  getOpusPacketSamples,
  OggParser,
  oggCrc32,
} from "../../../packages/rtp/src/extra/container/ogg/index.ts";
import {
  build,
  element,
  getNumberByteLength,
  ID,
  number,
} from "../../../packages/rtp/src/extra/container/webm/ebml/index.ts";
import { DtxBase } from "../../../packages/rtp/src/extra/processor/dtx.ts";
import { RtcpHeader } from "../../../packages/rtp/src/rtcp/header.ts";
import { FullIntraRequest } from "../../../packages/rtp/src/rtcp/psfb/fullIntraRequest.ts";
import { PictureLossIndication } from "../../../packages/rtp/src/rtcp/psfb/pictureLossIndication.ts";
import { ReceiverEstimatedMaxBitrate } from "../../../packages/rtp/src/rtcp/psfb/remb.ts";
import { RtcpRrPacket } from "../../../packages/rtp/src/rtcp/rr.ts";
import { GenericNack } from "../../../packages/rtp/src/rtcp/rtpfb/nack.ts";
import { RtcpSourceDescriptionPacket } from "../../../packages/rtp/src/rtcp/sdes.ts";
import { ntpTime2Sec, RtcpSrPacket } from "../../../packages/rtp/src/rtcp/sr.ts";
import { RtcpTransportLayerFeedbackType } from "../../../packages/rtp/src/rtcp/rtpfb/const.ts";
import { TwccReferenceTimeUnwrapper } from "../../../packages/rtp/src/rtcp/rtpfb/twccReferenceTime.ts";
import {
  compareTransportWideSeq,
  TransportWideSeqUnwrapper,
} from "../../../packages/rtp/src/rtcp/rtpfb/transportWideSequence.ts";
import {
  deserializeAbsSendTime,
  deserializeAudioLevelIndication,
  deserializeUint16BE,
  serializeAbsSendTime,
  serializeAudioLevelIndication,
  serializeTransportWideCC,
} from "../../../packages/rtp/src/rtp/headerExtension.ts";
import {
  keyLength,
  ProtectionProfileAeadAes128Gcm,
  ProtectionProfileAes128CmHmacSha1_80,
} from "../../../packages/rtp/src/srtp/const.ts";
import { CipherAesBase } from "../../../packages/rtp/src/srtp/cipher/index.ts";
import type {
  SrtpAeadSealed,
  SrtpAesProvider,
} from "../../../packages/rtp/src/srtp/cipher/provider.ts";
import { Context } from "../../../packages/rtp/src/srtp/context/context.ts";
import { SrtcpContext } from "../../../packages/rtp/src/srtp/context/srtcp.ts";
import { SrtpContext } from "../../../packages/rtp/src/srtp/context/srtp.ts";
import { Session } from "../../../packages/rtp/src/srtp/session.ts";
// The SRTP code takes `RtpHeader` through `import type`; passing an instance
// built from the `sansio.ts` barrel's re-export makes `--lib` fail with SC4005,
// one built from `rtp/rtp.ts` directly builds (scriptc 0.6.0, wave 4b).
import { RtpHeader as SrtpRtpHeader } from "../../../packages/rtp/src/rtp/rtp.ts";
import { SrtpReplayError } from "../../../packages/rtp/src/srtp/error.ts";
import { SrtpReplayWindow } from "../../../packages/rtp/src/srtp/replay.ts";
import { MuteCallback } from "../../../packages/rtp/src/extra/processor/muteCallback.ts";
import {
  AacHbrRtpPayload,
  appendRfc3550Padding,
  AV1RtpPayload,
  createRtxPaddingPacket,
  G722RtpPayload,
  H264RtpPayload,
  H265RtpPayload,
  OpusRtpPayload,
  PcmaRtpPayload,
  PcmuRtpPayload,
  Red,
  RedEncoder,
  RtcpPacketConverter,
  RtpBuilder,
  RtpHeader,
  RtpPacket,
  TelephoneEventRtpPayload,
  unwrapRtx,
  Vp8RtpPayload,
  Vp9RtpPayload,
  wrapRtx,
} from "../../../packages/rtp/src/sansio.ts";

export function leb128(value: number): Uint8Array {
  return Buffer.from(leb128encode(value));
}

/** Returns 1 when the payload is at least `minLength` bytes, 0 otherwise. */
export function payloadLongEnough(data: Uint8Array, minLength: number): number {
  try {
    assertRtpCodecPayloadLength(Buffer.from(data), minLength, "facade");
    return 1;
  } catch {
    return 0;
  }
}

export function constantsSum(): number {
  return (
    MTU +
    RtcpTransportLayerFeedbackType +
    keyLength(ProtectionProfileAes128CmHmacSha1_80)
  );
}

/** Unwraps a sequence of 24-bit TWCC reference times and returns the last one in ms. */
export function twccUnwrapLastMs(referenceTimes: Uint8Array): number {
  const unwrapper = new TwccReferenceTimeUnwrapper();
  let last = 0;
  for (let i = 0; i < referenceTimes.length; i++) {
    last = unwrapper.unwrapBaseMs(referenceTimes[i]);
  }
  return last;
}

/** Feeds the SRTP indexes through a replay window and returns how many were accepted. */
export function srtpReplayAccepted(indexes: Uint8Array): number {
  const window = new SrtpReplayWindow();
  let accepted = 0;
  for (let i = 0; i < indexes.length; i++) {
    if (window.check(indexes[i])) {
      window.accept(indexes[i]);
      accepted++;
    }
  }
  return accepted;
}

export function srtpReplayErrorName(): string {
  return new SrtpReplayError("replayed").name;
}

export function expGolombUeg(data: Uint8Array): number {
  return new ExpGolomb(data).readUEG();
}

export function spsProfileIdc(sps: Uint8Array): number {
  return SPSParser.parseSPS(sps).profile_idc;
}

export function annexbToAvcc(data: Uint8Array): Uint8Array {
  return Buffer.from(annexb2avcc(Buffer.from(data)));
}

export function oggSegmentCount(data: Uint8Array): number {
  const parser = new OggParser();
  parser.read(Buffer.from(data));
  return parser.exportSegments().length;
}

export function oggChecksum(data: Uint8Array): number {
  return oggCrc32(data);
}

export function opusPacketSamples(packet: Uint8Array): number {
  return getOpusPacketSamples(packet) ?? -1;
}

export function ebmlVersionElement(version: number): Uint8Array {
  return build(element(ID.EBMLVersion, number(version)));
}

export function numberByteLength(value: number): number {
  return getNumberByteLength(value);
}

/** Unwraps 16-bit transport-wide sequence numbers (two bytes each, big endian) and returns the last one. */
export function transportWideUnwrapLast(data: Uint8Array): number {
  const unwrapper = new TransportWideSeqUnwrapper();
  let last = 0;
  for (let i = 0; i + 1 < data.length; i += 2) {
    last = unwrapper.unwrap((data[i] << 8) | data[i + 1]);
  }
  return last;
}

export function transportWideCompare(a: number, b: number): number {
  return compareTransportWideSeq(a, uint16Add(b, 0));
}

export function transportWideCcRoundTrip(seq: number): number {
  return deserializeUint16BE(serializeTransportWideCC(seq));
}

/** Writes the 24-bit abs-send-time of an NTP time (seconds, fraction) and reads it back. */
export function absSendTimeRoundTrip(seconds: number, fraction: number): number {
  const ntp = (BigInt(seconds) << 32n) | BigInt(fraction);
  return deserializeAbsSendTime(serializeAbsSendTime(ntp));
}

/**
 * NOT AES: a keyed XOR stand-in so the facade can drive the SRTP contexts and
 * ciphers through `SrtpAesProvider`. A native host supplies real AES-128
 * (ECB / CTR / GCM) the same way; scriptc 0.6.0 cannot lower
 * `createCipheriv` (SC4005).
 */
class FacadeXorAes implements SrtpAesProvider {
  ecbEncryptBlock(key: Buffer, block: Buffer): Buffer {
    const out = Buffer.alloc(block.length);
    for (let i = 0; i < block.length; i++) {
      out[i] = block[i] ^ key[i % key.length];
    }
    return out;
  }

  ctr(key: Buffer, counter: Buffer, data: Buffer): Buffer {
    const stream = this.ecbEncryptBlock(key, counter);
    const out = Buffer.alloc(data.length);
    for (let i = 0; i < data.length; i++) {
      out[i] = data[i] ^ stream[i % stream.length];
    }
    return out;
  }

  gcmSeal(key: Buffer, iv: Buffer, aad: Buffer, plaintext: Buffer): SrtpAeadSealed {
    const ciphertext = this.ctr(key, iv, plaintext);
    return { ciphertext, tag: this.tag(key, aad, ciphertext) };
  }

  gcmOpen(
    key: Buffer,
    iv: Buffer,
    aad: Buffer,
    ciphertext: Buffer,
    tag: Buffer,
  ): Buffer | undefined {
    if (Buffer.compare(this.tag(key, aad, ciphertext), tag) !== 0) {
      return undefined;
    }
    return this.ctr(key, iv, ciphertext);
  }

  private tag(key: Buffer, aad: Buffer, ciphertext: Buffer): Buffer {
    const tag = Buffer.alloc(16);
    for (let i = 0; i < aad.length; i++) tag[i % 16] ^= aad[i];
    for (let i = 0; i < ciphertext.length; i++) tag[(i + 7) % 16] ^= ciphertext[i];
    return this.ecbEncryptBlock(key, tag);
  }
}

const srtpProfileOf = (gcm: boolean) =>
  gcm ? ProtectionProfileAeadAes128Gcm : ProtectionProfileAes128CmHmacSha1_80;

/**
 * Protects one RTP packet with an SRTP context and unprotects it with another
 * of the same keys; returns the recovered RTP packet (header + payload).
 */
export function srtpRoundTrip(
  gcm: boolean,
  masterKey: Uint8Array,
  masterSalt: Uint8Array,
  ssrc: number,
  sequenceNumber: number,
  payload: Uint8Array,
): Uint8Array {
  const aes = new FacadeXorAes();
  const profile = srtpProfileOf(gcm);
  const sender = new SrtpContext(Buffer.from(masterKey), Buffer.from(masterSalt), profile, aes);
  const receiver = new SrtpContext(Buffer.from(masterKey), Buffer.from(masterSalt), profile, aes);
  const header = new SrtpRtpHeader({ ssrc, sequenceNumber, payloadType: 96 });
  const [packet] = receiver.decryptRtp(sender.encryptRtp(Buffer.from(payload), header));
  return packet;
}

/** SRTCP protect → unprotect of one RTCP packet; returns the recovered packet. */
export function srtcpRoundTrip(
  gcm: boolean,
  masterKey: Uint8Array,
  masterSalt: Uint8Array,
  rtcp: Uint8Array,
): Uint8Array {
  const aes = new FacadeXorAes();
  const profile = srtpProfileOf(gcm);
  const sender = new SrtcpContext(Buffer.from(masterKey), Buffer.from(masterSalt), profile, aes);
  const receiver = new SrtcpContext(Buffer.from(masterKey), Buffer.from(masterSalt), profile, aes);
  const [packet] = receiver.decryptRTCP(sender.encryptRTCP(Buffer.from(rtcp)));
  return packet;
}

/** SRTP session key (KDF label 0) of a context; its SRTCP salt length via the cipher. */
export function srtpSessionKey(
  gcm: boolean,
  masterKey: Uint8Array,
  masterSalt: Uint8Array,
): Uint8Array {
  const context = new Context(
    Buffer.from(masterKey),
    Buffer.from(masterSalt),
    srtpProfileOf(gcm),
    new FacadeXorAes(),
  );
  const cipher: CipherAesBase = context.cipher;
  return Buffer.concat([cipher.srtpSessionKey, context.generateSrtpAuthTag(Buffer.from(masterSalt), 1)]);
}

class FacadeSrtpSession extends Session<SrtpContext> {
  start(masterKey: Buffer, masterSalt: Buffer, gcm: boolean) {
    const aes = new FacadeXorAes();
    this.localContext = new SrtpContext(masterKey, masterSalt, srtpProfileOf(gcm), aes);
    this.remoteContext = new SrtpContext(masterKey, masterSalt, srtpProfileOf(gcm), aes);
  }
}

/** Starts a session (local keys = remote keys) and round-trips one RTP payload through it. */
export function srtpSessionRoundTrip(
  gcm: boolean,
  masterKey: Uint8Array,
  masterSalt: Uint8Array,
  payload: Uint8Array,
): Uint8Array {
  const session = new FacadeSrtpSession();
  const key = Buffer.from(masterKey);
  const salt = Buffer.from(masterSalt);
  session.start(key, salt, gcm);
  const header = new SrtpRtpHeader({ ssrc: 1, sequenceNumber: 1, payloadType: 96 });
  const [packet] = session.remoteContext.decryptRtp(
    session.localContext.encryptRtp(Buffer.from(payload), header),
  );
  return packet;
}
