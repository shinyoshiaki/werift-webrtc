import { readFile } from "fs/promises";
import {
  BufferSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  WEBM,
} from "mediabunny";

import {
  dePacketizeRtpPackets,
  RTCPeerConnection,
  type RTCRtpTransceiver,
  useH264,
  useOPUS,
  useVP8,
} from "../../src";
import { Event } from "../../src/imports/common";
import {
  RtcpSenderInfo,
  RtcpSrPacket,
  RtpHeader,
  RtpPacket,
} from "../../src/imports/rtp";
import { type MediaStream, MediaStreamTrack } from "../../src/media/track";
import {
  createRemoteMediaPlayer,
  MediaRecorder,
  type RemoteMediaPlayer,
  type RemoteMediaPlayerOptions,
  type WebmOutput,
} from "../../src/nonstandard";
import {
  createRecordingDir,
  waitForWebmRecorderStarted,
} from "./recorderTestUtils";
import {
  getUserMediaE2EAssetPath,
  h264TestNalUnits,
  toAvccSample,
} from "./userMediaTestUtils";

const VIDEO_FRAME_TICKS = 3_000; // 90 kHz / 30 fps
const AUDIO_FRAME_TICKS = 960; // 48 kHz / 20 ms

export interface RecordedMedia {
  /** File written by MediaRecorder (`path` output: Cues + Duration). */
  path: string;
  /**
   * The same recording cut before its Cues, as an interrupted recording or a
   * `stream` output read before `stop()` (no Cues, no Duration).
   */
  streamBuffer: Buffer;
  cleanup: () => Promise<void>;
}

/**
 * Records VP8 (30 fps, a key frame every `keyframeIntervalFrames`) and Opus
 * (20 ms) with werift's MediaRecorder, as a recorded peer would: both tracks
 * carry an RTCP SR, the RTP is fed faster than real time.
 */
export async function recordWeriftWebm({
  seconds = 4,
  audioSeconds = seconds,
  videoSeconds = seconds,
  audioStartSeconds = 0,
  keyframeIntervalFrames = 30,
  audio = true,
  video = true,
  tag = 0,
}: {
  seconds?: number;
  /** Audio length (seconds) when it differs from the video (default `seconds`). */
  audioSeconds?: number;
  /** Video length (seconds) when it differs from the audio (default `seconds`). */
  videoSeconds?: number;
  keyframeIntervalFrames?: number;
  audio?: boolean;
  video?: boolean;
  /** Audio starts this late (its first packet), and ends at `audioSeconds`. */
  audioStartSeconds?: number;
  /** Byte written into every frame to tell recordings apart. */
  tag?: number;
} = {}): Promise<RecordedMedia> {
  const dir = await createRecordingDir();
  const tracks: MediaStreamTrack[] = [];
  const videoTrack = video
    ? new MediaStreamTrack({
        kind: "video",
        remote: true,
        codec: useVP8({ payloadType: 96 }),
      })
    : undefined;
  const audioTrack = audio
    ? new MediaStreamTrack({
        kind: "audio",
        remote: true,
        codec: useOPUS({ payloadType: 111 }),
      })
    : undefined;
  if (videoTrack) tracks.push(videoTrack);
  if (audioTrack) tracks.push(audioTrack);

  const stream = new Event<[WebmOutput]>();
  const chunks: Buffer[] = [];
  stream.subscribe((output) => {
    if (output.saveToFile && output.kind !== "cuePoints" && !output.eol) {
      chunks.push(Buffer.from(output.saveToFile));
    }
  });
  const path = dir.path("recorded.webm");
  const recorder = new MediaRecorder({ path, stream, tracks });
  await waitForWebmRecorderStarted(recorder);

  for (const track of tracks) {
    track.onReceiveRtcp.execute(
      new RtcpSrPacket({
        ssrc: track.kind === "audio" ? 2 : 1,
        senderInfo: new RtcpSenderInfo({
          ntpTimestamp: 1000n << 32n,
          rtpTimestamp: 0,
          packetCount: 0,
          octetCount: 0,
        }),
      }),
    );
  }

  const videoFrames = videoSeconds * 30;
  const audioFrames = audioSeconds * 50;
  let audioIndex = Math.round(audioStartSeconds * 50);
  // 映像が音声より短い録画でも、音声を最後まで入れるだけのフレーム時間を回す。
  const frameSlots = Math.max(videoFrames, Math.ceil(audioSeconds * 30), 1);
  for (let frame = 0; frame < frameSlots; frame++) {
    if (videoTrack && frame < videoFrames) {
      videoTrack.onReceiveRtp.execute(
        createVp8Rtp(frame, frame % keyframeIntervalFrames === 0, tag),
      );
    }
    // 映像 1 フレーム (33.3 ms) ぶんの音声を交互に入れる。
    const audioUntil = video
      ? Math.min(audioFrames, Math.floor(((frame + 1) * 50) / 30))
      : audioFrames;
    for (; audioTrack && audioIndex < audioUntil; audioIndex++) {
      audioTrack.onReceiveRtp.execute(createOpusRtp(audioIndex, tag));
    }
  }
  await recorder.stop();

  return {
    path,
    streamBuffer: Buffer.concat(chunks),
    cleanup: () => dir.cleanup(),
  };
}

