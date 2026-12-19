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
  SrtpKeyHandle,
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

export function audioLevelRoundTrip(level: number): number {
  return deserializeAudioLevelIndication(
    Buffer.from(serializeAudioLevelIndication(level)),
  ).level;
}

export function rtcpHeaderRoundTrip(data: Uint8Array): Uint8Array {
  return RtcpHeader.deSerialize(Buffer.from(data)).serialize();
}

/** deSerialize -> serialize of a whole RTCP packet (header + body) of type SR / RR / SDES / RTPFB NACK. */
export function rtcpPacketRoundTrip(data: Uint8Array): Uint8Array {
  const buf = Buffer.from(data);
  const header = RtcpHeader.deSerialize(buf);
  const body = buf.subarray(4);
  switch (header.type) {
    case RtcpSrPacket.type:
      return RtcpSrPacket.deSerialize(body, header.count).serialize();
    case RtcpRrPacket.type:
      return RtcpRrPacket.deSerialize(body, header.count).serialize();
    case RtcpSourceDescriptionPacket.type:
      return RtcpSourceDescriptionPacket.deSerialize(body, header).serialize();
    default:
      return GenericNack.deSerialize(body, header).serialize();
  }
}

/** deSerialize -> serialize of a payload-specific feedback body (FMT 1 PLI, 4 FIR, 15 REMB). */
export function psfbRoundTrip(fmt: number, data: Uint8Array): Uint8Array {
  const buf = Buffer.from(data);
  switch (fmt) {
    case PictureLossIndication.count:
      return PictureLossIndication.deSerialize(buf).serialize();
    case FullIntraRequest.count:
      return FullIntraRequest.deSerialize(buf).serialize();
    default:
      return ReceiverEstimatedMaxBitrate.deSerialize(buf).serialize();
  }
}

export function nackLostCount(data: Uint8Array): number {
  const buf = Buffer.from(data);
  return GenericNack.deSerialize(buf.subarray(4), RtcpHeader.deSerialize(buf))
    .lost.length;
}

export function ntpSeconds(seconds: number, fraction: number): number {
  return ntpTime2Sec((BigInt(seconds) << 32n) | BigInt(fraction));
}

/** Frame times (ms, one byte each) through DTX; returns the number of output frames. */
export function dtxOutputFrames(times: Uint8Array, ptime: number): number {
  const dtx = new DtxBase(ptime, Buffer.from([0xf8]));
  let frames = 0;
  for (let i = 0; i < times.length; i++) {
    frames += dtx.processInput({
      frame: { data: Buffer.alloc(1), isKeyframe: true, time: times[i] },
    }).length;
  }
  return frames + dtx.processInput({ eol: true }).length;
}

/** Parse an RTP packet, clone it, and serialize the clone. */
export function rtpRoundTrip(data: Uint8Array): Uint8Array {
  return RtpPacket.deSerialize(Buffer.from(data)).clone().serialize();
}

export function rtxPaddingPacketBytes(paddingSize: number): Uint8Array {
  return createRtxPaddingPacket({
    paddingSize,
    timestamp: 1,
    payloadType: 96,
    ssrc: 1,
  }).serialize();
}

export function paddedPayload(
  payload: Uint8Array,
  paddingSize: number,
): Uint8Array {
  return appendRfc3550Padding(Buffer.from(payload), paddingSize);
}

export function rtxWrapUnwrap(data: Uint8Array, sequenceNumber: number): Uint8Array {
  const packet = RtpPacket.deSerialize(Buffer.from(data));
  const rtx = wrapRtx(packet, 99, sequenceNumber, 1);
  const original = unwrapRtx(rtx, packet.header.payloadType, packet.header.ssrc);
  return original.serialize();
}

/** Depacketize one RTP payload with the selected codec and return its payload length. */
export function codecPayloadLength(codecId: number, data: Uint8Array): number {
  const buf = Buffer.from(data);
  switch (codecId) {
    case 0:
      return PcmuRtpPayload.deSerialize(buf).payload.length;
    case 1:
      return PcmaRtpPayload.deSerialize(buf).payload.length;
    case 2:
      return G722RtpPayload.deSerialize(buf).payload.length;
    case 3:
      return H265RtpPayload.deSerialize(buf).payload?.length ?? -1;
    case 4:
      return AacHbrRtpPayload.deSerialize(buf).payload?.length ?? -1;
    case 5:
      return OpusRtpPayload.deSerialize(buf).payload.length;
    case 6:
      return Vp8RtpPayload.deSerialize(buf).payload?.length ?? -1;
    case 7:
      return H264RtpPayload.deSerialize(buf).payload?.length ?? -1;
    case 8:
      return Vp9RtpPayload.deSerialize(buf).payload.length;
    case 9:
      return TelephoneEventRtpPayload.deSerialize(buf).payload.length;
    default:
      return AV1RtpPayload.deSerialize(buf).obu_or_fragment.length;
  }
}

