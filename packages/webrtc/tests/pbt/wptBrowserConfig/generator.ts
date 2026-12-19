import type { SeededRandom } from "../../../../pbt/src";
import { useVP8 } from "../../../src/media/codec";

/** One `withBrowserCompatibleConfig()` input a seed draws. */
export type WptBrowserConfigInput = {
  kind: "undefined" | "null" | "primitive" | "object";
  value: unknown;
  hasVideo: boolean;
  hasAudio: boolean;
  hasExtraKey: boolean;
  givenVideo: unknown[] | undefined;
  givenAudio: unknown[] | undefined;
  givenBundlePolicy: string | undefined;
};

/** Draws no config, a primitive, null, or an object with random keys and codecs. */
export function drawWptBrowserConfigInput(
  rng: SeededRandom,
): WptBrowserConfigInput {
  const kind = rng.pick([
    "undefined",
    "null",
    "primitive",
    "object",
    "object",
  ] as const);
  if (kind === "undefined") {
    return {
      kind,
      value: undefined,
      hasVideo: false,
      hasAudio: false,
      hasExtraKey: false,
      givenVideo: undefined,
      givenAudio: undefined,
      givenBundlePolicy: undefined,
    };
  }
  if (kind === "null") {
    return {
      kind,
      value: null,
      hasVideo: false,
      hasAudio: false,
      hasExtraKey: false,
      givenVideo: undefined,
      givenAudio: undefined,
      givenBundlePolicy: undefined,
    };
  }
  if (kind === "primitive") {
    const value = rng.pick<string | number | boolean>([
      "not a config",
      rng.int(0, 100),
      false,
    ]);
    return {
      kind,
      value,
      hasVideo: false,
      hasAudio: false,
      hasExtraKey: false,
      givenVideo: undefined,
      givenAudio: undefined,
      givenBundlePolicy: undefined,
    };
  }
  const hasVideo = rng.chance(0.5);
  const hasAudio = rng.chance(0.5);
  const givenVideo = hasVideo
    ? [useVP8({ payloadType: rng.int(0, 128) })]
    : undefined;
  const givenAudio = hasAudio
    ? [{ mimeType: `audio/X${rng.int(0, 9)}`, clockRate: 8000 }]
    : undefined;
  const givenBundlePolicy = rng.chance(0.5)
    ? rng.pick(["max-bundle", "balanced"])
    : undefined;
  const hasExtraKey = rng.chance(0.5);
  const codecs =
    hasVideo || hasAudio || rng.chance(0.3)
      ? {
          ...(givenAudio ? { audio: givenAudio } : {}),
          ...(givenVideo ? { video: givenVideo } : {}),
        }
      : undefined;
  const value = {
    ...(codecs ? { codecs } : {}),
    ...(givenBundlePolicy ? { bundlePolicy: givenBundlePolicy } : {}),
    ...(hasExtraKey ? { customKey: rng.int(0, 99) } : {}),
  };
  return {
    kind,
    value,
    hasVideo,
    hasAudio,
    hasExtraKey,
    givenVideo,
    givenAudio,
    givenBundlePolicy,
  };
}
