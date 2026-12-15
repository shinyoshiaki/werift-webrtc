// scriptc --lib facade for the Sans-I/O modules of packages/rtp.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import { assertRtpCodecPayloadLength } from "../../../packages/rtp/src/codec/assertPayload.ts";
import { leb128encode } from "../../../packages/rtp/src/codec/leb128.ts";
import { MTU } from "../../../packages/rtp/src/const.ts";
import ExpGolomb from "../../../packages/rtp/src/extra/container/mp4/exp-golomb.ts";
import { annexb2avcc } from "../../../packages/rtp/src/extra/container/mp4/h264.ts";
import SPSParser from "../../../packages/rtp/src/extra/container/mp4/sps-parser.ts";
import { OggParser } from "../../../packages/rtp/src/extra/container/ogg/parser.ts";
import {
  getOpusPacketSamples,
  oggCrc32,
} from "../../../packages/rtp/src/extra/container/ogg/writer.ts";
import {
  build,
  element,
  number,
} from "../../../packages/rtp/src/extra/container/webm/ebml/ebml.ts";
import { ID } from "../../../packages/rtp/src/extra/container/webm/ebml/id.ts";
import { getNumberByteLength } from "../../../packages/rtp/src/extra/container/webm/ebml/typedArrayUtils.ts";
import { RtcpTransportLayerFeedbackType } from "../../../packages/rtp/src/rtcp/rtpfb/const.ts";
import { TwccReferenceTimeUnwrapper } from "../../../packages/rtp/src/rtcp/rtpfb/twccReferenceTime.ts";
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
