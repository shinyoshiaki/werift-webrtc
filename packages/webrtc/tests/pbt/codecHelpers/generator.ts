import type { SeededRandom } from "../../../../pbt/src";
import type { MediaDirection } from "../../../src/media/rtpTransceiver";

/** The `use*` codec helper names and their required SDP defaults. */
export const CODEC_HELPERS = [
  { name: "useH264", mimeType: "video/H264", clockRate: 90000 },
  { name: "useVP8", mimeType: "video/VP8", clockRate: 90000 },
  { name: "useVP9", mimeType: "video/VP9", clockRate: 90000 },
  { name: "useAV1", mimeType: "video/AV1", clockRate: 90000 },
  { name: "useAV1X", mimeType: "video/AV1X", clockRate: 90000 },
  { name: "useOPUS", mimeType: "audio/OPUS", clockRate: 48000 },
  { name: "usePCMU", mimeType: "audio/PCMU", clockRate: 8000 },
  { name: "usePCMA", mimeType: "audio/PCMA", clockRate: 8000 },
  { name: "useG722", mimeType: "audio/G722", clockRate: 8000 },
] as const;

export type CodecHelperName = (typeof CODEC_HELPERS)[number]["name"];

export type CodecHelperInput = {
  helper: (typeof CODEC_HELPERS)[number];
  withProps: boolean;
  props: {
    payloadType: number;
    parameters: string;
    channels: number;
    direction: MediaDirection | "all";
    rtcpFeedback: { type: string; parameter?: string }[];
  };
};

const DIRECTIONS: readonly (MediaDirection | "all")[] = [
  "all",
  "sendrecv",
  "sendonly",
  "recvonly",
];

/** Draws one helper, default or option override, and the expected direction. */
export function drawCodecHelperInput(rng: SeededRandom): CodecHelperInput {
  const helper = rng.pick(CODEC_HELPERS);
  const direction = rng.pick(DIRECTIONS);
  const feedback = rng.chance(0.5)
    ? []
    : [{ type: "nack", ...(rng.chance(0.5) ? { parameter: "pli" } : {}) }];
  return {
    helper,
    withProps: rng.chance(0.75),
    props: {
      payloadType: rng.int(0, 128),
      parameters: `x=${rng.int(0, 99)}`,
      channels: rng.pick([1, 2]),
      direction,
      rtcpFeedback: feedback,
    },
  };
}
