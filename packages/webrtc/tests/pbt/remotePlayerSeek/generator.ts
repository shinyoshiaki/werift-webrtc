import type { SeededRandom } from "../../../../pbt/src";
import {
  createH264Mp4,
  recordWeriftWebm,
} from "../../nonstandard/remoteMediaPlayerTestUtils";

/** A media file whose tracks may differ in length and start, and how to remove it. */
export interface SeekFixture {
  shape: string;
  input: { path: string } | { buffer: Buffer };
  cleanup: () => Promise<void>;
}

export async function randomSeekFixture(
  rng: SeededRandom,
): Promise<SeekFixture> {
  const keyframeIntervalFrames = rng.pick([10, 25, 30, 45]);
  const shape = rng.pick([
    "aligned",
    "audio shorter",
    "video shorter",
    "late audio",
    "mp4 audio straddling the video end",
    "mp4 late video",
  ] as const);
  if (shape.startsWith("mp4")) {
    const buffer = await createH264Mp4(
      shape === "mp4 late video"
        ? {
            seconds: 3,
            audioSeconds: 3,
            videoStartSeconds: rng.pick([0.5, 1]),
            keyframeIntervalFrames,
          }
        : {
            seconds: rng.pick([1.06, 1.5]),
            audioSeconds: rng.pick([2, 3]),
            keyframeIntervalFrames,
          },
    );
    return { shape, input: { buffer }, cleanup: async () => {} };
  }
  const media = await recordWeriftWebm({
    seconds: 3,
    keyframeIntervalFrames,
    ...(shape === "audio shorter" ? { audioSeconds: 1 } : {}),
    ...(shape === "video shorter" ? { videoSeconds: 1 } : {}),
    ...(shape === "late audio"
      ? { audioStartSeconds: rng.pick([0.3, 0.5]) }
      : {}),
  });
  return {
    shape: `${shape} (keyframe every ${keyframeIntervalFrames})`,
    input: { path: media.path },
    cleanup: media.cleanup,
  };
}
