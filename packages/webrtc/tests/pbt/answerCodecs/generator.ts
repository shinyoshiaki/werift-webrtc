import type { SeededRandom } from "../../../../pbt/src";
import { RTCRtpCodecParameters } from "../../../src/media/parameters";
import type { MediaDirection } from "../../../src/media/rtpTransceiver";
import type { Kind } from "../../../src/types/domain";

/**
 * Inputs of `resolveAnswerCodecs()` for one seed: a configuration, an offer
 * (a subset of it), a fixed track source (undefined or a subset), the answer
 * direction, and a remote answer whose codecs mix offered, configured but not
 * offered, and unconfigured formats under reassigned payload types.
 */
export type AnswerCodecsInput = {
  kind: Kind;
  configured: RTCRtpCodecParameters[];
  offered: RTCRtpCodecParameters[];
  source: RTCRtpCodecParameters[] | undefined;
  remoteCodecs: RTCRtpCodecParameters[];
  direction: MediaDirection;
};

type CodecSpec = {
  id: string;
  kind: Kind;
  mimeType: string;
  clockRate: number;
  channels?: number;
  parameters?: string;
  /** Logical ids of the primary codecs an RTX or RED references. */
  references?: readonly string[];
  configuredPt: number;
};

const H264_BASE = "profile-level-id=42e01f;packetization-mode=1";
const H264_EXTENDED = `${H264_BASE};level-asymmetry-allowed=1`;
const H264_HIGH = "profile-level-id=640c1f;packetization-mode=1";
const H264_MODE0 = "profile-level-id=42e01f;packetization-mode=0";
const H264_MODE2 = "profile-level-id=42e01f;packetization-mode=2";

/** The video formats a configuration can select, with their RTX and FEC. */
const VIDEO_MENU: readonly CodecSpec[] = [
  {
    id: "vp8",
    kind: "video",
    mimeType: "video/VP8",
    clockRate: 90000,
    configuredPt: 96,
  },
  {
    id: "rtx-vp8",
    kind: "video",
    mimeType: "video/rtx",
    clockRate: 90000,
    references: ["vp8"],
    configuredPt: 97,
  },
  {
    id: "h264-base",
    kind: "video",
    mimeType: "video/H264",
    clockRate: 90000,
    parameters: H264_BASE,
    configuredPt: 98,
  },
  {
    id: "rtx-base",
    kind: "video",
    mimeType: "video/rtx",
    clockRate: 90000,
    references: ["h264-base"],
    configuredPt: 99,
  },
  {
    id: "h264-ext",
    kind: "video",
    mimeType: "video/H264",
    clockRate: 90000,
    parameters: H264_EXTENDED,
    configuredPt: 100,
  },
  {
    id: "rtx-ext",
    kind: "video",
    mimeType: "video/rtx",
    clockRate: 90000,
    references: ["h264-ext"],
    configuredPt: 101,
  },
  {
    id: "h264-high",
    kind: "video",
    mimeType: "video/H264",
    clockRate: 90000,
    parameters: H264_HIGH,
    configuredPt: 102,
  },
  {
    id: "rtx-high",
    kind: "video",
    mimeType: "video/rtx",
    clockRate: 90000,
    references: ["h264-high"],
    configuredPt: 103,
  },
  {
    id: "h264-mode0",
    kind: "video",
    mimeType: "video/H264",
    clockRate: 90000,
    parameters: H264_MODE0,
    configuredPt: 104,
  },
  {
    id: "rtx-mode0",
    kind: "video",
    mimeType: "video/rtx",
    clockRate: 90000,
    references: ["h264-mode0"],
    configuredPt: 105,
  },
  {
    id: "ulpfec",
    kind: "video",
    mimeType: "video/ulpfec",
    clockRate: 90000,
    configuredPt: 110,
  },
];

/** Video formats that are never part of the configuration menu. */
const VIDEO_OUTSIDE: readonly CodecSpec[] = [
  {
    id: "vp9",
    kind: "video",
    mimeType: "video/VP9",
    clockRate: 90000,
    parameters: "profile-id=0",
    configuredPt: 106,
  },
  {
    id: "h264-mode2",
    kind: "video",
    mimeType: "video/H264",
    clockRate: 90000,
    parameters: H264_MODE2,
    configuredPt: 107,
  },
  {
    id: "flexfec",
    kind: "video",
    mimeType: "video/flexfec-03",
    clockRate: 90000,
    configuredPt: 108,
  },
];