function createVp8Rtp(index: number, keyframe: boolean, tag: number) {
  const header = new RtpHeader({
    payloadType: 96,
    sequenceNumber: index & 0xffff,
    timestamp: index * VIDEO_FRAME_TICKS,
    ssrc: 1,
    marker: true,
  });
  // payload descriptor (S=1) + VP8 frame tag (P=0: key frame, show_frame=1)
  const body = keyframe
    ? [0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01]
    : [0x11, 0x02, 0x00];
  return new RtpPacket(
    header,
    Buffer.from([0x10, ...body, tag, index & 0xff, (index >> 8) & 0xff]),
  );
}

function createOpusRtp(index: number, tag: number) {
  const header = new RtpHeader({
    payloadType: 111,
    sequenceNumber: index & 0xffff,
    timestamp: index * AUDIO_FRAME_TICKS,
    ssrc: 2,
    marker: true,
  });
  return new RtpPacket(
    header,
    Buffer.from([0xfc, tag, index & 0xff, (index >> 8) & 0xff]),
  );
}

/**
 * H264 MP4 (30 fps, IDR every `keyframeIntervalFrames`, avcC out of band) for
 * seek tests. Each slice carries its frame index in the last two bytes.
 */
export async function createH264Mp4({
  seconds = 3,
  keyframeIntervalFrames = 30,
  tag = 0,
  audioSeconds,
  videoStartSeconds = 0,
}: {
  seconds?: number;
  keyframeIntervalFrames?: number;
  /** Byte written into every slice to tell files apart. */
  tag?: number;
  /**
   * Adds an Opus track of this length (20 ms packets, every one with its
   * duration, also the last one, unlike the WebM recordings).
   */
  audioSeconds?: number;
  /**
   * Video starts this late (its first frame, a key frame). A gap in the
   * middle cannot be expressed: MP4 extends the frame before it.
   */
  videoStartSeconds?: number;
} = {}) {
  const description = await readFixtureAvcDescription();
  const source = new EncodedVideoPacketSource("avc");
  const audioSource =
    audioSeconds != undefined
      ? new EncodedAudioPacketSource("opus")
      : undefined;
  const output = new Output({
    format: new Mp4OutputFormat(),
    target: new BufferTarget(),
  });
  output.addVideoTrack(source, { frameRate: 30 });
  if (audioSource) {
    output.addAudioTrack(audioSource);
  }
  await output.start();
  let audioIndex = 0;
  const audioPackets = Math.round((audioSeconds ?? 0) * 50);
  // Interleave in time order: audio up to `until` seconds.
  const addAudio = async (until: number) => {
    for (; audioSource && audioIndex < audioPackets; audioIndex++) {
      if (audioIndex * 0.02 >= until) {
        return;
      }
      await audioSource.add(
        new EncodedPacket(
          Buffer.from([0xfc, tag, audioIndex & 0xff, (audioIndex >> 8) & 0xff]),
          "key",
          audioIndex * 0.02,
          0.02,
        ),
        {
          decoderConfig: {
            codec: "opus",
            numberOfChannels: 2,
            sampleRate: 48_000,
          },
        },
      );
    }
  };
  for (let frame = 0; frame < seconds * 30; frame++) {
    await addAudio((frame + 1) / 30);
    const firstFrame = Math.round(videoStartSeconds * 30);
    if (frame < firstFrame) {
      continue;
    }
    const key = frame % keyframeIntervalFrames === 0 || frame === firstFrame;
    const marker = Buffer.from([tag, frame & 0xff, (frame >> 8) & 0xff]);
    const nal = key
      ? Buffer.concat([h264TestNalUnits.idr, marker])
      : Buffer.concat([Buffer.from("419a22", "hex"), marker]);
    await source.add(
      new EncodedPacket(
        toAvccSample(nal),
        key ? "key" : "delta",
        frame / 30,
        1 / 30,
      ),
      {
        decoderConfig: {
          codec: `avc1.${description.subarray(1, 4).toString("hex")}`,
          codedWidth: 640,
          codedHeight: 360,
          description,
        },
      },
    );
  }
  await addAudio(Number.POSITIVE_INFINITY);
  await output.finalize();
  return Buffer.from(output.target.buffer!);
}

