import { afterEach, describe, expect, test, vi } from "vitest";
import { propertySeeds, seededRandom } from "../../../../pbt/src";
import {
  H264RtpPayload,
  type RtpPacket,
  useH264,
  useVP8,
  Vp8RtpPayload,
} from "../../../src";
import { getTrackSourceCodecs } from "../../../src/media/track";
import { createWptDummyVideoTrack } from "../../../tools/wpt-runner/dummyMedia";
import { drawWptDummyMediaInput } from "./generator";

/**
 * The WPT runner's dummy video track for any negotiated codec
 * (VP8 / H264), payload type and frame count a seed draws: the track declares
 * VP8 and H264 as its source codecs, and sends the payload of the codec its
 * sender selected (`track.codec`) with the negotiated payload type, sequence
 * numbers and 3000-tick timestamps, using a keyframe every 30 frames (H264:
 * STAP-A of SPS / PPS / IDR; VP8: a keyframe).
 *
 * CI runs `WERIFT_WPT_DUMMY_MEDIA_SEEDS` (default 8) seeds from
 * `WERIFT_WPT_DUMMY_MEDIA_SEED` (default 1), `WERIFT_WPT_DUMMY_MEDIA_STEPS`
 * (default 2) tracks each. Deterministic (fake timers), so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_WPT_DUMMY_MEDIA",
  { seeds: 8, steps: 2 },
);

const exercised = {
  vp8: 0,
  h264: 0,
  keyframes: 0,
  deltas: 0,
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("WPT dummy media property", () => {
  test.each(cases)(
    title(
      "WPT のダミー video track は選ばれた codec の payload を、指定の PT・連番・30 フレームごとの keyframe で送る",
    ),
    async ({ seed }) => {
      const rng = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange: 乱数から codec・PT・フレーム数を引き、fake timer で source を作る。
        const input = drawWptDummyMediaInput(rng);
        vi.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "performance"],
        });
        const { track, source } = createWptDummyVideoTrack();
        try {
          const codec =
            input.codec === "h264"
              ? useH264({ payloadType: input.payloadType })
              : useVP8({ payloadType: input.payloadType });
          track.codec = codec;
          const packets: RtpPacket[] = [];
          vi.spyOn(track, "writeRtp").mockImplementation((packet) => {
            packets.push(packet as RtpPacket);
          });

          // Act: 指定フレーム数分のタイマーを進める。
          await vi.advanceTimersByTimeAsync((input.frames * 1000) / 30 + 1);
          source.stop();

          // Assert: source codec は VP8 → H264 を宣言する。
          expect(getTrackSourceCodecs(track)?.map((c) => c.mimeType)).toEqual([
            "video/VP8",
            "video/H264",
          ]);
          // Assert: フレームごとの PT・連番・timestamp と keyframe 周期が一致する。
          expect(packets.length).toBeGreaterThanOrEqual(input.frames);
          for (let i = 0; i < input.frames; i++) {
            const packet = packets[i];
            const keyframe = i % 30 === 0;
            expect(packet.header.payloadType).toBe(input.payloadType);
            expect(packet.header.timestamp).toBe(i * 3000);
            if (i > 0) {
              expect(packet.header.sequenceNumber).toBe(
                (packets[i - 1].header.sequenceNumber + 1) & 0xffff,
              );
            }
            const decoded =
              input.codec === "h264"
                ? H264RtpPayload.deSerialize(packet.payload)
                : Vp8RtpPayload.deSerialize(packet.payload);
            expect(decoded.isKeyframe).toBe(keyframe);
            if (keyframe) exercised.keyframes++;
            else exercised.deltas++;
          }
          if (input.codec === "h264") exercised.h264++;
          else exercised.vp8++;
        } finally {
          source.stop();
          vi.useRealTimers();
          vi.restoreAllMocks();
        }
      }
    },
  );

  test.skipIf(seedSelected)(
    "seeds exercised both codecs, keyframes and deltas",
    () => {
      // Assert
      expect(exercised.vp8).toBeGreaterThan(0);
      expect(exercised.h264).toBeGreaterThan(0);
      expect(exercised.keyframes).toBeGreaterThan(0);
      expect(exercised.deltas).toBeGreaterThan(0);
    },
  );
});
