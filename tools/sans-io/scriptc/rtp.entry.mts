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
  ProtectionProfileAes128CmHmacSha1_80,
} from "../../../packages/rtp/src/srtp/const.ts";
import { SrtpReplayError } from "../../../packages/rtp/src/srtp/error.ts";
import { SrtpReplayWindow } from "../../../packages/rtp/src/srtp/replay.ts";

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