/** The audio formats a configuration can select, with their RED. */
const AUDIO_MENU: readonly CodecSpec[] = [
  {
    id: "pcmu",
    kind: "audio",
    mimeType: "audio/PCMU",
    clockRate: 8000,
    configuredPt: 0,
  },
  {
    id: "pcma",
    kind: "audio",
    mimeType: "audio/PCMA",
    clockRate: 8000,
    configuredPt: 8,
  },
  {
    id: "red-pcmu",
    kind: "audio",
    mimeType: "audio/red",
    clockRate: 8000,
    references: ["pcmu"],
    configuredPt: 63,
  },
  {
    id: "red-pcma",
    kind: "audio",
    mimeType: "audio/red",
    clockRate: 8000,
    references: ["pcma"],
    configuredPt: 62,
  },
];

/** Audio formats that are never part of the configuration menu. */
const AUDIO_OUTSIDE: readonly CodecSpec[] = [
  {
    id: "opus",
    kind: "audio",
    mimeType: "audio/opus",
    clockRate: 48000,
    channels: 2,
    configuredPt: 111,
  },
  {
    id: "telephone-event",
    kind: "audio",
    mimeType: "audio/telephone-event",
    clockRate: 8000,
    configuredPt: 101,
  },
];

const DIRECTIONS: readonly MediaDirection[] = [
  "sendrecv",
  "sendonly",
  "recvonly",
  "inactive",
];

const CODEC_DIRECTIONS: readonly RTCRtpCodecParameters["direction"][] = [
  "all",
  "sendrecv",
  "sendonly",
  "recvonly",
];

const AUXILIARY = new Set(["rtx", "red"]);
const FEC = new Set(["ulpfec", "flexfec", "flexfec-03"]);

const codecNameOf = (spec: CodecSpec) =>
  spec.mimeType.split("/")[1].toLowerCase();

const isFec = (spec: CodecSpec) => FEC.has(codecNameOf(spec));

const isAuxiliary = (spec: CodecSpec) => AUXILIARY.has(codecNameOf(spec));

