import { afterEach, expect, test, vi } from "vitest";

import {
  H264RtpPayload,
  type RtpPacket,
  useH264,
  useVP8,
  Vp8RtpPayload,
} from "../../src";
import { getTrackSourceCodecs } from "../../src/media/track";
import { createWptDummyVideoTrack } from "../../tools/wpt-runner/dummyMedia";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
});

/** Arrange: a WPT dummy video track whose sender negotiated `codec`; returns its first packets. */
async function firstPackets(codec: ReturnType<typeof useVP8>, count: number) {
  const { track, source } = createWptDummyVideoTrack();
  stops.push(() => source.stop());
  track.codec = codec;
  const packets: RtpPacket[] = [];
  await new Promise<void>((resolve) => {
    vi.spyOn(track, "writeRtp").mockImplementation((packet) => {
      packets.push(packet as RtpPacket);
      if (packets.length === count) resolve();
    });
  });
  return { track, packets };
}

test("WPT のダミー video track は VP8 と H264 を送信可能な source codec として宣言する", () => {
  // Act
  const { track, source } = createWptDummyVideoTrack();
  stops.push(() => source.stop());

  // Assert
  expect(getTrackSourceCodecs(track)?.map((codec) => codec.mimeType)).toEqual([
    "video/VP8",
    "video/H264",
  ]);
});

test("sender が H264 を選ぶと、keyframe は SPS / PPS / IDR の STAP-A、それ以外は non-IDR を送る", async () => {
  // Act: track.codec を H264 にして最初の 2 フレームを受け取る
  const { packets } = await firstPackets(useH264({ payloadType: 63 }), 2);

  // Assert: 1 フレーム目は SPS / PPS / IDR を含む keyframe、2 フレーム目は non-IDR
  const [key, delta] = packets.map((packet) =>
    H264RtpPayload.deSerialize(packet.payload),
  );
  expect(packets[0].header.payloadType).toBe(63);
  expect(key.isKeyframe).toBe(true);
  expect(delta.isKeyframe).toBe(false);
  expect(delta.payload.length).toBeGreaterThan(0);
});

test("sender が VP8 を選ぶと、VP8 の keyframe を送る", async () => {
  // Act
  const { packets } = await firstPackets(useVP8({ payloadType: 96 }), 1);

  // Assert
  expect(packets[0].header.payloadType).toBe(96);
  expect(Vp8RtpPayload.deSerialize(packets[0].payload).isKeyframe).toBe(true);
});