/** deSerialize -> serialize of a compound RTCP packet. */
export function rtcpCompoundRoundTrip(data: Uint8Array): Uint8Array {
  const packets = RtcpPacketConverter.deSerialize(Buffer.from(data));
  return Buffer.concat(packets.map((packet) => packet.serialize()));
}

/** RED encode -> decode -> serialize. */
export function redRoundTrip(payload: Uint8Array, timestamp: number): Uint8Array {
  const encoder = new RedEncoder(1);
  encoder.push({ block: Buffer.from(payload), timestamp, blockPT: 111 });
  encoder.push({
    block: Buffer.from(payload),
    timestamp: timestamp + 1,
    blockPT: 111,
  });
  const encoded = encoder.build().serialize();
  return Red.deSerialize(encoded).serialize();
}

export function rtpBuilderSequence(initialSequenceNumber: number): number {
  const builder = new RtpBuilder({
    between: 1,
    clockRate: 90000,
    initialSequenceNumber,
    initialTimestamp: 0,
  });
  return builder.create(Buffer.alloc(0)).header.sequenceNumber;
}

export function muteCallbackAvailable(): number {
  const callback = new MuteCallback({
    ptime: 20,
    dummyPacket: Buffer.alloc(0),
    interval: 100,
    bufferLength: 10,
  });
  callback.destroy();
  return 1;
}

/**
 * NOT AES: a keyed XOR stand-in so the facade can drive the SRTP contexts and
 * ciphers through `SrtpAesProvider`. A native host supplies real AES-128
 * (ECB / CTR / GCM) the same way; scriptc 0.6.0 cannot lower
 * `createCipheriv` (SC4005).
 */
class FacadeXorAes implements SrtpAesProvider {
  importKey(key: Buffer): SrtpKeyHandle {
    return key;
  }

  ecbEncryptBlock(key: Buffer, block: Buffer): Buffer {
    const out = Buffer.alloc(block.length);
    for (let i = 0; i < block.length; i++) {
      out[i] = block[i] ^ key[i % key.length];
    }
    return out;
  }

  ctr(key: SrtpKeyHandle, counter: Buffer, data: Buffer): Buffer {
    const stream = this.ecbEncryptBlock(key as Buffer, counter);
    const out = Buffer.alloc(data.length);
    for (let i = 0; i < data.length; i++) {
      out[i] = data[i] ^ stream[i % stream.length];
    }
    return out;
  }

  gcmSeal(
    key: SrtpKeyHandle,
    iv: Buffer,
    aad: Buffer,
    plaintext: Buffer,
  ): SrtpAeadSealed {
    const ciphertext = this.ctr(key, iv, plaintext);
    return { ciphertext, tag: this.tag(key as Buffer, aad, ciphertext) };
  }

  gcmOpen(
    key: SrtpKeyHandle,
    iv: Buffer,
    aad: Buffer,
    ciphertext: Buffer,
    tag: Buffer,
  ): Buffer | undefined {
    if (Buffer.compare(this.tag(key as Buffer, aad, ciphertext), tag) !== 0) {
      return undefined;
    }
    return this.ctr(key, iv, ciphertext);
  }

  hmacSha1(key: SrtpKeyHandle, ...parts: Buffer[]): Buffer {
    const bytes = key as Buffer;
    const mac = Buffer.alloc(20);
    let h = 0x811c9dc5;
    for (const part of parts) {
      for (let i = 0; i < part.length; i++) {
        h = (h ^ part[i]) >>> 0;
        h = Math.imul(h, 0x01000193) >>> 0;
      }
    }
    for (let i = 0; i < bytes.length; i++) {
      h = (h ^ bytes[i]) >>> 0;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    mac.writeUInt32BE(h, 0);
    return mac;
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
