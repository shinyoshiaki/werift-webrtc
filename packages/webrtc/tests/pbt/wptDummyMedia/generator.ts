import type { SeededRandom } from "../../../../pbt/src";

/** One WPT dummy video track run: negotiated codec, payload type and frames. */
export type WptDummyMediaInput = {
  codec: "vp8" | "h264";
  payloadType: number;
  frames: number;
};

/** Draws a codec, payload type and 1..31 frames (crossing the keyframe interval). */
export function drawWptDummyMediaInput(rng: SeededRandom): WptDummyMediaInput {
  return {
    codec: rng.pick(["vp8", "h264"] as const),
    payloadType: rng.int(0, 127),
    frames: rng.pick([1, 2, 3, 30, 31]),
  };
}
