import { randomInt } from "node:crypto";

import { random16, random32 } from "../imports/commonSansIo";
import {
  createVp8PayloadDescriptor,
  RtpHeader,
  RtpPacket,
} from "../imports/rtp";
import { MediaStreamTrack } from "../media/track";

const AUDIO_PACKET_MS = 20;
const AUDIO_TIMESTAMP_STEP = 960;
const AUDIO_PAYLOAD = Buffer.from([0xf8, 0xff, 0xfe]);

const DEFAULT_VIDEO_FPS = 30;
const VIDEO_TIMESTAMP_STEP = 3_000;

// Decodable VP8 frame bodies without the RTP payload descriptor (prepended per
// frame): a 16x16 black stream encoded by libvpx in error-resilient mode
// (`ffmpeg -f lavfi -i color=c=black:s=16x16:r=30 -c:v libvpx
// -error-resilient 1 -auto-alt-ref 0 -lag-in-frames 0`). Error-resilient
// inter frames do not persist entropy updates, so repeating the same delta
// frame after the keyframe keeps decoder state valid.
const VP8_KEYFRAME = Buffer.from(
  "7002009d012a10001000390500011c240c2c2c442c2440100000606ac0feffab5080",
  "hex",
);
const VP8_DELTA_FRAME = Buffer.from(
  "110300e34bd80467af104f4fae8f2fde3f801fc06160bfd000200000",
  "hex",
);

/**
 * The RTP payload of one dummy VP8 frame (one packet per frame): the payload
 * descriptor with S=1 and `pictureId`, then a decodable keyframe or delta
 * frame body. {@link createDummyVideoTrack} sends these; the WPT runner's
 * dummy source (`tools/wpt-runner/dummyMedia.ts`) sends them too while its
 * sender negotiated VP8.
 */
export function createDummyVp8Payload(options: {
  keyframe: boolean;
  pictureId: number;
}) {
  return Buffer.concat([
    createVp8PayloadDescriptor({ start: true, pictureId: options.pictureId }),
    options.keyframe ? VP8_KEYFRAME : VP8_DELTA_FRAME,
  ]);
}

export interface DummyAudioOptions {
  packetIntervalMs: number;
}

export interface DummyVideoOptions {
  fps: number;
  keyframeIntervalFrames: number;
}

export interface DummySource {
  stop(): void;
}

/**
 * Each dummy source picks a random SSRC and random initial sequence number
 * (RFC 3550 5.1, 8.1), so sources from different `MediaDevices` or registers
 * sent on one PeerConnection stay distinguishable.
 */
export function createDummyAudioTrack(
  options: Partial<DummyAudioOptions> = {},
): { track: MediaStreamTrack; source: DummySource } {
  const track = new MediaStreamTrack({ kind: "audio" });
  const source = new ScheduledRtpSource({
    track,
    intervalMs: options.packetIntervalMs ?? AUDIO_PACKET_MS,
    buildPacket: ({ sequenceNumber, timestamp, ssrc }) =>
      new RtpPacket(
        new RtpHeader({
          version: 2,
          payloadType: 111,
          sequenceNumber,
          timestamp,
          ssrc,
          marker: true,
        }),
        Buffer.from(AUDIO_PAYLOAD),
      ),
    nextTimestamp: (timestamp) => timestamp + AUDIO_TIMESTAMP_STEP,
  });
  source.start();
  return { track, source };
}

/** A dummy VP8 source; SSRC and numbering as {@link createDummyAudioTrack}. */
export function createDummyVideoTrack(
  options: Partial<DummyVideoOptions> = {},
): { track: MediaStreamTrack; source: DummySource } {
  const fps = options.fps ?? DEFAULT_VIDEO_FPS;
  const keyframeIntervalFrames = options.keyframeIntervalFrames ?? fps;
  const intervalMs = 1_000 / fps;
  const track = new MediaStreamTrack({ kind: "video" });
  // PictureID starts at a random 15-bit value and advances by 1 per frame.
  const pictureIdBase = randomInt(0x8000);

  const source = new ScheduledRtpSource({
    track,
    intervalMs,
    buildPacket: ({ sequenceNumber, timestamp, ssrc, iteration }) => {
      const isKeyframe = iteration % keyframeIntervalFrames === 0;
      const pictureId = (pictureIdBase + iteration) & 0x7fff;
      return new RtpPacket(
        new RtpHeader({
          version: 2,
          payloadType: 96,
          sequenceNumber,
          timestamp,
          ssrc,
          marker: true,
        }),
        // One packet per frame: S=1 on every packet.
        createDummyVp8Payload({ keyframe: isKeyframe, pictureId }),
      );
    },
    nextTimestamp: (timestamp) => timestamp + VIDEO_TIMESTAMP_STEP,
  });
  source.start();
  return { track, source };
}

/**
 * Writes `buildPacket`'s packet to `track` every `intervalMs` (drift-free
 * schedule) until stopped or the track stops.
 * @internal Shared with the WPT runner's dummy source.
 */
export class ScheduledRtpSource implements DummySource {
  private readonly props: {
    track: MediaStreamTrack;
    intervalMs: number;
    buildPacket(args: {
      sequenceNumber: number;
      timestamp: number;
      ssrc: number;
      iteration: number;
    }): RtpPacket;
    nextTimestamp(timestamp: number): number;
  };

  private readonly ssrc = random32();
  private sequenceNumber = random16();
  private timestamp = 0;
  private iteration = 0;
  private nextTickAt?: number;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(props: {
    track: MediaStreamTrack;
    intervalMs: number;
    buildPacket(args: {
      sequenceNumber: number;
      timestamp: number;
      ssrc: number;
      iteration: number;
    }): RtpPacket;
    nextTimestamp(timestamp: number): number;
  }) {
    this.props = props;
  }

  start() {
    this.nextTickAt = performance.now();
    this.schedule();
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule() {
    if (this.stopped || this.props.track.stopped) {
      this.stop();
      return;
    }

    this.nextTickAt =
      (this.nextTickAt ?? performance.now()) + this.props.intervalMs;
    const delay = Math.max(0, this.nextTickAt - performance.now());
    this.timer = setTimeout(() => {
      if (this.stopped || this.props.track.stopped) {
        this.stop();
        return;
      }

      const packet = this.props.buildPacket({
        sequenceNumber: this.sequenceNumber,
        timestamp: this.timestamp,
        ssrc: this.ssrc,
        iteration: this.iteration,
      });
      this.props.track.writeRtp(packet);

      this.sequenceNumber = (this.sequenceNumber + 1) & 0xffff;
      this.timestamp = this.props.nextTimestamp(this.timestamp) >>> 0;
      this.iteration += 1;
      this.schedule();
    }, delay);
  }
}
