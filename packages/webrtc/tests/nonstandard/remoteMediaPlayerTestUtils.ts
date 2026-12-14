import { open, readFile } from "fs/promises";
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
  WebMOutputFormat,
} from "mediabunny";
import { Readable } from "stream";

import {
  dePacketizeRtpPackets,
  type RTCDataChannel,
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
import { forceGcAndSettle } from "../memleak/heapUtils";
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
  /** With Cues + Duration. */
  path: string;
  /** The same recording cut before its Cues (no Cues, no Duration). */
  streamBuffer: Buffer;
  cleanup: () => Promise<void>;
}

/** VP8 (30 fps) + Opus (20 ms) recorded by werift's MediaRecorder. */
export async function recordWeriftWebm({
  seconds = 4,
  audioSeconds = seconds,
  videoSeconds = seconds,
  audioStartSeconds = 0,
  keyframeIntervalFrames = 30,
  audio = true,
  video = true,
  tag = 0,
  fillerBytes = 0,
}: {
  /** Bytes added to every VP8 frame (before the tag / index), to give the file a size. */
  fillerBytes?: number;
  seconds?: number;
  audioSeconds?: number;
  videoSeconds?: number;
  keyframeIntervalFrames?: number;
  audio?: boolean;
  video?: boolean;
  audioStartSeconds?: number;
  /** Written into every frame. */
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
  const frameSlots = Math.max(videoFrames, Math.ceil(audioSeconds * 30), 1);
  for (let frame = 0; frame < frameSlots; frame++) {
    if (videoTrack && frame < videoFrames) {
      videoTrack.onReceiveRtp.execute(
        createVp8Rtp(
          frame,
          frame % keyframeIntervalFrames === 0,
          tag,
          fillerBytes,
        ),
      );
    }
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

function createVp8Rtp(
  index: number,
  keyframe: boolean,
  tag: number,
  fillerBytes = 0,
) {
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
    Buffer.concat([
      Buffer.from([0x10, ...body]),
      Buffer.alloc(fillerBytes, 0xaa),
      Buffer.from([tag, index & 0xff, (index >> 8) & 0xff]),
    ]),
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

/** H264 MP4 (30 fps); each slice ends with tag + frame index. */
export async function createH264Mp4({
  seconds = 3,
  keyframeIntervalFrames = 30,
  tag = 0,
  audioSeconds,
  videoStartSeconds = 0,
  fastStart = false,
  fillerBytes = 0,
}: {
  /** Bytes added to every slice (before the tag / index), to give the file a size. */
  fillerBytes?: number;
  /** mediabunny `Mp4OutputFormat` fastStart: false = moov after mdat (the default). */
  fastStart?: false | "in-memory" | "fragmented";
  seconds?: number;
  keyframeIntervalFrames?: number;
  /** Written into every slice. */
  tag?: number;
  /** Opus track whose last packet has a duration too (unlike the WebM recordings). */
  audioSeconds?: number;
  videoStartSeconds?: number;
} = {}) {
  const description = await readFixtureAvcDescription();
  const source = new EncodedVideoPacketSource("avc");
  const audioSource =
    audioSeconds != undefined
      ? new EncodedAudioPacketSource("opus")
      : undefined;
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart }),
    target: new BufferTarget(),
  });
  output.addVideoTrack(source, { frameRate: 30 });
  if (audioSource) {
    output.addAudioTrack(audioSource);
  }
  await output.start();
  let audioIndex = 0;
  const audioPackets = Math.round((audioSeconds ?? 0) * 50);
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
    const marker = Buffer.concat([
      Buffer.alloc(fillerBytes, 0xaa),
      Buffer.from([tag, frame & 0xff, (frame >> 8) & 0xff]),
    ]);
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

/**
 * VP8 (30 fps) + Opus (20 ms) WebM written by mediabunny: SeekHead → Cues, so
 * a reader finds the Cues without scanning. Frames as {@link vp8FrameInfo} reads them.
 */
export async function createVp8Webm({
  seconds = 3,
  keyframeIntervalFrames = 30,
  fillerBytes = 0,
  tag = 0,
}: {
  seconds?: number;
  keyframeIntervalFrames?: number;
  /** Bytes added to every frame (before the tag / index). */
  fillerBytes?: number;
  tag?: number;
} = {}) {
  const video = new EncodedVideoPacketSource("vp8");
  const audio = new EncodedAudioPacketSource("opus");
  const output = new Output({
    format: new WebMOutputFormat(),
    target: new BufferTarget(),
  });
  output.addVideoTrack(video, { frameRate: 30 });
  output.addAudioTrack(audio);
  await output.start();
  let audioIndex = 0;
  for (let frame = 0; frame < seconds * 30; frame++) {
    for (
      ;
      audioIndex * 0.02 < (frame + 1) / 30 && audioIndex < seconds * 50;
      audioIndex++
    ) {
      await audio.add(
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
    const key = frame % keyframeIntervalFrames === 0;
    const body = key
      ? [0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01]
      : [0x11, 0x02, 0x00];
    await video.add(
      new EncodedPacket(
        Buffer.concat([
          Buffer.from(body),
          Buffer.alloc(fillerBytes, 0xaa),
          Buffer.from([tag, frame & 0xff, (frame >> 8) & 0xff]),
        ]),
        key ? "key" : "delta",
        frame / 30,
        1 / 30,
      ),
      {
        decoderConfig: { codec: "vp8", codedWidth: 640, codedHeight: 480 },
      },
    );
  }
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
    const audio = await input.getPrimaryAudioTrack();
    const keyframes: number[] = [];
    const packetsOf = async (track: typeof video | typeof audio) => {
      const packets: { timestamp: number; duration: number; key: boolean }[] =
        [];
      if (!track) return packets;
      const sink = new EncodedPacketSink(track);
      for await (const packet of sink.packets(undefined, undefined, {
        verifyKeyPackets: track.type === "video",
      })) {
        packets.push({
          timestamp: packet.timestamp - start,
          duration: packet.duration,
          key: packet.type === "key",
        });
      }
      return packets;
    };
    const videoPackets = await packetsOf(video);
    const audioPackets = await packetsOf(audio);
    keyframes.push(
      ...videoPackets
        .filter(({ key }) => key)
        .map(({ timestamp }) => timestamp),
    );
    return {
      keyframes,
      videoPackets,
      audioPackets,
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

/** Key flag, tag and frame index of a {@link recordWeriftWebm} VP8 frame. */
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

/** Sends `tracks` between two connected werift peer connections. */
export async function connectTracks(
  tracks: MediaStreamTrack[],
  stream?: MediaStream,
  { controlChannel = false }: { controlChannel?: boolean } = {},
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
  const control = controlChannel
    ? {
        sender: sender.createDataChannel("control"),
        receiver: new Promise<RTCDataChannel>((resolve) =>
          receiver.onDataChannel.subscribe(resolve),
        ),
      }
    : undefined;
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
    control,
    close: async () => {
      await Promise.allSettled([sender.close(), receiver.close()]);
    },
  };
}

export function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * A stream of `bytes` in `chunkSize` chunks (or the size `chunkSize(i)` gives
 * the `i`-th chunk, 0 for an empty one) that counts what was pulled
 * (`highWaterMark: 0`: nothing ahead of the reader).
 */
export function createCountingStream(
  bytes: Buffer | VirtualFile,
  {
    kind = "readable",
    chunkSize = 64 * 1024,
  }: {
    kind?: "readable" | "web";
    chunkSize?: number | ((index: number) => number);
  } = {},
) {
  const file = Buffer.isBuffer(bytes) ? bufferFile(bytes) : bytes;
  const state = {
    /** Bytes handed to the reader. */
    pulled: 0,
    closed: false,
    /** Per pull: bytes pulled so far. */
    history: [] as number[],
  };
  const next = () => {
    if (state.pulled >= file.size) {
      return undefined;
    }
    const size =
      typeof chunkSize === "number"
        ? chunkSize
        : chunkSize(state.history.length);
    const end = Math.min(file.size, state.pulled + size);
    const chunk = file.read(state.pulled, end);
    state.pulled = end;
    state.history.push(end);
    return chunk;
  };
  if (kind === "readable") {
    const stream = new Readable({
      highWaterMark: 0,
      read() {
        this.push(next() ?? null);
      },
      destroy(error, callback) {
        state.closed = true;
        callback(error);
      },
    });
    return { stream, state };
  }
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = next();
        if (chunk) {
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
      cancel() {
        state.closed = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

/** Bytes of a file generated on demand (only the requested range is in memory). */
export interface VirtualFile {
  size: number;
  read(start: number, end: number): Buffer;
}

function bufferFile(buffer: Buffer): VirtualFile {
  return {
    size: buffer.length,
    read: (start, end) => buffer.subarray(start, end),
  };
}

/**
 * `media` with an MP4 `free` box of `paddingBytes` zeros inserted before the
 * `occurrence`-th (0-based) top-level `box` (default: at the end): the same
 * media in a large file, generated on demand.
 */
export function paddedMp4(
  media: Buffer,
  paddingBytes: number,
  at?: { box: string; occurrence?: number },
): VirtualFile & { paddingStart: number } {
  let insertAt = media.length;
  if (at) {
    let seen = 0;
    for (let offset = 0; offset + 8 <= media.length; ) {
      const size32 = media.readUInt32BE(offset);
      const type = media.toString("ascii", offset + 4, offset + 8);
      const size =
        size32 === 1 ? Number(media.readBigUInt64BE(offset + 8)) : size32;
      if (type === at.box && seen++ === (at.occurrence ?? 0)) {
        insertAt = offset;
        break;
      }
      offset += size;
    }
  }
  const header = Buffer.alloc(16);
  header.writeUInt32BE(1, 0);
  header.write("free", 4, "ascii");
  header.writeBigUInt64BE(BigInt(paddingBytes + 16), 8);
  const before = Buffer.concat([media.subarray(0, insertAt), header]);
  const after = media.subarray(insertAt);
  const afterStart = before.length + paddingBytes;
  return {
    size: afterStart + after.length,
    paddingStart: insertAt,
    read: (start, end) => {
      const out = Buffer.alloc(end - start);
      if (start < before.length) {
        before.copy(out, 0, start, Math.min(end, before.length));
      }
      if (end > afterStart) {
        const from = Math.max(start, afterStart);
        after.copy(out, from - start, from - afterStart, end - afterStart);
      }
      return out;
    },
  };
}

/** Writes a {@link VirtualFile} as a sparse file (the zeros after its media take no disk). */
export async function writeVirtualFile(file: VirtualFile, path: string) {
  const handle = await open(path, "w");
  try {
    const step = 1024 * 1024;
    for (let start = 0; start < file.size; start += step) {
      const end = Math.min(file.size, start + step);
      const chunk = file.read(start, end);
      if (chunk.some((byte) => byte !== 0)) {
        await handle.write(chunk, 0, chunk.length, start);
      }
    }
    await handle.truncate(file.size);
  } finally {
    await handle.close();
  }
}

export type RangeReturn =
  | "uint8array"
  | "buffer"
  | "web"
  | "readable"
  | "foreign readable";

/**
 * A Node-style stream that is not `instanceof Readable`, as one of another
 * copy of the stream module (the `readable-stream` package) is.
 */
class ForeignReadable {
  readonly inner: Readable;
  constructor(inner: Readable) {
    this.inner = inner;
  }
  pipe<T extends NodeJS.WritableStream>(destination: T) {
    return this.inner.pipe(destination);
  }
  destroy() {
    this.inner.destroy();
  }
  [Symbol.asyncIterator]() {
    return this.inner[Symbol.asyncIterator]();
  }
}

/** `source` of createRemoteMediaPlayer over `file`, recording every read, the reads in flight and their signals. */
export function createRecordingRangeSource(
  file: Buffer | VirtualFile,
  {
    returns = "readable",
    delayMs = 0,
    fail,
    length,
  }: {
    returns?: RangeReturn;
    delayMs?: number;
    /** Throws for the read when it returns true. */
    fail?: (start: number, end: number) => boolean;
    /** Wrong length to return (C3). */
    length?: (start: number, end: number) => number;
  } = {},
) {
  const bytes = Buffer.isBuffer(file) ? bufferFile(file) : file;
  const reads: { start: number; end: number; signal: AbortSignal }[] = [];
  /** Node streams behind every `web` / `readable` return (destroyed once closed). */
  const streams: Readable[] = [];
  const state = { inFlight: 0, maxInFlight: 0 };
  const source = {
    size: bytes.size,
    read: async (
      start: number,
      end: number,
      { signal }: { signal: AbortSignal },
    ) => {
      reads.push({ start, end, signal });
      state.inFlight++;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      try {
        if (delayMs > 0) {
          await sleep(delayMs);
        }
        if (fail?.(start, end)) {
          throw new Error(`read ${start}-${end} failed`);
        }
        const data = bytes.read(
          start,
          start + (length?.(start, end) ?? end - start),
        );
        switch (returns) {
          case "uint8array":
            return new Uint8Array(data);
          case "buffer":
            return data;
          case "web": {
            const readable = Readable.from([data]);
            streams.push(readable);
            return Readable.toWeb(readable) as ReadableStream<Uint8Array>;
          }
          case "readable": {
            const readable = Readable.from([data]);
            streams.push(readable);
            return readable;
          }
          case "foreign readable": {
            const readable = Readable.from([data]);
            streams.push(readable);
            return new ForeignReadable(readable) as unknown as Readable;
          }
        }
      } finally {
        state.inFlight--;
      }
    },
  };
  return {
    source,
    reads,
    streams,
    state,
    /** Bytes of every read so far. */
    bytesRead: () =>
      reads.reduce((sum, { start, end }) => sum + end - start, 0),
  };
}

/** Video frames (depacketized) and audio payloads a player sends, in order. */
export function captureSentMedia(player: RemoteMediaPlayer) {
  const video = player.video ? captureTrackRtp(player.video) : undefined;
  const audio = player.audio ? captureTrackRtp(player.audio) : undefined;
  const videoCodec = player.video?.codec?.mimeType.toLowerCase().includes("vp8")
    ? "VP8"
    : "MPEG4/ISO/AVC";
  return {
    video,
    audio,
    /** Depacketized video frames and audio payloads (hex) sent so far. */
    sent: () => ({
      video: splitFrames(video?.packets.map(({ packet }) => packet) ?? []).map(
        (frame) =>
          dePacketizeRtpPackets(videoCodec, frame).data.toString("hex"),
      ),
      audio: (audio?.packets ?? []).map(({ packet }) =>
        packet.payload.toString("hex"),
      ),
    }),
    /** Depacketized video frames since the `change`-th source change (0: from the start). */
    videoFramesSince: (change: number) =>
      splitFrames(
        change === 0
          ? (video?.packets.map(({ packet }) => packet) ?? [])
          : (video?.sinceChange(change) ?? []),
      ).map((frame) =>
        dePacketizeRtpPackets(videoCodec, frame).data.toString("hex"),
      ),
    dispose: () => {
      video?.dispose();
      audio?.dispose();
    },
  };
}

/** Plays `player` from the start to `ended` and returns what it sent (Act helper). */
export async function playToEnd(player: RemoteMediaPlayer, timeoutMs = 10_000) {
  const capture = captureSentMedia(player);
  try {
    const ended = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("playback did not end")),
        timeoutMs,
      );
      player.onEnded.subscribe(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    await player.play();
    await ended;
    return capture.sent();
  } finally {
    capture.dispose();
  }
}

/**
 * `process.memoryUsage().arrayBuffers` after a GC, relative to the value at
 * creation (Arrange / Assert helper of the memory tests).
 */
export async function trackArrayBuffers() {
  await forceGcAndSettle();
  const baseline = process.memoryUsage().arrayBuffers;
  let peak = 0;
  return {
    /** GC, then record the increase over the baseline. */
    sample: async () => {
      await forceGcAndSettle();
      const increase = process.memoryUsage().arrayBuffers - baseline;
      peak = Math.max(peak, increase);
      return increase;
    },
    peak: () => peak,
  };
}
