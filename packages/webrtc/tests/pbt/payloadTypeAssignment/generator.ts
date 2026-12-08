import type { SeededRandom } from "../../../../pbt/src";
import { RTCRtpCodecParameters } from "../../../src";

const AUDIO = [
  { mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  { mimeType: "audio/red", clockRate: 48000, channels: 2 },
  { mimeType: "audio/PCMU", clockRate: 8000 },
];
const VIDEO = [
  { mimeType: "video/VP8", clockRate: 90000 },
  { mimeType: "video/VP9", clockRate: 90000 },
  { mimeType: "video/H264", clockRate: 90000 },
  { mimeType: "video/rtx", clockRate: 90000 },
];
const CONFIGURED = [0, 8, 35, 63, 96, 97, 100, 111, 127];
const OUT_OF_RANGE = [128, -1, 96.5, 64, 72, 95];

export type CodecDraw = {
  mimeType: string;
  clockRate: number;
  channels?: number;
  payloadType?: number;
};

function drawCodecs(
  rng: SeededRandom,
  formats: typeof AUDIO,
  count: number,
): CodecDraw[] {
  const codecs: CodecDraw[] = [];
  for (let i = 0; i < count; i++) {
    if (codecs.length > 0 && rng.chance(0.05)) {
      codecs.push({ ...codecs[codecs.length - 1] });
      continue;
    }
    const payloadType = rng.chance(0.15)
      ? rng.chance(0.15)
        ? rng.pick(OUT_OF_RANGE)
        : rng.pick(CONFIGURED)
      : undefined;
    codecs.push({ ...rng.pick(formats), payloadType });
  }
  return codecs;
}

/** Codec configurations from a few codecs up to more than the 61 free payload types. */
export function drawCodecConfiguration(rng: SeededRandom) {
  const many = rng.chance(0.2);
  return {
    audio: drawCodecs(rng, AUDIO, rng.int(0, many ? 20 : 4)),
    video: drawCodecs(rng, VIDEO, rng.int(0, many ? 60 : 12)),
  };
}

export const toCodecParameters = (codecs: CodecDraw[]) =>
  codecs.map((codec) => new RTCRtpCodecParameters(codec));

export type AssignmentOutcome =
  | { error: "RangeError" | "TypeError"; message: RegExp }
  | { payloadTypes: number[]; parameters: (string | undefined)[] };

const ALLOWED = (pt: number) =>
  Number.isInteger(pt) && ((pt >= 0 && pt <= 63) || (pt >= 96 && pt <= 127));
const sameCodec = (a: CodecDraw, b: CodecDraw) =>
  a.mimeType.toLowerCase() === b.mimeType.toLowerCase() &&
  a.clockRate === b.clockRate &&
  (a.channels ?? 1) === (b.channels ?? 1);

/**
 * What configuring `audio` + `video` gives: the validation of configured
 * payload types in order, then for each codec without one the first free of
 * `[96 + i (an audio RED 63), 96..127, 35..63]`, free meaning taken neither by
 * an assigned codec nor by a configured codec of the same kind.
 */
export function assignmentModel(config: {
  audio: CodecDraw[];
  video: CodecDraw[];
}): AssignmentOutcome {
  const all = [
    ...config.audio.map((codec) => ({ codec, kind: "audio" })),
    ...config.video.map((codec) => ({ codec, kind: "video" })),
  ];
  const configured = new Map<string, CodecDraw>();
  for (const { codec, kind } of all) {
    if (codec.payloadType === undefined) continue;
    if (!ALLOWED(codec.payloadType)) {
      return {
        error: "RangeError",
        message: /must be an integer in 0-63 or 96-127/,
      };
    }
    const owner = configured.get(`${kind} ${codec.payloadType}`);
    if (owner && !sameCodec(owner, codec)) {
      return { error: "TypeError", message: /is configured for both/ };
    }
    configured.set(`${kind} ${codec.payloadType}`, codec);
  }
  const assigned: number[] = [];
  const payloadTypes = all.map(({ codec }) => codec.payloadType);
  const dynamic = [
    ...Array.from({ length: 32 }, (_, i) => 96 + i),
    ...Array.from({ length: 29 }, (_, i) => 35 + i),
  ];
  const isAudioRed = (index: number) =>
    all[index].kind === "audio" &&
    all[index].codec.mimeType.toLowerCase() === "audio/red";
  for (let i = 0; i < all.length; i++) {
    if (all[i].codec.payloadType !== undefined) continue;
    const preferred = isAudioRed(i) ? 63 : 96 + i;
    const free = [preferred, ...dynamic].find(
      (pt) =>
        pt <= 127 &&
        !assigned.includes(pt) &&
        !configured.has(`${all[i].kind} ${pt}`),
    );
    if (free === undefined) {
      return { error: "RangeError", message: /No free RTP payload type/ };
    }
    assigned.push(free);
    payloadTypes[i] = free;
  }
  const parameters = all.map(({ codec }, i) => {
    if (codec.payloadType !== undefined) return undefined;
    if (codec.mimeType.toLowerCase().endsWith("/rtx")) {
      return `apt=${payloadTypes[i - 1] ?? 96 + i - 1}`;
    }
    if (isAudioRed(i)) {
      const next = payloadTypes[i + 1] ?? 96 + i + 1;
      return `${next}/${next}`;
    }
    return undefined;
  });
  return { payloadTypes: payloadTypes as number[], parameters };
}
