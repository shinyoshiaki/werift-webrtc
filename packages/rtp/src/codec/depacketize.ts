// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { RtpPacket } from "../rtp/rtp";
import { AV1RtpPayload } from "./av1";
import type { DePacketizerBase } from "./base";
import { PcmaRtpPayload, PcmuRtpPayload } from "./g711";
import { G722RtpPayload } from "./g722";
import { H264RtpPayload } from "./h264";
import { H265RtpPayload } from "./h265";
import { AacHbrRtpPayload } from "./mp4a";
import { OpusRtpPayload } from "./opus";
import { Vp8RtpPayload } from "./vp8";
import { Vp9RtpPayload } from "./vp9";

type Log = (message: string, detail?: unknown) => void;

export function dePacketizeRtpPackets(
  codec: DepacketizerCodec,
  packets: RtpPacket[],
  frameFragmentBuffer?: Buffer,
  log?: Log,
): {
  isKeyframe: boolean;
  data: Buffer;
  sequence: number;
  timestamp: number;
  frameFragmentBuffer?: Buffer;
} {
  const basicCodecParser = (
    deSerialize: (buf: Buffer, fragment?: Buffer) => DePacketizerBase,
  ) => {
    const partitions: DePacketizerBase[] = [];
    for (const p of packets) {
      const codec = deSerialize(p.payload, frameFragmentBuffer);
      if (codec.fragment) {
        frameFragmentBuffer ??= Buffer.alloc(0);
        frameFragmentBuffer = codec.fragment;
      } else if (codec.payload) {
        frameFragmentBuffer = undefined;
      }
      partitions.push(codec);
    }
    const isKeyframe = !!partitions.find((f) => f.isKeyframe);
    const data = Buffer.concat(
      partitions.map((f) => f.payload).filter((p) => p),
    );

    return {
      isKeyframe,
      data,
      sequence: packets.at(-1)?.header.sequenceNumber ?? 0,
      timestamp: packets.at(-1)?.header.timestamp ?? 0,
      frameFragmentBuffer,
    };
  };

  switch (codec.toUpperCase()) {
    case "AV1": {
      const chunks = packets.map((p) => AV1RtpPayload.deSerialize(p.payload));
      const isKeyframe = !!chunks.find((f) => f.isKeyframe);
      const data = AV1RtpPayload.getFrame(chunks, log);
      return {
        isKeyframe,
        data,
        sequence: packets.at(-1)?.header.sequenceNumber ?? 0,
        timestamp: packets.at(-1)?.header.timestamp ?? 0,
      };
    }
    case "MPEG4/ISO/AVC":
      return basicCodecParser((buf, fragment) =>
        H264RtpPayload.deSerialize(buf, fragment),
      );
    case "H265":
    case "HEVC":
      return basicCodecParser((buf, fragment) =>
        H265RtpPayload.deSerialize(buf, fragment),
      );
    case "VP8":
      return basicCodecParser((buf, _fragment) =>
        Vp8RtpPayload.deSerialize(buf),
      );
    case "VP9":
      return basicCodecParser((buf, _fragment) =>
        Vp9RtpPayload.deSerialize(buf),
      );
    case "OPUS":
      return basicCodecParser((buf, _fragment) =>
        OpusRtpPayload.deSerialize(buf),
      );
    case "PCMU":
      return basicCodecParser((buf, _fragment) =>
        PcmuRtpPayload.deSerialize(buf),
      );
    case "PCMA":
      return basicCodecParser((buf, _fragment) =>
        PcmaRtpPayload.deSerialize(buf),
      );
    case "G722":
      return basicCodecParser((buf, _fragment) =>
        G722RtpPayload.deSerialize(buf),
      );
    case "MPEG4-GENERIC":
      return basicCodecParser((buf, fragment) =>
        AacHbrRtpPayload.deSerialize(buf, fragment),
      );
    default:
      throw new Error();
  }
}

export const depacketizerCodecs = [
  "MPEG4/ISO/AVC",
  "H265",
  "VP8",
  "VP9",
  "OPUS",
  "AV1",
  "PCMU",
  "PCMA",
  "G722",
  "MPEG4-GENERIC",
] as const;
export type DepacketizerCodec =
  | (typeof depacketizerCodecs)[number]
  | Lowercase<(typeof depacketizerCodecs)[number]>;