const shuffle = <T>(rng: SeededRandom, items: readonly T[]): T[] => {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(0, i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

const parametersOf = (
  spec: CodecSpec,
  payloadTypeOf: ReadonlyMap<string, number>,
  fallback: number,
): string | undefined => {
  if (spec.parameters != undefined) return spec.parameters;
  if (!spec.references) return undefined;
  const payloadTypes = spec.references.map(
    (reference) => payloadTypeOf.get(reference) ?? fallback,
  );
  return codecNameOf(spec) === "rtx"
    ? `apt=${payloadTypes[0]}`
    : payloadTypes.join("/");
};

const toCodec = (
  spec: CodecSpec,
  payloadTypeOf: ReadonlyMap<string, number>,
  options: {
    payloadType?: number;
    direction?: RTCRtpCodecParameters["direction"];
    fallback?: number;
  } = {},
) => {
  const parameters = parametersOf(
    spec,
    payloadTypeOf,
    options.fallback ?? spec.configuredPt,
  );
  return new RTCRtpCodecParameters({
    mimeType: spec.mimeType,
    clockRate: spec.clockRate,
    ...(spec.channels != undefined ? { channels: spec.channels } : {}),
    payloadType: options.payloadType ?? spec.configuredPt,
    ...(parameters != undefined ? { parameters } : {}),
    ...(options.direction != undefined ? { direction: options.direction } : {}),
  });
};

/** Draws one answer-codec scenario for a seed. */
export function drawAnswerCodecsInput(rng: SeededRandom): AnswerCodecsInput {
  const kind: Kind = rng.chance(0.65) ? "video" : "audio";
  const configuredMenu = kind === "video" ? VIDEO_MENU : AUDIO_MENU;
  const outside = kind === "video" ? VIDEO_OUTSIDE : AUDIO_OUTSIDE;
  const allSpecs = [...configuredMenu, ...outside];
  const configuredPtOf = new Map(
    allSpecs.map((spec) => [spec.id, spec.configuredPt]),
  );

  // Configured codecs: every format may be selected; at least one is present.
  const configured: CodecSpec[] = [];
  for (const spec of configuredMenu) {
    let chance: number;
    if (isAuxiliary(spec)) {
      const referenced = spec.references ?? [];
      chance = referenced.every((id) =>
        configured.some((chosen) => chosen.id === id),
      )
        ? 0.65
        : 0.15;
    } else if (isFec(spec)) {
      chance = 0.4;
    } else {
      chance = kind === "video" ? 0.75 : 0.8;
    }
    if (rng.chance(chance)) configured.push(spec);
  }
  if (configured.length === 0) {
    const primaries = configuredMenu.filter(
      (spec) => !isAuxiliary(spec) && !isFec(spec),
    );
    configured.push(rng.pick(primaries));
  }
  const codecDirectionOf = new Map(
    configured.map((spec) => [spec.id, rng.pick(CODEC_DIRECTIONS)]),
  );
  const configuredCodecs = configured.map((spec) =>
    toCodec(spec, configuredPtOf, {
      direction: codecDirectionOf.get(spec.id),
    }),
  );

  // Offer: a shuffled subset of the configured codecs.
  const offeredSpecs = configured.filter(() => rng.chance(0.65));
  if (offeredSpecs.length === 0 && rng.chance(0.7)) {
    offeredSpecs.push(rng.pick(configured));
  }
  const offeredIds = new Set(offeredSpecs.map((spec) => spec.id));
  const offered = shuffle(
    rng,
    configuredCodecs.filter((_, index) => offeredIds.has(configured[index].id)),
  );

  // Track source: undefined or a subset of the configured codecs.
  const sourceIds = rng.chance(0.45)
    ? undefined
    : new Set(configured.filter(() => rng.chance(0.5)).map((spec) => spec.id));
  const source =
    sourceIds == undefined
      ? undefined
      : configuredCodecs.filter((_, index) =>
          sourceIds.has(configured[index].id),
        );

  // Answer: mix offered, configured-not-offered, menu-not-configured and
  // outside formats, then shuffle and reassign payload types.
  const configuredIds = new Set(configured.map((spec) => spec.id));
  const menuIds = new Set(configuredMenu.map((spec) => spec.id));
  const answerSpecs: CodecSpec[] = [];
  for (const spec of allSpecs) {
    let chance: number;
    if (offeredIds.has(spec.id)) chance = 0.75;
    else if (configuredIds.has(spec.id)) chance = 0.4;
    else if (menuIds.has(spec.id)) chance = 0.3;
    else chance = 0.25;
    if (rng.chance(chance)) answerSpecs.push(spec);
  }
  if (answerSpecs.length === 0) {
    answerSpecs.push(
      rng.pick(
        offeredSpecs.length > 0
          ? offeredSpecs
          : configured.length > 0
            ? configured
            : allSpecs,
      ),
    );
  }
  const shuffledAnswerSpecs = shuffle(rng, answerSpecs);

  // Payload types 35-63 and 96-127 are the dynamic range. Keep them unique
  // and, when the pool allows, different from the configured payload type.
  const pool = shuffle(rng, [
    ...Array.from({ length: 63 - 35 + 1 }, (_, index) => 35 + index),
    ...Array.from({ length: 127 - 96 + 1 }, (_, index) => 96 + index),
  ]);
  const answerPtOf = new Map<string, number>();
  for (const spec of shuffledAnswerSpecs) {
    const alternatives = pool.filter((pt) => pt !== spec.configuredPt);
    const candidates = alternatives.length > 0 ? alternatives : pool;
    const chosen = rng.pick(candidates);
    answerPtOf.set(spec.id, chosen);
    pool.splice(pool.indexOf(chosen), 1);
  }
  const referencePtOf = new Map(answerPtOf);
  // A reference whose primary the answer leaves out sometimes points at
  // another answer primary, so a mismatched relation is generated too.
  for (const spec of shuffledAnswerSpecs) {
    for (const reference of spec.references ?? []) {
      if (answerPtOf.has(reference)) continue;
      const target =
        answerPtOf.size > 0 && rng.chance(0.5)
          ? rng.pick([...answerPtOf.values()])
          : (configuredPtOf.get(reference) ?? spec.configuredPt);
      referencePtOf.set(reference, target);
    }
  }
  const answerCodecs = shuffledAnswerSpecs.map((spec) =>
    toCodec(spec, referencePtOf, { payloadType: answerPtOf.get(spec.id) }),
  );

  return {
    kind,
    configured: configuredCodecs,
    offered,
    source,
    remoteCodecs: answerCodecs,
    direction: rng.pick(DIRECTIONS),
  };
}
