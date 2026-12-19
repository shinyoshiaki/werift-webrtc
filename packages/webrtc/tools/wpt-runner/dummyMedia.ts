import { randomInt } from "node:crypto";
import { buildH264StapA, RtpHeader, RtpPacket } from "../../src/imports/rtp";
import { MediaStreamTrack, setTrackSourceCodecs } from "../../src/media/track";
import {
  createDummyAudioTrack,
  createDummyVp8Payload,
  ScheduledRtpSource,
} from "../../src/nonstandard/dummyMedia";
import type { MediaRegister } from "../../src/polyfill/mediaRegister";
import { createCallbackRegister } from "../../src/polyfill/registers/callback";
import { bindTrackStop } from "../../src/polyfill/trackStop";
import { browserCompatibleVideoCodecs } from "./browserConfig";

const VIDEO_FPS = 30;
const VIDEO_TIMESTAMP_STEP = 3_000;

/**
 * A 16x16 black H264 stream (Constrained Baseline, level 3.1, NAL units
 * without start codes), encoded by
 * `ffmpeg -f lavfi -i color=c=black:s=16x16:r=30 -frames:v 2 -c:v libx264
 * -profile:v baseline -level 3.1 -tune zerolatency -x264-params
 * keyint=30:bframes=0:scenecut=0:ref=1 -bsf:v h264_mp4toannexb -f h264`
 * (the SEI dropped).
 */
const H264_SPS = Buffer.from(
  "6742c01fda7b0110000003001000000303c8f1832a",
  "hex",
);
const H264_PPS = Buffer.from("68ce0f2c80", "hex");
const H264_IDR = Buffer.from("65888404bc98a00038a380", "hex");
const H264_NON_IDR = Buffer.from("419a2012f5", "hex");

/**
 * The codecs the WPT dummy video track can be sent as: the video codecs of
 * the WPT configuration (`browserCompatibleVideoCodecs`), so a WPT test that
 * negotiates H264 (`webrtc/protocol/additional-codecs.html`) can send its
 * `getNoiseStream()` track with it, as a browser camera would.
 */
export function wptDummyVideoSourceCodecs() {
  return browserCompatibleVideoCodecs();
}

/**
 * A dummy video track for the WPT runner that sends the payload of the codec
 * its sender negotiated (`track.codec`, set by the sender): one VP8 frame
 * (the payload of werift's `createDummyVideoTrack`) or one H264 frame per
 * packet: on keyframes a STAP-A with SPS, PPS and the IDR slice, otherwise a
 * non-IDR slice. The track declares both codecs as its source codecs.
 */
export function createWptDummyVideoTrack(): {
  track: MediaStreamTrack;
  source: ScheduledRtpSource;
} {
  const track = new MediaStreamTrack({ kind: "video" });
  setTrackSourceCodecs(track, wptDummyVideoSourceCodecs());
  const pictureIdBase = randomInt(0x8000);
  const source = new ScheduledRtpSource({
    track,
    intervalMs: 1_000 / VIDEO_FPS,
    buildPacket: ({ sequenceNumber, timestamp, ssrc, iteration }) => {
      const keyframe = iteration % VIDEO_FPS === 0;
      const h264 = track.codec?.mimeType.toLowerCase() === "video/h264";
      const payload = h264
        ? keyframe
          ? buildH264StapA([H264_SPS, H264_PPS, H264_IDR])
          : H264_NON_IDR
        : createDummyVp8Payload({
            keyframe,
            pictureId: (pictureIdBase + iteration) & 0x7fff,
          });
      return new RtpPacket(
        new RtpHeader({
          version: 2,
          payloadType: track.codec?.payloadType ?? 96,
          sequenceNumber,
          timestamp,
          ssrc,
          marker: true,
        }),
        payload,
      );
    },
    nextTimestamp: (timestamp) => timestamp + VIDEO_TIMESTAMP_STEP,
  });
  source.start();
  return { track, source };
}

/**
 * The media register of the WPT runner: werift's dummy audio and
 * {@link createWptDummyVideoTrack} for video. The default
 * `createDummyRegister()` of `werift/polyfill` stays VP8 only.
 */
export function createWptDummyRegister(): MediaRegister {
  const stops: Array<() => void> = [];
  return createCallbackRegister({
    mimeType: "video/VP8",
    kinds: ["audio", "video"],
    label: "werift WPT dummy media",
    async createTracks(request) {
      const dummy =
        request.kind === "audio"
          ? createDummyAudioTrack()
          : createWptDummyVideoTrack();
      stops.push(() => dummy.source.stop());
      bindTrackStop(dummy.track, () => dummy.source.stop());
      return [dummy.track];
    },
    stop() {
      for (const stop of stops) stop();
      stops.length = 0;
    },
  });
}
