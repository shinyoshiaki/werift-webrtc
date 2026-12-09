import { existsSync } from "fs";
import {
  appendFile,
  type FileHandle,
  mkdtemp,
  open,
  readFile,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "fs/promises";
import {
  BufferSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MP4,
  Output,
  WEBM,
  WebMOutputFormat,
} from "mediabunny";
import { tmpdir } from "os";
import { join } from "path";

import {
  RTCPeerConnection,
  type RTCRtpCodecParameters,
  useOPUS,
} from "../../src";
import type { RtpPacket } from "../../src/imports/rtp";
import type { MediaStreamTrack } from "../../src/media/track";
import {
  DepacketizeCallback,
  JitterBufferCallback,
  MP4Callback,
  RtpSourceCallback,
  RtpTimeCallback,
  WebmCallback,
} from "../../src/nonstandard";
import { createFileMediaPlayer } from "../../src/nonstandard/userMedia";
import { PlaybackEngine } from "../../src/nonstandard/userMedia/playbackEngine";
import {
  SpooledFile,
  type SpoolFileSystem,
} from "../../src/nonstandard/userMedia/spooledFile";
import { createMp4WebmRegister, installPolyfill } from "../../src/polyfill";
import "../../src/polyfill";

export async function createAvMp4Buffer() {
  const outputs: Uint8Array[] = [];
  const done = createDeferred<void>();
  const mp4 = new MP4Callback([
    {
      kind: "audio",
      codec: "opus",
      clockRate: 48_000,
      trackNumber: 1,
    },
    {
      kind: "video",
      codec: "avc1",
      clockRate: 90_000,
      width: 640,
      height: 360,
      trackNumber: 2,
    },
  ]);

  mp4.pipe(async (output) => {
    if ("data" in output) {
      outputs.push(output.data);
    } else if ("eol" in output && output.eol) {
      done.resolve();
    }
  });

  const audioFrames = createOpusFrames();
  const videoFrames = createH264Frames();
  mp4.inputAudio({ frame: audioFrames[0] });
  mp4.inputVideo({ frame: videoFrames[0] });
  mp4.inputAudio({ frame: audioFrames[1] });
  mp4.inputVideo({ frame: videoFrames[1] });
  mp4.inputAudio({ frame: audioFrames[2] });
  mp4.inputVideo({ frame: videoFrames[2] });
  mp4.inputAudio({ eol: true });
  mp4.inputVideo({ eol: true });

  await done.promise;

  return Buffer.concat(outputs.map((output) => Buffer.from(output)));
}

export async function createOpusMp4Buffer() {
  const outputs: Uint8Array[] = [];
  const done = createDeferred<void>();
  const mp4 = new MP4Callback([
    {
      kind: "audio",
      codec: "opus",
      clockRate: 48_000,
      trackNumber: 1,
    },
  ]);

  mp4.pipe(async (output) => {
    if ("data" in output) {
      outputs.push(output.data);
    } else if ("eol" in output && output.eol) {
      done.resolve();
    }
  });

  const audioFrames = createOpusFrames();
  mp4.inputAudio({ frame: audioFrames[0] });
  mp4.inputAudio({ frame: audioFrames[1] });
  mp4.inputAudio({ frame: audioFrames[2] });
  mp4.inputAudio({ eol: true });

  await done.promise;

  return Buffer.concat(outputs.map((output) => Buffer.from(output)));
}

export async function createAvWebmBuffer() {
  return createWebmBuffer({
    videoCodec: "vp8",
    videoFrames: createVp8Frames(),
    videoDecoderConfig: {
      codec: "vp8",
      codedWidth: 640,
      codedHeight: 360,
    },
  });
}

export async function createVp9OpusWebmBuffer() {
  return createWebmBuffer({
    videoCodec: "vp9",
    videoFrames: createVp9Frames(),
    videoDecoderConfig: {
      codec: "vp09.00.10.08",
      codedWidth: 640,
      codedHeight: 360,
    },
  });
}

export async function createAv1OpusWebmBuffer() {
  return createWebmBuffer({
    videoCodec: "av1",
    videoFrames: createAv1Frames(),
    videoDecoderConfig: {
      codec: "av01.0.01M.08",
      codedWidth: 640,
      codedHeight: 360,
    },
  });
}

async function createWebmBuffer({
  videoCodec,
  videoFrames,
  videoDecoderConfig,
}: {
  videoCodec: "vp8" | "vp9" | "av1";
  videoFrames: ReturnType<typeof createFrame>[];
  videoDecoderConfig: {
    codec: string;
    codedWidth: number;
    codedHeight: number;
  };
}) {
  const audioSource = new EncodedAudioPacketSource("opus");
  const videoSource = new EncodedVideoPacketSource(videoCodec);
  const output = new Output({
    format: new WebMOutputFormat(),
    target: new BufferTarget(),
  });

  output.addAudioTrack(audioSource);
  output.addVideoTrack(videoSource);
  await output.start();

  const audioFrames = createOpusFrames();
  for (const frame of audioFrames) {
    await audioSource.add(
      new EncodedPacket(frame.data, "key", frame.time / 1_000, 0.02),
      {
        decoderConfig: {
          codec: "opus",
          numberOfChannels: 2,
          sampleRate: 48_000,
        },
      },
    );
  }
  for (const frame of videoFrames) {
    await videoSource.add(
      new EncodedPacket(
        frame.data,
        frame.isKeyframe ? "key" : "delta",
        frame.time / 1_000,
        0.033,
      ),
      {
        decoderConfig: videoDecoderConfig,
      },
    );
  }

  await output.finalize();
  return Buffer.from(output.target.buffer!);
}

export async function createOpusWebmBuffer() {
  const audioSource = new EncodedAudioPacketSource("opus");
  const output = new Output({
    format: new WebMOutputFormat(),
    target: new BufferTarget(),
  });

  output.addAudioTrack(audioSource);
  await output.start();

  const audioFrames = createOpusFrames();
  for (const frame of audioFrames) {
    await audioSource.add(
      new EncodedPacket(frame.data, "key", frame.time / 1_000, 0.02),
      {
        decoderConfig: {
          codec: "opus",
          numberOfChannels: 2,
          sampleRate: 48_000,
        },
      },
    );
  }

  await output.finalize();
  return Buffer.from(output.target.buffer!);
}

export async function createTempMediaFile(buffer: Buffer, extension: string) {
  const directory = await mkdtemp(join(tmpdir(), "werift-user-media-"));
  const path = join(directory, `fixture.${extension}`);
  await writeFile(path, buffer);

  return {
    path,
    cleanup: async () => {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export function collectFrames(track: MediaStreamTrack, count: number) {
  return new Promise<RtpPacket[][]>((resolve) => {
    const frames: RtpPacket[][] = [];
    let currentFrame: RtpPacket[] = [];

    const { unSubscribe } = track.onReceiveRtp.subscribe((rtp) => {
      currentFrame.push(rtp.clone());
      if (!rtp.header.marker) {
        return;
      }

      frames.push(currentFrame);
      currentFrame = [];
      if (frames.length >= count) {
        unSubscribe();
        resolve(frames);
      }
    });
  });
}

/**
 * Mimics RTCRtpSender applying an answer while file playback is running: the
 * first RTP packet of the track triggers a re-assignment of `track.codec`.
 */
export function reassignCodecOnFirstRtp(
  track: MediaStreamTrack,
  codec: RTCRtpCodecParameters,
) {
  const { unSubscribe } = track.onReceiveRtp.subscribe(() => {
    unSubscribe();
    track.codec = codec;
  });
}

export async function waitUntil(predicate: () => boolean, timeoutMs = 3_000) {
  const startedAt = performance.now();

  while (!predicate()) {
    if (performance.now() - startedAt > timeoutMs) {
      throw new Error("Condition timed out");
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

export function createH264Frames() {
  return [
    createFrame(
      Buffer.from(
        "000000016742e01fda01e0089f970110000003000100000300320f1831960000000168ce06e20000000165888421a0",
        "hex",
      ),
      true,
      0,
    ),
    createFrame(Buffer.from("00000001419a2211", "hex"), false, 33),
    createFrame(Buffer.from("00000001419a3344", "hex"), false, 66),
  ];
}

/** AV1 OBU with obu_has_size_field=1 (LEB128 size, body < 16384 bytes). */
function createAv1ObuWithSize(obuType: number, body: Buffer) {
  const size =
    body.length < 0x80
      ? [body.length]
      : [(body.length & 0x7f) | 0x80, body.length >> 7];
  return Buffer.concat([Buffer.from([(obuType << 3) | 0x02, ...size]), body]);
}

/** Temporal Delimiter + Sequence Header + 2000-byte OBU_FRAME (all size-fielded). */
export function createAv1TemporalUnitWithSequenceHeader() {
  return Buffer.concat([
    createAv1ObuWithSize(2, Buffer.alloc(0)),
    createAv1ObuWithSize(1, Buffer.alloc(10, 0x01)),
    createAv1ObuWithSize(6, Buffer.alloc(2_000, 0x66)),
  ]);
}

/** SPS / PPS / IDR NAL units (no start code) matching createH264Frames()[0]. */
export const h264TestNalUnits = {
  sps: Buffer.from(
    "6742e01fda01e0089f970110000003000100000300320f183196",
    "hex",
  ),
  pps: Buffer.from("68ce06e2", "hex"),
  idr: Buffer.from("65888421a0", "hex"),
};

/** avcC (4-byte NAL length) carrying {@link h264TestNalUnits} SPS/PPS. */
export function createH264DecoderDescription() {
  const { sps, pps } = h264TestNalUnits;
  const withLength = (nal: Buffer) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(nal.length);
    return [length, nal];
  };
  return Buffer.concat([
    Buffer.from([0x01, sps[1], sps[2], sps[3], 0xff, 0xe1]),
    ...withLength(sps),
    Buffer.from([0x01]),
    ...withLength(pps),
  ]);
}

/** 4-byte length-prefixed (AVCC) sample from NAL units. */
export function toAvccSample(...nalUnits: Buffer[]) {
  return Buffer.concat(
    nalUnits.flatMap((nal) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(nal.length);
      return [length, nal];
    }),
  );
}

export function createOpusFrames() {
  return [
    createFrame(Buffer.from([0xf8, 0xff, 0xfe, 0x01]), true, 0),
    createFrame(Buffer.from([0xf8, 0xff, 0xfe, 0x02]), true, 20),
    createFrame(Buffer.from([0xf8, 0xff, 0xfe, 0x03]), true, 40),
  ];
}

export function createVp8Frames() {
  return [
    createFrame(
      Buffer.from([
        0x10, 0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x02, 0x00, 0x02, 0x00,
      ]),
      true,
      0,
    ),
    createFrame(Buffer.from([0x10, 0x11, 0x00, 0x00]), false, 33),
    createFrame(Buffer.from([0x10, 0x12, 0x00, 0x00]), false, 66),
  ];
}

/**
 * VP8 frame body (no RTP descriptor) wrapped as an EncodedPacket for
 * packetizer tests. First byte carries the payload header P bit
 * (P=0 keyframe, P=1 delta).
 */
export function createVp8EncodedPacket({
  length = 1_500,
  type = "key",
  timestamp = 0,
}: {
  length?: number;
  type?: "key" | "delta";
  timestamp?: number;
} = {}) {
  const frame = Buffer.alloc(length, 0x7b);
  frame[0] = type === "key" ? 0x10 : 0x11;
  return { frame, packet: new EncodedPacket(frame, type, timestamp, 1 / 30) };
}

export function createVp9Frames() {
  return [
    createFrame(Buffer.alloc(1_500, 0x7b), true, 0),
    createFrame(Buffer.alloc(24, 0x2a), false, 33),
    createFrame(Buffer.alloc(24, 0x3b), false, 66),
  ];
}

export function createAv1Frames() {
  return [
    createFrame(
      Buffer.concat([Buffer.from([0x30]), Buffer.alloc(1_500, 0x55)]),
      true,
      0,
    ),
    createFrame(Buffer.from([0x32, 0xaa, 0xbb, 0xcc]), false, 33),
    createFrame(Buffer.from([0x32, 0xdd, 0xee, 0xff]), false, 66),
  ];
}

function createFrame(data: Buffer, isKeyframe: boolean, time: number) {
  return { data, isKeyframe, time };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });

  return { promise, resolve, reject };
}

export function getUserMediaE2EAssetPath(
  name: "h264-opus.mp4" | "vp8-opus.webm",
) {
  return join(process.cwd(), "tests/data/nonstandard/userMedia-e2e", name);
}

export async function extractVideoKeyframes(path: string) {
  const input = new Input({
    source: new BufferSource(await readFile(path)),
    formats: [MP4, WEBM],
  });

  try {
    if (!(await input.canRead())) {
      throw new Error(`Unable to parse media asset at ${path}`);
    }

    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      throw new Error(`No video track found in ${path}`);
    }

    const packetSink = new EncodedPacketSink(videoTrack);
    const keyframes: Buffer[] = [];

    for await (const packet of packetSink.packets(undefined, undefined, {
      verifyKeyPackets: true,
    })) {
      if (packet.type === "key") {
        keyframes.push(Buffer.from(packet.data));
      }
    }

    if (keyframes.length === 0) {
      throw new Error(`No keyframes found in ${path}`);
    }

    return keyframes;
  } finally {
    input.dispose();
  }
}

export async function roundTripMediaAsset({
  sourcePath,
  videoCodec,
  recordingFormat,
}: {
  sourcePath: string;
  videoCodec: RTCRtpCodecParameters;
  recordingFormat: "mp4" | "webm";
}) {
  const sender = new RTCPeerConnection({
    codecs: {
      audio: [useOPUS()],
      video: [videoCodec],
    },
  });
  const receiver = new RTCPeerConnection({
    codecs: {
      audio: [useOPUS()],
      video: [videoCodec],
    },
  });
  const outputDirectory = await mkdtemp(
    join(tmpdir(), "werift-user-media-e2e-"),
  );
  const outputPath = join(outputDirectory, `recorded.${recordingFormat}`);
  let keepOutput = false;

  const uninstall = installPolyfill({
    mediaRegister: [createMp4WebmRegister({ path: sourcePath, loop: true })],
  });
  try {
    exchangeIceCandidates(sender, receiver);
    const remoteTracksPromise = waitForRemoteTracks(receiver);
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: true,
    });
    const audio = stream.getAudioTracks()[0];
    const video = stream.getVideoTracks()[0];

    if (!audio || !video) {
      uninstall();
      throw new Error(`Expected audio and video tracks in ${sourcePath}`);
    }

    sender.addTrack(audio);
    sender.addTrack(video);

    await exchangeOfferAnswer(sender, receiver);
    await Promise.all([
      waitForPeerConnected(sender),
      waitForPeerConnected(receiver),
    ]);

    const remoteTracks = await remoteTracksPromise;
    const recording = await createTrackRecorder({
      ...remoteTracks,
      path: outputPath,
      recordingFormat,
    });

    try {
      // 実行: polyfill getUserMedia で再生を開始した asset を対向 peer で録画する。
      await waitUntil(() => recording.videoPackets.length > 0, 10_000);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    } finally {
      audio.stop();
      video.stop();
      await recording.stop();
    }

    keepOutput = true;
    return {
      outputPath,
      recordedVideoPacketCount: recording.videoPackets.length,
      recordedAudioPacketCount: recording.audioPackets.length,
      cleanup: async () => {
        await rm(outputDirectory, { recursive: true, force: true });
      },
    };
  } finally {
    uninstall();
    await Promise.allSettled([sender.close(), receiver.close()]);
    if (!keepOutput) {
      await rm(outputDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }
}

function exchangeIceCandidates(pc1: RTCPeerConnection, pc2: RTCPeerConnection) {
  const pipe = (localPc: RTCPeerConnection, remotePc: RTCPeerConnection) => {
    localPc.onIceCandidate.subscribe((candidate) => {
      if (!candidate) {
        return;
      }
      remotePc.addIceCandidate(candidate).catch((error) => {
        if ((error as Error).message !== "The remote description was null") {
          throw error;
        }
      });
    });
  };

  pipe(pc1, pc2);
  pipe(pc2, pc1);
}

async function exchangeOfferAnswer(
  caller: RTCPeerConnection,
  callee: RTCPeerConnection,
) {
  await caller.setLocalDescription(await caller.createOffer());
  await callee.setRemoteDescription(caller.localDescription!);
  const answer = await callee.createAnswer();
  await caller.setRemoteDescription(answer);
  await callee.setLocalDescription(answer);
}

async function waitForPeerConnected(pc: RTCPeerConnection) {
  if (pc.connectionState === "connected") {
    return;
  }
  await pc.connectionStateChange.watch(
    (state) => state === "connected",
    10_000,
  );
}

function waitForRemoteTracks(pc: RTCPeerConnection) {
  return new Promise<{ audio: MediaStreamTrack; video: MediaStreamTrack }>(
    (resolve) => {
      const tracks: Partial<Record<"audio" | "video", MediaStreamTrack>> = {};

      const resolveIfReady = () => {
        if (tracks.audio && tracks.video) {
          resolve({
            audio: tracks.audio,
            video: tracks.video,
          });
        }
      };

      pc.onRemoteTransceiverAdded.subscribe((transceiver) => {
        transceiver.onTrack.subscribe((track) => {
          tracks[track.kind] = track;
          resolveIfReady();
        });
      });
    },
  );
}

async function createTrackRecorder({
  audio,
  video,
  path,
  recordingFormat,
}: {
  audio: MediaStreamTrack;
  video: MediaStreamTrack;
  path: string;
  recordingFormat: "mp4" | "webm";
}) {
  await unlink(path).catch(() => undefined);

  const audioSource = new RtpSourceCallback();
  const videoSource = new RtpSourceCallback();
  const audioPackets: RtpPacket[] = [];
  const videoPackets: RtpPacket[] = [];
  const finished = createDeferred<void>();

  const audioSubscription = audio.onReceiveRtp.subscribe((rtp) => {
    const cloned = rtp.clone();
    audioPackets.push(cloned);
    audioSource.input(cloned);
  });
  const videoSubscription = video.onReceiveRtp.subscribe((rtp) => {
    const cloned = rtp.clone();
    videoPackets.push(cloned);
    videoSource.input(cloned);
  });

  if (recordingFormat === "mp4") {
    const mp4 = new MP4Callback([
      {
        kind: "audio",
        codec: "opus",
        clockRate: 48_000,
        trackNumber: 1,
      },
      {
        kind: "video",
        codec: "avc1",
        clockRate: 90_000,
        width: 160,
        height: 120,
        trackNumber: 2,
      },
    ]);

    mp4.pipe(async (output) => {
      if ("data" in output) {
        await appendFile(path, output.data);
        return;
      }
      if ("eol" in output && output.eol) {
        finished.resolve();
      }
    });

    const audioTime = new RtpTimeCallback(48_000);
    const audioDepacketizer = new DepacketizeCallback("opus");
    audioSource.pipe(audioTime.input);
    audioTime.pipe(audioDepacketizer.input);
    audioDepacketizer.pipe(mp4.inputAudio);

    const videoJitterBuffer = new JitterBufferCallback(90_000);
    const videoTime = new RtpTimeCallback(90_000);
    const videoDepacketizer = new DepacketizeCallback("MPEG4/ISO/AVC", {
      isFinalPacketInSequence: (header) => header.marker,
    });
    videoSource.pipe(videoJitterBuffer.input);
    videoJitterBuffer.pipe(videoTime.input);
    videoTime.pipe(videoDepacketizer.input);
    videoDepacketizer.pipe(mp4.inputVideo);
  } else {
    const webm = new WebmCallback(
      [
        {
          kind: "audio",
          codec: "OPUS",
          clockRate: 48_000,
          trackNumber: 1,
        },
        {
          kind: "video",
          codec: "VP8",
          clockRate: 90_000,
          width: 160,
          height: 120,
          trackNumber: 2,
        },
      ],
      { duration: 10_000 },
    );

    webm.pipe(async (output) => {
      if (output.saveToFile) {
        await appendFile(path, output.saveToFile);
      }
      if (output.eol) {
        finished.resolve();
      }
    });

    const audioTime = new RtpTimeCallback(48_000);
    const audioDepacketizer = new DepacketizeCallback("opus");
    audioSource.pipe(audioTime.input);
    audioTime.pipe(audioDepacketizer.input);
    audioDepacketizer.pipe(webm.inputAudio);

    const videoJitterBuffer = new JitterBufferCallback(90_000);
    const videoTime = new RtpTimeCallback(90_000);
    const videoDepacketizer = new DepacketizeCallback("VP8", {
      isFinalPacketInSequence: (header) => header.marker,
    });
    videoSource.pipe(videoJitterBuffer.input);
    videoJitterBuffer.pipe(videoTime.input);
    videoTime.pipe(videoDepacketizer.input);
    videoDepacketizer.pipe(webm.inputVideo);
  }

  return {
    audioPackets,
    videoPackets,
    stop: async () => {
      audioSource.stop();
      videoSource.stop();
      await finished.promise;
      audioSubscription.unSubscribe();
      videoSubscription.unSubscribe();
    },
  };
}

/** The polyfill installed with one mp4/webm register. */
export function arrangeMp4WebmRegister(
  options: Parameters<typeof createMp4WebmRegister>[0],
) {
  const register = createMp4WebmRegister(options);
  const uninstall = installPolyfill({ mediaRegister: [register] });
  const acquired: MediaStreamTrack[] = [];
  let uninstalled = false;
  return {
    register,
    acquire: async (constraints: { audio?: boolean; video?: boolean }) => {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const tracks = stream.getTracks() as MediaStreamTrack[];
      acquired.push(...tracks);
      return {
        audio: tracks.find(({ kind }) => kind === "audio"),
        video: tracks.find(({ kind }) => kind === "video"),
      };
    },
    cleanup: () => {
      for (const track of acquired.splice(0)) {
        track.stop();
      }
      if (!uninstalled) {
        uninstalled = true;
        uninstall();
      }
      // uninstall only stops the register: close a spooled stream's file now, not at GC
      register.dispose();
    },
  };
}

/** Holds the next mediabunny `Input` open until `release()`. */
export function holdNextInputOpen() {
  const original = Input.prototype.canRead;
  let markReached!: () => void;
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = vi
    .spyOn(Input.prototype, "canRead")
    .mockImplementationOnce(async function (this: Input) {
      markReached();
      await released;
      return original.call(this);
    });
  return { reached, release, restore: () => spy.mockRestore() };
}

/** Runs `interrupt` at the first `halt()` / `launch()` of the next source switch. */
export function interruptAtNextSwitch(interrupt: () => void) {
  const originalLaunch = PlaybackEngine.prototype.launch;
  const originalHalt = PlaybackEngine.prototype.halt;
  let called = false;
  const fire = () => {
    if (!called) {
      called = true;
      interrupt();
    }
  };
  const launch = vi
    .spyOn(PlaybackEngine.prototype, "launch")
    .mockImplementationOnce(function (
      this: PlaybackEngine,
      position: number | undefined,
    ) {
      const run = originalLaunch.call(this, position);
      fire();
      return run;
    });
  const halt = vi
    .spyOn(PlaybackEngine.prototype, "halt")
    .mockImplementationOnce(function (this: PlaybackEngine) {
      const halted = originalHalt.call(this);
      fire();
      return halted;
    });
  return {
    called: () => called,
    restore: () => {
      launch.mockRestore();
      halt.mockRestore();
    },
  };
}

/**
 * Every {@link SpooledFile} opened by a player, and reads of one already
 * released (Arrange / Assert helper; restore() in finally).
 */
export function trackSpooledFiles() {
  const files = new Set<SpooledFile>();
  const readsAfterRelease: number[] = [];
  const originalToRangeSource = SpooledFile.prototype.toRangeSource;
  const toRangeSource = vi
    .spyOn(SpooledFile.prototype, "toRangeSource")
    .mockImplementation(function (this: SpooledFile) {
      files.add(this);
      return originalToRangeSource.call(this);
    });
  const originalRead = SpooledFile.prototype.read;
  const read = vi
    .spyOn(SpooledFile.prototype, "read")
    .mockImplementation(function (this: SpooledFile, start, end) {
      if (this.referenceCount === 0) {
        readsAfterRelease.push(start);
      }
      return originalRead.call(this, start, end);
    });
  return {
    files,
    readsAfterRelease,
    /** Files that still hold a reference. */
    open: () => [...files].filter((file) => file.referenceCount > 0),
    restore: () => {
      toRangeSource.mockRestore();
      read.mockRestore();
    },
  };
}

/** The `FileHandle` class of `fs/promises` (not exported by Node). */
async function fileHandlePrototype(): Promise<FileHandle> {
  const dir = await mkdtemp(join(tmpdir(), "werift-handle-"));
  const handle = await open(join(dir, "probe"), "w");
  await handle.close();
  await rm(dir, { recursive: true, force: true });
  return Object.getPrototypeOf(handle);
}

/**
 * Every `FileHandle` written to while installed (the spooled temporary files)
 * and the bytes read through file handles (Arrange / Assert helper).
 */
export async function trackFileHandles() {
  const prototype = await fileHandlePrototype();
  const written = new Set<FileHandle>();
  const state = { bytesRead: 0 };
  const originalWrite = prototype.write;
  const write = vi.spyOn(prototype, "write").mockImplementation(function (
    this: FileHandle,
    ...args: unknown[]
  ) {
    written.add(this);
    return (originalWrite as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof prototype.write);
  const originalRead = prototype.read;
  const read = vi.spyOn(prototype, "read").mockImplementation(async function (
    this: FileHandle,
    ...args: unknown[]
  ) {
    const result = await (
      originalRead as (...a: unknown[]) => Promise<{ bytesRead: number }>
    ).apply(this, args);
    state.bytesRead += result.bytesRead;
    return result;
  } as typeof prototype.read);
  return {
    written,
    state,
    /** Written handles that are still open. */
    open: () => [...written].filter((handle) => handle.fd !== -1),
    restore: () => {
      write.mockRestore();
      read.mockRestore();
    },
  };
}

/** A file system for spoolStream that records the temporary directory and every write (Arrange helper). */
export function recordingFileSystem(
  overrides: Partial<SpoolFileSystem> & {
    onWrite?: (index: number) => void;
    failWrite?: (index: number) => boolean;
  } = {},
) {
  const record = {
    directory: undefined as string | undefined,
    handles: [] as Awaited<ReturnType<typeof open>>[],
    writes: [] as { directoryExists: boolean }[],
  };
  const fileSystem: SpoolFileSystem = {
    mkdtemp: async (prefix) => {
      record.directory = await (overrides.mkdtemp ?? mkdtemp)(prefix);
      return record.directory;
    },
    open: async (path, flags) => {
      const handle = await (overrides.open ?? open)(path, flags);
      record.handles.push(handle);
      const write = handle.write.bind(handle) as (
        ...args: unknown[]
      ) => Promise<{ bytesWritten: number }>;
      // テスト用に書き込みを観測・失敗させる (src のシームは fileSystem)。
      handle.write = (async (...args: unknown[]) => {
        const index = record.writes.length;
        record.writes.push({
          directoryExists: existsSync(record.directory!),
        });
        overrides.onWrite?.(index);
        if (overrides.failWrite?.(index)) {
          throw Object.assign(new Error("no space left on device"), {
            code: "ENOSPC",
          });
        }
        return write(...args);
      }) as typeof handle.write;
      return handle;
    },
    unlink: overrides.unlink ?? unlink,
    rmdir: overrides.rmdir ?? rmdir,
  };
  return { fileSystem, record };
}