/** avcC (a parsable SPS / PPS) of the h264-opus.mp4 e2e fixture. */
export async function readFixtureAvcDescription() {
  const input = new Input({
    source: new BufferSource(
      await readFile(getUserMediaE2EAssetPath("h264-opus.mp4")),
    ),
    formats: [MP4],
  });
  try {
    const config =
      await (await input.getPrimaryVideoTrack())!.getDecoderConfig();
    const description = config!.description!;
    return Buffer.from(
      ArrayBuffer.isView(description)
        ? Buffer.from(
            description.buffer,
            description.byteOffset,
            description.byteLength,
          )
        : new Uint8Array(description),
    );
  } finally {
    input.dispose();
  }
}

/** Video key frame times (seconds from the media start) and the duration of a file. */
export async function inspectMedia(file: string | Buffer) {
  const input = new Input({
    source: new BufferSource(
      typeof file === "string" ? await readFile(file) : file,
    ),
    formats: [MP4, WEBM],
  });
  try {
    const tracks = await input.getTracks();
    const start = await input.getFirstTimestamp(tracks);
    const video = await input.getPrimaryVideoTrack();
    const keyframes: number[] = [];
    if (video) {
      const sink = new EncodedPacketSink(video);
      for await (const packet of sink.packets(undefined, undefined, {
        verifyKeyPackets: true,
      })) {
        if (packet.type === "key") {
          keyframes.push(packet.timestamp - start);
        }
      }
    }
    return {
      keyframes,
      duration: (await input.computeDuration(tracks)) - start,
    };
  } finally {
    input.dispose();
  }
}

/** Last key frame time at or before `position` (the first one when earlier). */
export function expectedKeyframe(keyframes: number[], position: number) {
  const candidates = keyframes.filter((time) => time <= position + 1e-6);
  return candidates.at(-1) ?? keyframes[0];
}

/** RTP written to a player track, with the performance.now() of each write. */
export function captureTrackRtp(track: MediaStreamTrack) {
  const packets: { packet: RtpPacket; at: number }[] = [];
  const sourceChanges: { timestampStep?: number; at: number }[] = [];
  const rtp = track.onReceiveRtp.subscribe((packet) => {
    packets.push({ packet: packet.clone(), at: performance.now() });
  });
  const changes = track.onSourceChanged.subscribe((_, options) => {
    sourceChanges.push({
      timestampStep: options?.timestampStep,
      at: performance.now(),
    });
  });
  return {
    packets,
    sourceChanges,
    /** Packets written since the `index`-th source change (1-based; none before it). */
    sinceChange: (index: number) => {
      const change = sourceChanges[index - 1];
      return change
        ? packets
            .filter((entry) => entry.at >= change.at)
            .map(({ packet }) => packet)
        : [];
    },
    dispose: () => {
      rtp.unSubscribe();
      changes.unSubscribe();
    },
  };
}

