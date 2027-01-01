// scriptc --lib facade for the Sans-I/O modules of packages/rtp.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import { assertRtpCodecPayloadLength } from "../../../packages/rtp/src/codec/assertPayload.ts";
import {
  Av1Packetizer,
  createAv1AggregationHeader,
  parseAv1FrameHeader,
  splitAv1Obus,
} from "../../../packages/rtp/src/codec/av1.ts";
import {
  dePacketizeRtpPackets,
  depacketizerCodecs,
} from "../../../packages/rtp/src/codec/depacketize.ts";
import {
  G711_CLOCK_RATE,
  PCMA_PAYLOAD_TYPE,
  PCMU_PAYLOAD_TYPE,
  PcmaPacketizer,
  PcmuPacketizer,
} from "../../../packages/rtp/src/codec/g711.ts";
import {
  G722_CLOCK_RATE,
  G722_OCTET_RATE,
  G722_PAYLOAD_TYPE,
  G722Packetizer,
} from "../../../packages/rtp/src/codec/g722.ts";
import {
  buildH264StapA,
  H264_MIN_NAL_LENGTH,
  H264Packetizer,
  parseAvcDecoderConfigurationRecord,
  selectMissingH264ParameterSets,
  splitH264NalUnits,
} from "../../../packages/rtp/src/codec/h264.ts";
import {
  H265_IRAP_NAL_TYPES,
  H265_NAL_TYPE,
  H265AnnexBParser,
  H265Packetizer,
  splitH265NalUnits,
} from "../../../packages/rtp/src/codec/h265.ts";
import { leb128encode } from "../../../packages/rtp/src/codec/leb128.ts";
import {
  AacHbrPacketizer,
  MPEG4_GENERIC_ENCODING_NAME,
} from "../../../packages/rtp/src/codec/mp4a.ts";
import {
  OPUS_CLOCK_RATE,
  OpusPacketizer,
} from "../../../packages/rtp/src/codec/opus.ts";
import {
  TELEPHONE_EVENT_DEFAULT_CLOCK_RATE,
  TELEPHONE_EVENT_DEFAULT_PAYLOAD_TYPE,
  TelephoneEventPacketizer,
} from "../../../packages/rtp/src/codec/telephoneEvent.ts";
import {
  createVp8PayloadDescriptor,
  VP8_PAYLOAD_DESCRIPTOR_LENGTH,
  Vp8Packetizer,
} from "../../../packages/rtp/src/codec/vp8.ts";
import { parseVp9FrameHeader, Vp9Packetizer } from "../../../packages/rtp/src/codec/vp9.ts";
import { MTU } from "../../../packages/rtp/src/const.ts";
import ExpGolomb from "../../../packages/rtp/src/extra/container/mp4/exp-golomb.ts";
import {
  annexb2avcc,
  annexb2avcSample,
  parseAvcDecoderConfig,
} from "../../../packages/rtp/src/extra/container/mp4/h264.ts";
import SPSParser from "../../../packages/rtp/src/extra/container/mp4/sps-parser.ts";
import {
  getOpusPacketSamples,
  OggParser,
  oggCrc32,
} from "../../../packages/rtp/src/extra/container/ogg/index.ts";
import {
  createOggPage,
  createOpusHead,
  createOpusTags,
  OggHeaderTypeBos,
  OggHeaderTypeContinued,
  OggHeaderTypeEos,
  OggMaxSegments,
  OggNoGranulePosition,
  OggPager,
  OpusDefaultPreSkip,
  oggLacingValues,
} from "../../../packages/rtp/src/extra/container/ogg/writer.ts";
import {
  build,
  decodeVintEncodedNumber,
  element,
  float,
  getNumberByteLength,
  ID,
  number,
  string,
  unknownSizeElement,
  vintDecode,
  vintEncodedNumber,
  vintEncodeFixed,
} from "../../../packages/rtp/src/extra/container/webm/ebml/index.ts";
import {
  dumpBytes,
  float32bit,
  int16Bit,
  stringToByteArray,
} from "../../../packages/rtp/src/extra/container/webm/ebml/typedArrayUtils.ts";
import {
  deserializeSimpleBlocks,
  serializeSimpleBlock,
} from "../../../packages/rtp/src/extra/container/webm/util.ts";
import { DtxBase } from "../../../packages/rtp/src/extra/processor/dtx.ts";
import { JitterBufferBase } from "../../../packages/rtp/src/extra/processor/jitterBuffer.ts";
import { MuteHandlerBase } from "../../../packages/rtp/src/extra/processor/mute.ts";
import { MuteCallback } from "../../../packages/rtp/src/extra/processor/muteCallback.ts";
import { NtpTimeBase } from "../../../packages/rtp/src/extra/processor/ntpTime.ts";
import { uint16Add } from "../../../packages/rtp/src/imports/commonSansIo.ts";
import { RtcpHeader } from "../../../packages/rtp/src/rtcp/header.ts";
import { FullIntraRequest } from "../../../packages/rtp/src/rtcp/psfb/fullIntraRequest.ts";
import { PictureLossIndication } from "../../../packages/rtp/src/rtcp/psfb/pictureLossIndication.ts";
import { ReceiverEstimatedMaxBitrate } from "../../../packages/rtp/src/rtcp/psfb/remb.ts";
import { RtcpRrPacket } from "../../../packages/rtp/src/rtcp/rr.ts";
import { isRtcp } from "../../../packages/rtp/src/rtcp/rtcp.ts";
import { RtcpTransportLayerFeedbackType } from "../../../packages/rtp/src/rtcp/rtpfb/const.ts";
import { GenericNack } from "../../../packages/rtp/src/rtcp/rtpfb/nack.ts";
import {
  compareTransportWideSeq,
  isOlderTransportWideSeq,
  sortPacketResultsByWideSeq,
  TransportWideSeqUnwrapper,
} from "../../../packages/rtp/src/rtcp/rtpfb/transportWideSequence.ts";
import {
  PacketResult,
  PacketStatus,
} from "../../../packages/rtp/src/rtcp/rtpfb/twcc.ts";
import { hasTwccReceiveTiming } from "../../../packages/rtp/src/rtcp/rtpfb/twccReceiveTiming.ts";
import { TwccReferenceTimeUnwrapper } from "../../../packages/rtp/src/rtcp/rtpfb/twccReferenceTime.ts";
import { RtcpSourceDescriptionPacket } from "../../../packages/rtp/src/rtcp/sdes.ts";
import {
  ntpTime2Sec,
  RtcpSrPacket,
} from "../../../packages/rtp/src/rtcp/sr.ts";
import { RtpContinuity } from "../../../packages/rtp/src/rtp/continuity.ts";
import {
  deserializeAbsSendTime,
  deserializeAudioLevelIndication,
  deserializeString,
  deserializeUint16BE,
  deserializeVideoOrientation,
  RTP_EXTENSION_URI,
  rtpHeaderExtensionsParser,
  serializeAbsSendTime,
  serializeAudioLevelIndication,
  serializeRepairedRtpStreamId,
  serializeSdesMid,
  serializeSdesRTPStreamID,
  serializeTransportWideCC,
} from "../../../packages/rtp/src/rtp/headerExtension.ts";
import { RedHandler } from "../../../packages/rtp/src/rtp/red/handler.ts";
// The SRTP code takes `RtpHeader` through `import type`; passing an instance
// built from the `sansio.ts` barrel's re-export makes `--lib` fail with SC4005,
// one built from `rtp/rtp.ts` directly builds (scriptc 0.6.0, wave 4b).
import {
  isPaddingOnlyRtpPacket,
  RtpHeader as SrtpRtpHeader,
} from "../../../packages/rtp/src/rtp/rtp.ts";
import {
  buildSendHeaderExtensions,
  fitsOneByteExtensionForm,
  fitsTwoByteExtensionForm,
  mapForwardedHeaderExtensions,
  selectSendExtensionProfile,
  sendStreamNeedsTwoByteForm,
  stampHopByHopExtensions,
} from "../../../packages/rtp/src/rtp/sendHeaderExtensions.ts";
import {
  AacHbrRtpPayload,
  AV1RtpPayload,
  appendRfc3550Padding,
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
import type { CipherAesBase } from "../../../packages/rtp/src/srtp/cipher/index.ts";
import type {
  SrtpAeadSealed,
  SrtpAesProvider,
  SrtpKeyHandle,
} from "../../../packages/rtp/src/srtp/cipher/provider.ts";
import {
  keyLength,
  Profiles,
  ProtectionProfileAeadAes128Gcm,
  ProtectionProfileAes128CmHmacSha1_80,
  saltLength,
} from "../../../packages/rtp/src/srtp/const.ts";
import { Context } from "../../../packages/rtp/src/srtp/context/context.ts";
import { SrtcpContext } from "../../../packages/rtp/src/srtp/context/srtcp.ts";
import { SrtpContext } from "../../../packages/rtp/src/srtp/context/srtp.ts";
import { SrtpReplayError } from "../../../packages/rtp/src/srtp/error.ts";
import { SrtpReplayWindow } from "../../../packages/rtp/src/srtp/replay.ts";
import { Session } from "../../../packages/rtp/src/srtp/session.ts";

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
export function absSendTimeRoundTrip(
  seconds: number,
  fraction: number,
): number {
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

export function rtxWrapUnwrap(
  data: Uint8Array,
  sequenceNumber: number,
): Uint8Array {
  const packet = RtpPacket.deSerialize(Buffer.from(data));
  const rtx = wrapRtx(packet, 99, sequenceNumber, 1);
  const original = unwrapRtx(
    rtx,
    packet.header.payloadType,
    packet.header.ssrc,
  );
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
export function redRoundTrip(
  payload: Uint8Array,
  timestamp: number,
): Uint8Array {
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
    for (let i = 0; i < ciphertext.length; i++)
      tag[(i + 7) % 16] ^= ciphertext[i];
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
  const sender = new SrtpContext(
    Buffer.from(masterKey),
    Buffer.from(masterSalt),
    profile,
    aes,
  );
  const receiver = new SrtpContext(
    Buffer.from(masterKey),
    Buffer.from(masterSalt),
    profile,
    aes,
  );
  const header = new SrtpRtpHeader({ ssrc, sequenceNumber, payloadType: 96 });
  const [packet] = receiver.decryptRtp(
    sender.encryptRtp(Buffer.from(payload), header),
  );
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
  const sender = new SrtcpContext(
    Buffer.from(masterKey),
    Buffer.from(masterSalt),
    profile,
    aes,
  );
  const receiver = new SrtcpContext(
    Buffer.from(masterKey),
    Buffer.from(masterSalt),
    profile,
    aes,
  );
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
  return Buffer.concat([
    cipher.srtpSessionKey,
    context.generateSrtpAuthTag(Buffer.from(masterSalt), 1),
  ]);
}

class FacadeSrtpSession extends Session<SrtpContext> {
  start(masterKey: Buffer, masterSalt: Buffer, gcm: boolean) {
    const aes = new FacadeXorAes();
    this.localContext = new SrtpContext(
      masterKey,
      masterSalt,
      srtpProfileOf(gcm),
      aes,
    );
    this.remoteContext = new SrtpContext(
      masterKey,
      masterSalt,
      srtpProfileOf(gcm),
      aes,
    );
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
  const header = new SrtpRtpHeader({
    ssrc: 1,
    sequenceNumber: 1,
    payloadType: 96,
  });
  const [packet] = session.remoteContext.decryptRtp(
    session.localContext.encryptRtp(Buffer.from(payload), header),
  );
  return packet;
}

/** AV1 aggregation/header split and packetizer smoke. */
export function av1Summary(data: Uint8Array): number {
  const buf = Buffer.from(data);
  const header = createAv1AggregationHeader({
    startsWithFragment: false,
    endsWithFragment: false,
    startsNewCodedVideoSequence: true,
    obuCount: 1,
  });
  const obus = splitAv1Obus(buf);
  const packets = new Av1Packetizer().packetize(buf, 0, { isKeyframe: true });
  // No keyframe option: the N bit is decided from the frame header
  const detected = new Av1Packetizer().packetize(buf, 0);
  const isKey = parseAv1FrameHeader(data)?.frameType === "key" ? 1 : 0;
  return (
    header.length + obus.length + packets.length + detected.length + isKey
  );
}

/** Depacketization codec list and OPUS depacketization smoke. */
export function depacketizerSummary(data: Uint8Array): number {
  const packet = new RtpPacket(
    new RtpHeader({ sequenceNumber: 1, timestamp: 0, payloadType: 96 }),
    Buffer.from(data),
  );
  return (
    depacketizerCodecs.length +
    dePacketizeRtpPackets("OPUS", [packet]).data.length
  );
}

/** G.711 constants and codec packetizers. */
export function g711Summary(data: Uint8Array): number {
  const buf = Buffer.from(data);
  return (
    PCMU_PAYLOAD_TYPE +
    PCMA_PAYLOAD_TYPE +
    G711_CLOCK_RATE +
    new PcmuPacketizer().packetize(buf, 0).length +
    new PcmaPacketizer().packetize(buf, 0).length
  );
}

/** G.722 constants and codec packetizer. */
export function g722Summary(data: Uint8Array): number {
  const buf = Buffer.from(data);
  return (
    G722_PAYLOAD_TYPE +
    G722_CLOCK_RATE +
    G722_OCTET_RATE +
    new G722Packetizer().packetize(buf, 0).length
  );
}

/** H.264 NAL splitting, SPS/PPS selection, STAP-A, decoder config and packetizer. */
export function h264Summary(data: Uint8Array): number {
  const buf = Buffer.from(data);
  const nalus = splitH264NalUnits(buf);
  const selected = selectMissingH264ParameterSets([], []);
  const stap = nalus.length >= 2 ? nalus : [Buffer.from([0]), Buffer.from([0])];
  const record = parseAvcDecoderConfigurationRecord(buf);
  return (
    H264_MIN_NAL_LENGTH +
    nalus.length +
    selected.length +
    buildH264StapA(stap).length +
    (record ? 1 : 0) +
    new H264Packetizer().packetize(buf, 0).length
  );
}

/** H.265 NAL splitting, constants, Annex-B parser and packetizer. */
export function h265Summary(data: Uint8Array): number {
  const buf = Buffer.from(data);
  const nalus = splitH265NalUnits(buf);
  const parser = new H265AnnexBParser(buf);
  return (
    H265_IRAP_NAL_TYPES.BLA_W_LP +
    H265_NAL_TYPE.VPS +
    nalus.length +
    parser.readAll().length +
    new H265Packetizer().packetize(buf, 0).length
  );
}

/** MPEG-4 Audio (AAC-hbr) encoding name and packetizer. */
export function mp4aSummary(data: Uint8Array): string {
  return `${MPEG4_GENERIC_ENCODING_NAME}:${new AacHbrPacketizer().packetize(Buffer.from(data), 0).length}`;
}

/** Opus clock rate and packetizer. */
export function opusCodecSummary(data: Uint8Array): number {
  return (
    OPUS_CLOCK_RATE +
    new OpusPacketizer().packetize(Buffer.from(data), 0).length
  );
}

/** Telephone-event defaults and packetizer. */
export function telephoneEventSummary(data: Uint8Array): number {
  return (
    TELEPHONE_EVENT_DEFAULT_PAYLOAD_TYPE +
    TELEPHONE_EVENT_DEFAULT_CLOCK_RATE +
    new TelephoneEventPacketizer().packetize(Buffer.from(data), 0).length
  );
}

/** VP8 descriptor, constants and packetizer. */
export function vp8CodecSummary(data: Uint8Array): number {
  const descriptor = createVp8PayloadDescriptor({ start: true, pictureId: 1 });
  return (
    descriptor.length +
    VP8_PAYLOAD_DESCRIPTOR_LENGTH +
    new Vp8Packetizer().packetize(Buffer.from(data), 0).length
  );
}

/** VP9 packetizer. */
export function vp9CodecSummary(data: Uint8Array): number {
  const buf = Buffer.from(data);
  const packets = new Vp9Packetizer().packetize(buf, 0, { isKeyframe: true });
  // No keyframe option: the P bit is decided from the frame header
  const detected = new Vp9Packetizer().packetize(buf, 0);
  const isKey = parseVp9FrameHeader(data)?.frameType === "key" ? 1 : 0;
  return packets.length + detected.length + isKey;
}

/** MP4 H.264 configuration and Annex-B sample helpers. */
export function mp4H264Summary(data: Uint8Array): number {
  const buf = Buffer.from(data);
  const config = parseAvcDecoderConfig(buf);
  const sample = annexb2avcSample(buf);
  return (config ? 1 : 0) + sample.length;
}

/** Ogg writer constants, lacing, page/header creation and pager. */
export function oggWriterSummary(size: number): number {
  const lacing = oggLacingValues(size);
  const page = createOggPage({
    headerType: OggHeaderTypeBos | OggHeaderTypeContinued | OggHeaderTypeEos,
    granulePosition: OggNoGranulePosition,
    serialNumber: 1,
    pageSequence: 0,
    segmentTable: lacing,
    data: Buffer.alloc(size),
  });
  const head = createOpusHead();
  const tags = createOpusTags("werift", []);
  const pager = new OggPager(1);
  pager.addPacket(Buffer.alloc(3), 3n);
  const flushed = pager.flush({ eos: true });
  return (
    OggMaxSegments +
    OpusDefaultPreSkip +
    lacing.length +
    page.length +
    head.length +
    tags.length +
    flushed.length
  );
}

/** EBML writers/decoders and unknown-size element helper. */
export function ebmlSummary(value: number, text: string): number {
  const f = float(value);
  const vint = vintEncodedNumber(value);
  const decoded = decodeVintEncodedNumber(build(vint));
  const s = string(text);
  const unknown = unknownSizeElement(ID.EBMLVersion, f);
  const fixed = vintEncodeFixed(value, 2);
  const vdec = vintDecode(fixed);
  return (
    f.countSize() +
    vint.countSize() +
    decoded.length +
    s.countSize() +
    unknown.countSize() +
    fixed.length +
    vdec.length
  );
}

/** EBML typed-array helpers. */
export function typedArraySummary(value: number, text: string): number {
  const str = stringToByteArray(text);
  const i16 = int16Bit(value);
  const f32 = float32bit(value);
  return (
    str.length + i16.length + f32.length + dumpBytes(new ArrayBuffer(4)).length
  );
}

/** WebM SimpleBlock serialization and deserialization. */
export function simpleBlockSummary(data: Uint8Array): number {
  const serialized = serializeSimpleBlock(Buffer.from(data), true, 1, 0);
  return serialized.length + deserializeSimpleBlocks(serialized).length;
}

/** Processor base classes: jitter buffer, mute handler and NTP time. */
export function processorBasesSummary(clockRate: number): number {
  const jitter = new JitterBufferBase(clockRate);
  const mute = new MuteHandlerBase(() => {}, {
    ptime: 20,
    dummyPacket: Buffer.alloc(0),
    interval: 100,
    bufferLength: 10,
  });
  const ntp = new NtpTimeBase(clockRate);
  return (
    jitter.processInput({ eol: true }).length +
    mute.toJSON().id.length +
    ntp.processInput({ eol: true }).length
  );
}

/** RTCP detector and transport-wide sequence helpers. */
export function rtcpHelpersSummary(
  data: Uint8Array,
  a: number,
  b: number,
): number {
  return (
    (isRtcp(Buffer.from(data)) ? 1 : 0) +
    sortPacketResultsByWideSeq([{ sequenceNumber: a }, { sequenceNumber: b }])
      .length +
    (isOlderTransportWideSeq(a, b) ? 1 : 0) +
    (hasTwccReceiveTiming(
      new PacketResult({
        received: true,
        receivedAtMs: 0,
        status: PacketStatus.TypeTCCPacketReceivedSmallDelta,
      }),
    )
      ? 1
      : 0)
  );
}

/** RTP continuity rewrite smoke. */
export function rtpContinuitySummary(): number {
  const continuity = new RtpContinuity();
  const header = { timestamp: 0, sequenceNumber: 0 };
  continuity.assign(header, 1, 2);
  continuity.schedule(2);
  continuity.assign(header, 3, 4);
  continuity.cancel();
  return continuity.mapTimestamp(5) + header.sequenceNumber;
}

/** RTP header extension helpers and URI constants. */
export function headerExtensionSummary(data: Uint8Array): number {
  const buf = Buffer.from(data);
  const mid = serializeSdesMid("m");
  const rid = serializeSdesRTPStreamID("r");
  const repaired = serializeRepairedRtpStreamId("q");
  const parsed = rtpHeaderExtensionsParser([{ id: 1, payload: mid }], {
    1: RTP_EXTENSION_URI.sdesMid,
  });
  return (
    mid.length +
    rid.length +
    repaired.length +
    parsed.length +
    deserializeString(buf).length +
    Object.keys(deserializeVideoOrientation(Buffer.from([0]))).length +
    Object.keys(RTP_EXTENSION_URI).length
  );
}

/** RED handler smoke. */
export function redHandlerSummary(data: Uint8Array): number {
  const base = new RtpPacket(
    new RtpHeader({ sequenceNumber: 1, timestamp: 0, payloadType: 96 }),
    Buffer.from(data),
  );
  return new RedHandler().push(Red.deSerialize(Buffer.from(data)), base).length;
}

/** Padding-only RTP packet helper. */
export function paddingOnlySummary(padding: boolean, data: Uint8Array): number {
  return isPaddingOnlyRtpPacket(
    new RtpPacket(new RtpHeader({ padding }), Buffer.from(data)),
  )
    ? 1
    : 0;
}

/** Send and hop-by-hop header extension helpers. */
export function sendHeaderExtensionsSummary(): number {
  const negotiated = [
    { id: 1, uri: RTP_EXTENSION_URI.sdesMid },
    { id: 2, uri: RTP_EXTENSION_URI.transportWideCC },
  ];
  const mapped = mapForwardedHeaderExtensions(
    [{ id: 5, payload: Buffer.from([1]) }],
    negotiated,
    [{ id: 5, uri: RTP_EXTENSION_URI.audioLevelIndication }],
    false,
  );
  const built = buildSendHeaderExtensions(mapped.extensions, negotiated, {
    mid: "m",
  });
  const header = { extensions: built };
  const seq = stampHopByHopExtensions(header, negotiated, {
    twccOn: true,
    allocateTransportWideSequence: () => ({ wire: 1, extended: 2 }),
    ntpTimestamp: 0n,
  });
  const fits =
    (built.every(fitsOneByteExtensionForm) ? 1 : 0) +
    (built.every(fitsTwoByteExtensionForm) ? 1 : 0);
  const twoByteStream = sendStreamNeedsTwoByteForm(negotiated, { mid: "m" });
  const profile = selectSendExtensionProfile(0xbede, built, twoByteStream);
  return (
    built.length +
    (seq ?? -1) +
    fits +
    profile +
    mapped.notNegotiated +
    mapped.idCollision
  );
}

/** SRTP profiles and salt length constants. */
export function srtpProfileSummary(): number {
  return Profiles.length + saltLength(ProtectionProfileAeadAes128Gcm);
}