/** Splits RTP packets into frames on the marker bit. */
export function splitFrames(packets: RtpPacket[]) {
  const frames: RtpPacket[][] = [];
  let current: RtpPacket[] = [];
  for (const packet of packets) {
    current.push(packet);
    if (packet.header.marker) {
      frames.push(current);
      current = [];
    }
  }
  return frames;
}

/**
 * Key flag and frame index of a VP8 frame of {@link recordWeriftWebm} (the
 * index is in the last two bytes of each frame).
 */
export function vp8FrameInfo(frame: RtpPacket[]) {
  const { data } = dePacketizeRtpPackets("VP8", frame);
  return {
    key: (data[0] & 0x01) === 0,
    tag: data[data.length - 3],
    index: data.readUInt16LE(data.length - 2),
  };
}

/** NAL types and frame index of an H264 frame of {@link createH264Mp4}. */
export function h264FrameInfo(frame: RtpPacket[]) {
  const { data } = dePacketizeRtpPackets("MPEG4/ISO/AVC", frame);
  const nalTypes: number[] = [];
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      nalTypes.push(data[i + 3] & 0x1f);
    }
  }
  return {
    key: nalTypes.includes(5),
    nalTypes,
    tag: data[data.length - 3],
    index: data.readUInt16LE(data.length - 2),
  };
}

/** Recording of {@link recordWeriftWebm} opened as a player (Arrange). */
export async function createRecordedPlayer(
  recordOptions: Parameters<typeof recordWeriftWebm>[0] = {},
  playerOptions: Omit<
    RemoteMediaPlayerOptions,
    "path" | "buffer" | "stream"
  > = {},
) {
  const media = await recordWeriftWebm(recordOptions);
  const player = await createRemoteMediaPlayer({
    path: media.path,
    ...playerOptions,
  } as RemoteMediaPlayerOptions);
  return {
    media,
    player,
    cleanup: async () => {
      player.stop();
      await media.cleanup();
    },
  };
}

/** werift sender (player tracks + `player.mediaStream`) and werift receiver, connected. */
export async function connectPlayer(player: RemoteMediaPlayer) {
  return connectTracks(player.mediaStream.getTracks(), player.mediaStream);
}

/**
 * Sends `tracks` (sendonly, with `stream` when given) from a werift peer
 * connection to another one and waits until both are connected.
 */
export async function connectTracks(
  tracks: MediaStreamTrack[],
  stream?: MediaStream,
) {
  const codecs = {
    audio: [useOPUS()],
    video: [useVP8(), useH264()],
  };
  const sender = new RTCPeerConnection({ codecs });
  const receiver = new RTCPeerConnection({ codecs });
  const remote: Partial<Record<"audio" | "video", MediaStreamTrack>> = {};
  const remoteStreamIds: string[] = [];
  receiver.addEventListener("track", (event) => {
    const { track, streams } = event as unknown as {
      track: MediaStreamTrack;
      streams: { id: string }[];
    };
    remote[track.kind as "audio" | "video"] = track;
    remoteStreamIds.push(streams[0]?.id);
  });
  const transceivers: RTCRtpTransceiver[] = tracks.map((track) =>
    sender.addTransceiver(track, {
      direction: "sendonly",
      ...(stream ? { streams: [stream] } : {}),
    }),
  );
  sender.onIceCandidate.subscribe((candidate) => {
    if (candidate) void receiver.addIceCandidate(candidate).catch(() => {});
  });
  receiver.onIceCandidate.subscribe((candidate) => {
    if (candidate) void sender.addIceCandidate(candidate).catch(() => {});
  });
  await sender.setLocalDescription(await sender.createOffer());
  const offerSdp = sender.localDescription!.sdp;
  await receiver.setRemoteDescription(sender.localDescription!);
  await receiver.setLocalDescription(await receiver.createAnswer());
  await sender.setRemoteDescription(receiver.localDescription!);
  await Promise.all(
    [sender, receiver].map((pc) =>
      pc.connectionState === "connected"
        ? undefined
        : pc.connectionStateChange.watch((s) => s === "connected", 10_000),
    ),
  );
  return {
    sender,
    receiver,
    offerSdp,
    remote,
    remoteStreamIds,
    transceivers,
    close: async () => {
      await Promise.allSettled([sender.close(), receiver.close()]);
    },
  };
}

export function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
