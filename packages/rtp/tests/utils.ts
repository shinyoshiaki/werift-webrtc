import { spawn, spawnSync } from "child_process";
import { createSocket } from "dgram";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { open as openFile } from "fs/promises";
import { BufferSource, Input, MP4, OGG } from "mediabunny";
import { tmpdir } from "os";
import { join } from "path";

import { Vp8RtpPayload } from "../src/codec/vp8";
import {
  type CodecFrame,
  DepacketizeCallback,
  type LipSyncOptions,
  LipsyncCallback,
  MP4Callback,
  OggCallback,
  type OggOption,
  type OggOutput,
  type OggTrack,
  saveToFileSystem,
  type Track,
  WebmCallback,
  type WebmOutput,
  type WebmTrack,
} from "../src/extra";
import { vintDecode } from "../src/extra/container/webm/ebml/ebml";
import type { Mp4Output } from "../src/extra/processor/mp4";
import { RtcpRrPacket } from "../src/rtcp/rr";
import { RtcpSenderInfo, RtcpSrPacket } from "../src/rtcp/sr";
import {
  RtpMediaClock,
  type RtpMediaClockOptions,
  type RtpMediaClockTick,
  RtpMediaPacer,
  type RtpMediaPacerOptions,
  type RtpMediaPacerTick,
} from "../src/rtp/mediaClock";
import { RtpHeader, RtpPacket } from "../src/rtp/rtp";
import {
  ProtectionProfileAeadAes128Gcm,
  ProtectionProfileAes128CmHmacSha1_80,
  type SrtpProfile,
} from "../src/srtp/const";
import { Context, type SrtpSsrcState } from "../src/srtp/context/context";
import { SrtcpContext } from "../src/srtp/context/srtcp";
import { SrtpContext } from "../src/srtp/context/srtp";
import type { Transport } from "../src/transport";

export function load(name: string) {
  const base = __dirname;
  const data = readFileSync(`${base}/data/` + name);
  return data;
}

/**
 * Decode committed RTP payload vectors from tools/generateVectors:
 * repeated [u16be length][payload] records.
 */
export function loadPayloadVector(name: string): Buffer[] {
  const path = join(__dirname, "data", name);
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch {
    return [];
  }
  const out: Buffer[] = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const len = buf.readUInt16BE(offset);
    offset += 2;
    if (offset + len > buf.length) {
      throw new Error(
        `vector ${name}: truncated payload at offset ${offset}, len ${len}`,
      );
    }
    out.push(buf.subarray(offset, offset + len));
    offset += len;
  }
  return out;
}

export function createMockTransportPair(): [Transport, Transport] {
  class Mock implements Transport {
    onData!: (buf: Buffer) => void;
    target!: Mock;

    send(buf: Buffer) {
      this.target.onData(buf);
    }
    close() {}
  }

  const a = new Mock();
  const b = new Mock();
  a.target = b;
  b.target = a;

  return [a, b];
}

export async function collectMp4Buffer(
  tracks: Track[],
  act: (mp4: MP4Callback) => void | Promise<void>,
) {
  const outputs = await collectMp4Outputs(tracks, act);
  return mp4OutputsToBuffer(outputs);
}

export function mp4OutputsToBuffer(outputs: Mp4Output[]) {
  const chunks = outputs
    .filter((output): output is Extract<Mp4Output, { data: Uint8Array }> => {
      return "data" in output;
    })
    .map((output) => output.data);

  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

export async function collectMp4Outputs(
  tracks: Track[],
  act: (mp4: MP4Callback) => void | Promise<void>,
  options: {
    callbackDelay?: number;
  } = {},
) {
  const outputs: Mp4Output[] = [];
  const mp4 = new MP4Callback(tracks);

  let resolveDone!: () => void;
  let rejectDone!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  mp4.pipe(async (output) => {
    if (options.callbackDelay) {
      await sleep(options.callbackDelay);
    }
    outputs.push(output);
    if ("eol" in output && output.eol) {
      resolveDone();
    }
  });

  try {
    await act(mp4);
    await withTimeout(done, 5_000);
  } catch (error) {
    rejectDone(error as Error);
    throw error;
  }

  return outputs;
}

export type Mp4TestFrame = {
  data: Buffer;
  isKeyframe: boolean;
  time: number;
};

export function createFrame(
  data: Buffer,
  isKeyframe: boolean,
  time: number,
): Mp4TestFrame {
  return { data, isKeyframe, time };
}

export function createAudioFrames() {
  return [
    createFrame(Buffer.from([0xf8, 0xff, 0xfe, 0x01]), true, 0),
    createFrame(Buffer.from([0xf8, 0xff, 0xfe, 0x02]), true, 20),
    createFrame(Buffer.from([0xf8, 0xff, 0xfe, 0x03]), true, 40),
  ];
}

/** Baseline H.264 SPS (1920x1080, SAR 1:1) */
export const avcTestSps =
  "000000016742001eda01e0089f970110000003000100000300320f183196";
/** PPS paired with {@link avcTestSps} */
export const avcTestPps = "0000000168ce06e2";
/** IDR slice without parameter sets */
export const avcTestIdrSlice = "0000000165888421a0";

/**
 * Build an avcC record (ISO/IEC 14496-15 §5.3.3.1) from raw SPS/PPS NAL units
 * (no start code / length prefix).
 */
export function createAvcDecoderConfigurationRecord({
  sps,
  pps,
  naluLengthSize = 4,
}: {
  sps: Buffer[];
  pps: Buffer[];
  naluLengthSize?: 1 | 2 | 4;
}): Buffer {
  const withLength = (nal: Buffer) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(nal.length);
    return [length, nal];
  };
  return Buffer.concat([
    Buffer.from([0x01, sps[0][1], sps[0][2], sps[0][3]]),
    Buffer.from([0xfc | (naluLengthSize - 1), 0xe0 | sps.length]),
    ...sps.flatMap(withLength),
    Buffer.from([pps.length]),
    ...pps.flatMap(withLength),
  ]);
}

/**
 * SPS/PPS + IDR keyframe followed by two delta frames.
 * `timeOffset` shifts every frame time (ms).
 */
export function createVideoFrames(timeOffset = 0) {
  return [
    createFrame(
      Buffer.from(avcTestSps + avcTestPps + avcTestIdrSlice, "hex"),
      true,
      timeOffset,
    ),
    createFrame(Buffer.from("00000001419a2211", "hex"), false, timeOffset + 33),
    createFrame(Buffer.from("00000001419a3344", "hex"), false, timeOffset + 66),
  ];
}

export function createAvcKeyframeWithoutParameterSets(time: number) {
  return createFrame(Buffer.from(avcTestIdrSlice, "hex"), true, time);
}

export function createAvcKeyframeWithTruncatedSps(time: number) {
  return createFrame(
    Buffer.from("000000016742" + avcTestPps + avcTestIdrSlice, "hex"),
    true,
    time,
  );
}

export function createVideoTrack(
  dimensions: Pick<Track, "width" | "height"> = {},
  trackNumber = 1,
): Track {
  return {
    ...dimensions,
    kind: "video",
    codec: "avc1",
    clockRate: 90_000,
    trackNumber,
  };
}

export function createAudioTrack(trackNumber = 1): Track {
  return {
    kind: "audio",
    codec: "opus",
    clockRate: 48_000,
    trackNumber,
  };
}

const h264NaluType = { idr: 5, sps: 7, pps: 8, aud: 9 } as const;

/**
 * Loads an H.264 Annex B fixture generated by `tests/data/h264/generate.sh`
 * and splits it into access units (one frame each) at every AUD NAL.
 */
export function loadH264AccessUnits(name: string, fps = 30): Mp4TestFrame[] {
  const accessUnits: Buffer[][] = [];
  for (const nalu of splitAnnexBNalUnits(load(`h264/${name}`))) {
    if ((nalu[0] & 0x1f) === h264NaluType.aud || accessUnits.length === 0) {
      accessUnits.push([]);
    }
    accessUnits.at(-1)!.push(nalu);
  }

  return accessUnits.map((nalUnits, i) =>
    createFrame(
      joinAnnexBNalUnits(nalUnits),
      nalUnits.some((nalu) => (nalu[0] & 0x1f) === h264NaluType.idr),
      (i * 1000) / fps,
    ),
  );
}

/** Returns a copy of the frame without SPS / PPS NAL units. */
export function stripH264ParameterSets(frame: Mp4TestFrame): Mp4TestFrame {
  const nalUnits = splitAnnexBNalUnits(frame.data).filter((nalu) => {
    const type = nalu[0] & 0x1f;
    return type !== h264NaluType.sps && type !== h264NaluType.pps;
  });
  return { ...frame, data: joinAnnexBNalUnits(nalUnits) };
}

/** Returns a copy of the frame whose SPS NAL unit is cut to `length` bytes. */
export function truncateH264Sps(
  frame: Mp4TestFrame,
  length: number,
): Mp4TestFrame {
  const nalUnits = splitAnnexBNalUnits(frame.data).map((nalu) =>
    (nalu[0] & 0x1f) === h264NaluType.sps ? nalu.subarray(0, length) : nalu,
  );
  return { ...frame, data: joinAnnexBNalUnits(nalUnits) };
}

function splitAnnexBNalUnits(data: Buffer) {
  const starts: { codeStart: number; payloadStart: number }[] = [];
  for (let i = 0; i + 2 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      const codeStart = i > 0 && data[i - 1] === 0 ? i - 1 : i;
      starts.push({ codeStart, payloadStart: i + 3 });
      i += 2;
    }
  }
  return starts.map(({ payloadStart }, i) =>
    data.subarray(payloadStart, starts[i + 1]?.codeStart ?? data.length),
  );
}

function joinAnnexBNalUnits(nalUnits: Buffer[]) {
  const startCode = Buffer.from([0, 0, 0, 1]);
  return Buffer.concat(nalUnits.flatMap((nalu) => [startCode, nalu]));
}

/**
 * Feeds the frames to an MP4Callback (video, then optional audio frames
 * interleaved by index), sends EOL on every track and collects the outputs.
 */
export function muxMp4Frames(
  tracks: Track[],
  videoFrames: Mp4TestFrame[],
  audioFrames: Mp4TestFrame[] = [],
) {
  return collectMp4Outputs(tracks, (mp4) => {
    for (let i = 0; i < Math.max(videoFrames.length, audioFrames.length); i++) {
      if (videoFrames[i]) {
        mp4.inputVideo({ frame: videoFrames[i] });
      }
      if (audioFrames[i]) {
        mp4.inputAudio({ frame: audioFrames[i] });
      }
    }
    if (audioFrames.length > 0) {
      mp4.inputAudio({ eol: true });
    }
    mp4.inputVideo({ eol: true });
  });
}

export type FfprobeVideoResult = {
  profile: string;
  width: number;
  height: number;
  sampleAspectRatio: string;
  displayAspectRatio: string;
  decodedFrames: number;
  /** stderr of ffprobe at `-v error`; empty when decoding had no errors */
  errors: string;
};

export function isFfprobeAvailable() {
  return spawnSync("ffprobe", ["-version"]).status === 0;
}

/**
 * Decodes every frame of the first video stream with ffprobe
 * and returns the stream parameters seen by FFmpeg.
 */
export function probeMp4Video(buffer: Buffer): FfprobeVideoResult {
  const dir = mkdtempSync(join(tmpdir(), "werift-rtp-mp4-"));
  try {
    const path = join(dir, "output.mp4");
    writeFileSync(path, buffer);
    const result = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-count_frames",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=profile,width,height,sample_aspect_ratio,display_aspect_ratio,nb_read_frames",
        "-of",
        "json",
        path,
      ],
      { encoding: "utf8" },
    );
    if (result.status !== 0) {
      throw new Error(`ffprobe failed: ${result.stderr}`);
    }
    const [stream] = JSON.parse(result.stdout).streams;
    return {
      profile: stream.profile,
      width: stream.width,
      height: stream.height,
      sampleAspectRatio: stream.sample_aspect_ratio,
      displayAspectRatio: stream.display_aspect_ratio,
      decodedFrames: Number(stream.nb_read_frames),
      errors: result.stderr,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function createMp4Input(buffer: Buffer) {
  return new Input({
    source: new BufferSource(buffer),
    formats: [MP4],
  });
}

export type ParsedOggPage = {
  headerType: number;
  granulePosition: bigint;
  serialNumber: number;
  pageSequence: number;
  checksum: number;
  segmentTable: number[];
  data: Buffer;
  /** whole page with the checksum field zeroed, for CRC recomputation */
  crcInput: Buffer;
};

/** Parses every Ogg page header field, independent of the OggParser under test. */
export function parseOggPages(buffer: Buffer): ParsedOggPage[] {
  const pages: ParsedOggPage[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (buffer.subarray(offset, offset + 4).toString("ascii") !== "OggS") {
      throw new Error(`no OggS at ${offset}`);
    }
    const segments = buffer.readUInt8(offset + 26);
    const segmentTable = [
      ...buffer.subarray(offset + 27, offset + 27 + segments),
    ];
    const headerLength = 27 + segments;
    const dataLength = segmentTable.reduce((a, b) => a + b, 0);
    const raw = buffer.subarray(offset, offset + headerLength + dataLength);
    const crcInput = Buffer.from(raw);
    crcInput.writeUInt32LE(0, 22);
    pages.push({
      headerType: raw.readUInt8(5),
      granulePosition: raw.readBigInt64LE(6),
      serialNumber: raw.readUInt32LE(14),
      pageSequence: raw.readUInt32LE(18),
      checksum: raw.readUInt32LE(22),
      segmentTable,
      data: raw.subarray(headerLength),
      crcInput,
    });
    offset += raw.length;
  }
  return pages;
}

/** Reassembles packets from lacing values, following continued pages. */
export function oggPagesToPackets(pages: ParsedOggPage[]) {
  const packets: Buffer[] = [];
  let pending: Buffer[] = [];
  for (const page of pages) {
    let offset = 0;
    for (const size of page.segmentTable) {
      pending.push(page.data.subarray(offset, offset + size));
      offset += size;
      if (size < 255) {
        packets.push(Buffer.concat(pending));
        pending = [];
      }
    }
  }
  return packets;
}

export function oggOutputsToBuffer(outputs: OggOutput[]) {
  return Buffer.concat(
    outputs.flatMap((output) => (output.saveToFile ? [output.saveToFile] : [])),
  );
}

export async function collectOggOutputs(
  act: (ogg: OggCallback) => void | Promise<void>,
  { track = {}, options = {} }: { track?: OggTrack; options?: OggOption } = {},
) {
  const outputs: OggOutput[] = [];
  const ogg = new OggCallback(track, { serialNumber: 0x1234abcd, ...options });

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  ogg.pipe(async (output) => {
    outputs.push(output);
    if (output.eol) {
      resolveDone();
    }
  });

  await act(ogg);
  await withTimeout(done, 5_000);
  return outputs;
}

/** 20 ms CELT fullband stereo packets (TOC 0xfc) at the given times (ms). */
export function createOpusFramesAt(times: number[], payloadSize = 3) {
  return times.map((time, i) =>
    createFrame(
      Buffer.concat([Buffer.from([0xfc]), Buffer.alloc(payloadSize, i & 0xff)]),
      true,
      time,
    ),
  );
}

export function createOggInput(buffer: Buffer) {
  return new Input({
    source: new BufferSource(buffer),
    formats: [OGG],
  });
}

export function isFfmpegOpusAvailable() {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], {
    encoding: "utf8",
  });
  return (
    result.status === 0 && /libopus/.test(result.stdout) && isFfprobeAvailable()
  );
}

/** Encodes a sine tone with ffmpeg/libopus and returns the Ogg file. */
export function encodeOggOpusWithFfmpeg(seconds: number, channels = 2) {
  const result = spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:duration=${seconds}`,
      "-ac",
      String(channels),
      "-c:a",
      "libopus",
      "-frame_duration",
      "20",
      "-f",
      "ogg",
      "pipe:1",
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed: ${result.stderr}`);
  }
  return result.stdout as Buffer;
}

export type FfprobeAudioResult = {
  codecName: string;
  channels: number;
  sampleRate: number;
  /** seconds */
  duration: number;
  /** stderr of a full ffmpeg decode at `-v error`; empty when it had no errors */
  decodeErrors: string;
  /** samples per channel actually produced by a full ffmpeg decode */
  decodedSamples: number;
};

/** Probes the first audio stream with ffprobe and fully decodes it with ffmpeg. */
export function probeOggAudio(buffer: Buffer): FfprobeAudioResult {
  const dir = mkdtempSync(join(tmpdir(), "werift-rtp-ogg-"));
  try {
    const path = join(dir, "output.ogg");
    writeFileSync(path, buffer);
    const probe = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=codec_name,channels,sample_rate:format=duration",
        "-of",
        "json",
        path,
      ],
      { encoding: "utf8" },
    );
    if (probe.status !== 0) {
      throw new Error(`ffprobe failed: ${probe.stderr}`);
    }
    const json = JSON.parse(probe.stdout);
    const [stream] = json.streams;
    const decode = spawnSync(
      "ffmpeg",
      ["-v", "error", "-i", path, "-f", "s16le", "-c:a", "pcm_s16le", "pipe:1"],
      { maxBuffer: 256 * 1024 * 1024 },
    );
    const channels = Number(stream.channels);
    return {
      codecName: stream.codec_name,
      channels: Number(stream.channels),
      sampleRate: Number(stream.sample_rate),
      duration: Number(json.format.duration),
      decodeErrors: decode.stderr.toString(),
      decodedSamples: decode.stdout.length / 2 / channels,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTimeout<T>(promise: Promise<T>, timeout: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`timed out after ${timeout}ms`));
        }, timeout);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function sleep(timeout: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, timeout);
  });
}

/**
 * Virtual monotonic clock + scheduler for deterministic `RtpMediaClock` tests.
 *
 * - `advance(ms)`: moves time forward and fires due timers in deadline order.
 * - `block(ms)`: moves time forward without firing timers (stalled event loop).
 * - `callbackLatency`: every timer fires this many ms after its due time.
 */
export function createManualMediaClockHarness(
  options: { startTime?: number; callbackLatency?: number } = {},
) {
  const callbackLatency = options.callbackLatency ?? 0;
  let currentTime = options.startTime ?? 0;
  let nextHandle = 0;
  const timers = new Map<number, { at: number; cb: () => void }>();

  const now = () => currentTime;
  const scheduler = {
    setTimeout(cb: () => void, ms: number) {
      const handle = ++nextHandle;
      timers.set(handle, { at: currentTime + ms + callbackLatency, cb });
      return handle;
    },
    clearTimeout(handle: unknown) {
      timers.delete(handle as number);
    },
  };

  const fireDueTimers = (until: number) => {
    for (;;) {
      let due: [number, { at: number; cb: () => void }] | undefined;
      for (const entry of timers) {
        if (entry[1].at <= until && (!due || entry[1].at < due[1].at)) {
          due = entry;
        }
      }
      if (!due) {
        return;
      }
      timers.delete(due[0]);
      currentTime = Math.max(currentTime, due[1].at);
      due[1].cb();
    }
  };

  const advance = (ms: number) => {
    const target = currentTime + ms;
    fireDueTimers(target);
    currentTime = target;
  };

  const block = (ms: number) => {
    currentTime += ms;
  };

  const createClock = (
    clockOptions: Omit<RtpMediaClockOptions, "now" | "scheduler">,
  ) => new RtpMediaClock({ ...clockOptions, now, scheduler });

  const collectTicks = (clock: RtpMediaClock) => {
    const ticks: RtpMediaClockTick[] = [];
    clock.onTick.subscribe((tick) => {
      ticks.push(tick);
    });
    return ticks;
  };

  const createPacer = <T = Buffer>(
    pacerOptions: Omit<RtpMediaPacerOptions, "now" | "scheduler">,
  ) => new RtpMediaPacer<T>({ ...pacerOptions, now, scheduler });

  const collectPacerTicks = <T>(pacer: RtpMediaPacer<T>) => {
    const ticks: (RtpMediaPacerTick<T> & { firedAt: number })[] = [];
    pacer.onTick.subscribe((tick) => {
      ticks.push({ ...tick, firedAt: currentTime });
    });
    return ticks;
  };

  return {
    now,
    scheduler,
    advance,
    block,
    createClock,
    collectTicks,
    createPacer,
    collectPacerTicks,
    pendingTimerCount: () => timers.size,
  };
}

/** Counts active Node.js `Timeout` resources. */
export function activeTimeoutCount() {
  return process.getActiveResourcesInfo().filter((name) => name === "Timeout")
    .length;
}

/** Real-timer scheduler that records every handle it creates. */
export function createRecordingScheduler() {
  const handles: ReturnType<typeof setTimeout>[] = [];
  return {
    handles,
    scheduler: {
      setTimeout(cb: () => void, ms: number) {
        const handle = setTimeout(cb, ms);
        handles.push(handle);
        return handle;
      },
      clearTimeout(handle: unknown) {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    },
  };
}

/** Pre-encoded video access units: a keyframe every `keyframeInterval` frames. */
export function createEncodedVideoFrames(
  count: number,
  keyframeInterval: number,
) {
  return Array.from({ length: count }, (_, index) => ({
    index,
    keyframe: index % keyframeInterval === 0,
    payload: Buffer.from([index & 0xff]),
  }));
}

/**
 * Variable-frame-rate frame timings in 90 kHz units. Frame durations cycle
 * through `durations` (default 1500 / 3000 / 4500 samples = 16.7 / 33.3 / 50 ms).
 */
export function createVfrTimings(
  count: number,
  durations: number[] = [1500, 3000, 4500],
) {
  let pts = 0;
  return Array.from({ length: count }, (_, index) => {
    const timing = { index, pts };
    pts += durations[index % durations.length];
    return timing;
  });
}

/**
 * Arrivals of a live (streaming) VFR source in 90 kHz units: frame `i` is
 * captured at `pts / 90` ms and reaches the application `jitterMs[i % n]` ms
 * later. With `burstSize > 1`, frames are delivered in chunks together with the
 * last frame of each chunk (e.g. a pipe flushing several frames at once).
 */
export function createStreamingVfrArrivals(
  count: number,
  options: {
    durations?: number[];
    jitterMs?: number[];
    burstSize?: number;
  } = {},
) {
  const jitterMs = options.jitterMs ?? [0];
  const burstSize = options.burstSize ?? 1;
  const frames = createVfrTimings(count, options.durations).map((timing) => ({
    ...timing,
    arrivalMs: timing.pts / 90 + jitterMs[timing.index % jitterMs.length],
  }));
  return frames.map((frame) => {
    const last = Math.min(
      frames.length - 1,
      Math.floor(frame.index / burstSize) * burstSize + burstSize - 1,
    );
    return {
      ...frame,
      arrivalMs: Math.max(frame.arrivalMs, frames[last].arrivalMs),
    };
  });
}

/** Pushes each arrival into `pacer` at `startMs + arrivalMs` on the harness timer. */
export function deliverStreamingArrivals(
  harness: ReturnType<typeof createManualMediaClockHarness>,
  pacer: RtpMediaPacer<number>,
  arrivals: ReturnType<typeof createStreamingVfrArrivals>,
  startMs = harness.now(),
) {
  for (const arrival of arrivals) {
    harness.scheduler.setTimeout(
      () => pacer.push(arrival.index, { pts: arrival.pts }),
      startMs + arrival.arrivalMs - harness.now(),
    );
  }
}

const PACKAGE_ROOT = join(__dirname, "..");

/**
 * Runs `packages/rtp/<relativePath>` with Node's TypeScript support in a separate process,
 * the same way a user runs an example, and collects its output.
 */
export function runExample(
  relativePath: string,
  options: { env?: Record<string, string>; timeoutMs?: number } = {},
) {
  const child = spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--import",
      join(PACKAGE_ROOT, "..", "..", "tools/node-ts/register.mjs"),
      join(PACKAGE_ROOT, relativePath),
    ],
    {
      cwd: PACKAGE_ROOT,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => {
    stdout += data;
  });
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  return new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `example ${relativePath} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, options.timeoutMs ?? 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

/** UDP socket on 127.0.0.1 that records every received RTP packet. */
export async function createRtpUdpCollector() {
  const socket = createSocket("udp4");
  const packets: { rtp: RtpPacket; at: number }[] = [];
  socket.on("message", (data) => {
    packets.push({ rtp: RtpPacket.deSerialize(data), at: performance.now() });
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  return {
    port: socket.address().port,
    packets,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

// ---------------------------------------------------------------------------
// H.264 RTP payload builders (RFC 6184)

/** H.264 NAL unit: header (F=0, NRI, type) + body */
export function createH264Nal(type: number, body: Buffer, nri = 3): Buffer {
  return Buffer.concat([Buffer.from([(nri << 5) | (type & 0x1f)]), body]);
}

/** STAP-A payload (RFC 6184 §5.7.1): STAP-A NAL header + [u16be size][NALU]... */
export function createH264StapAPayload(nalus: Buffer[], nri = 3): Buffer {
  const parts: Buffer[] = [Buffer.from([(nri << 5) | 24])];
  for (const nalu of nalus) {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(nalu.length, 0);
    parts.push(size, nalu);
  }
  return Buffer.concat(parts);
}

/**
 * FU-A payloads (RFC 6184 §5.8) splitting `nal` body into `fragmentCount`
 * fragments. Returned in order: start (S=1) ... end (E=1).
 */
export function createH264FuAPayloads(nal: Buffer, fragmentCount: number) {
  const nri = (nal[0] >> 5) & 0x03;
  const type = nal[0] & 0x1f;
  const body = nal.subarray(1);
  const chunkSize = Math.ceil(body.length / fragmentCount);
  const payloads: Buffer[] = [];
  for (let i = 0; i < fragmentCount; i++) {
    const s = i === 0 ? 0x80 : 0;
    const e = i === fragmentCount - 1 ? 0x40 : 0;
    payloads.push(
      Buffer.concat([
        Buffer.from([(nri << 5) | 28, s | e | type]),
        body.subarray(i * chunkSize, (i + 1) * chunkSize),
      ]),
    );
  }
  return payloads;
}

/** Wrap payloads of one frame into RTP packets (marker on the last one). */
export function createH264RtpPackets(payloads: Buffer[], timestamp = 0) {
  return payloads.map(
    (payload, i) =>
      new RtpPacket(
        new RtpHeader({
          payloadType: 96,
          sequenceNumber: i,
          timestamp,
          marker: i === payloads.length - 1,
        }),
        payload,
      ),
  );
}

// ---------------------------------------------------------------------------
// VP8 RTP payload builders (RFC 7741)

/**
 * Minimal VP8 frame starting with a 3-byte payload header (RFC 7741 §4.3).
 * keyframe → P=0, otherwise P=1 (LSB of the first byte).
 */
export function createVp8Frame({
  keyframe,
  bodyLen = 20,
}: {
  keyframe: boolean;
  bodyLen?: number;
}): Buffer {
  const header = Buffer.from([keyframe ? 0x00 : 0x01, 0x00, 0x00]);
  return Buffer.concat([header, Buffer.alloc(bodyLen, keyframe ? 0x7b : 0x55)]);
}

/** VP8 RTP payload: raw payload descriptor bytes (RFC 7741 §4.2) + frame. */
export function createVp8Payload({
  descriptor,
  frame,
}: {
  descriptor: number[];
  frame: Buffer;
}): Buffer {
  return Buffer.concat([Buffer.from(descriptor), frame]);
}

/** gst-launch-1.0 (vp8enc / rtpvp8pay) と ffmpeg が使えるか */
export function isGstreamerVp8Available() {
  const inspect = (element: string) =>
    spawnSync("gst-inspect-1.0", [element]).status === 0;
  return (
    inspect("vp8enc") &&
    inspect("rtpvp8pay") &&
    spawnSync("ffmpeg", ["-version"]).status === 0
  );
}

/**
 * Encodes `frames` videotestsrc frames with GStreamer vp8enc, payloads them
 * with rtpvp8pay (15-bit PictureID, X/I/M only) and returns the RTP packets
 * received over loopback UDP as raw bytes, in sequence-number order.
 */
export async function captureGstreamerVp8Rtp({
  frames = 60,
  keyframeInterval = 30,
  mtu = 600,
}: {
  frames?: number;
  keyframeInterval?: number;
  mtu?: number;
} = {}) {
  const collector = await createRtpUdpCollector();
  try {
    const args = [
      "-q",
      "videotestsrc",
      `num-buffers=${frames}`,
      "pattern=ball",
      "!",
      "video/x-raw,width=320,height=240,framerate=30/1",
      "!",
      "vp8enc",
      `keyframe-max-dist=${keyframeInterval}`,
      "deadline=1",
      "!",
      "rtpvp8pay",
      "picture-id-mode=15-bit",
      `mtu=${mtu}`,
      "!",
      "udpsink",
      "host=127.0.0.1",
      `port=${collector.port}`,
    ];
    const child = spawn("gst-launch-1.0", args, { stdio: "ignore" });
    const code = await withTimeout(
      new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      }),
      30_000,
    ).finally(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });
    if (code !== 0) {
      throw new Error(`gst-launch-1.0 exited with ${code}`);
    }
    // loopback に残っているパケットの受信を待つ
    await new Promise((resolve) => setTimeout(resolve, 200));
    return collector.packets
      .map(({ rtp }) => rtp)
      .sort((a, b) => a.header.sequenceNumber - b.header.sequenceNumber)
      .map((rtp) => rtp.serialize());
  } finally {
    await collector.close();
  }
}

/**
 * Rebuilds the VP8 payload descriptor (RFC 7741 §4.2) of `payload` with the
 * given L/T/K bits, keeping S/PID/PictureID and the VP8 payload as is.
 * TL0PICIDX is 0, and TID/Y/KEYIDX is TID=0 Y=1 KEYIDX=0 (0x20, LSB=0), so a
 * parser that mistakes it for the VP8 payload header reads P=0 (keyframe).
 */
export function rewriteVp8RtpDescriptor(
  packet: Buffer,
  {
    l = false,
    t = false,
    k = false,
  }: { l?: boolean; t?: boolean; k?: boolean },
) {
  const rtp = RtpPacket.deSerialize(packet);
  const parsed = Vp8RtpPayload.deSerialize(rtp.payload);
  const pictureId =
    parsed.pictureId === undefined
      ? []
      : parsed.mBit
        ? [0x80 | (parsed.pictureId >> 8), parsed.pictureId & 0xff]
        : [parsed.pictureId & 0x7f];
  const descriptor = [
    (rtp.payload[0] & 0x7f) | 0x80,
    (pictureId.length ? 0x80 : 0) |
      (l ? 0x40 : 0) |
      (t ? 0x20 : 0) |
      (k ? 0x10 : 0),
    ...pictureId,
    ...(l ? [0x00] : []),
    ...(t || k ? [0x20] : []),
  ];
  return new RtpPacket(
    rtp.header,
    Buffer.concat([Buffer.from(descriptor), parsed.payload]),
  ).serialize();
}

/**
 * Feeds VP8 RTP packets through the recorder chain
 * (DepacketizeCallback → WebmCallback) and returns the depacketized frames
 * and the recorded WebM bytes.
 */
export async function recordVp8RtpToWebm(packets: Buffer[]) {
  const dir = mkdtempSync(join(tmpdir(), "werift-rtp-vp8-"));
  const path = join(dir, "output.webm");
  const frames: CodecFrame[] = [];
  try {
    const save = saveToFileSystem(path);
    const done = new Promise<void>((resolve) => {
      const webm = new WebmCallback(
        [
          {
            kind: "video",
            codec: "VP8",
            clockRate: 90_000,
            trackNumber: 1,
            width: 320,
            height: 240,
          },
        ],
        { duration: 60_000 },
      );
      webm.pipe(async (output: WebmOutput) => {
        await save(output);
        if (output.eol) {
          resolve();
        }
      });
      const depacketizer = new DepacketizeCallback("vp8", {
        isFinalPacketInSequence: (h: RtpHeader) => h.marker,
      });
      depacketizer.pipe((output) => {
        if (output.frame) {
          frames.push({
            ...output.frame,
            data: Buffer.from(output.frame.data),
          });
        }
        webm.inputVideo(output);
      });
      const rtps = packets.map((p) => RtpPacket.deSerialize(p));
      const base = rtps[0]?.header.timestamp ?? 0;
      for (const rtp of rtps) {
        depacketizer.input({ rtp, time: (rtp.header.timestamp - base) / 90 });
      }
      depacketizer.input({ eol: true });
    });
    await withTimeout(done, 10_000);
    return { frames, webm: readFileSync(path) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Decodes WebM bytes with ffmpeg (`-xerror`, framemd5) and returns the decode
 * errors on stderr and the MD5 of every decoded frame.
 */
export function decodeWebmWithFfmpeg(buffer: Buffer) {
  const dir = mkdtempSync(join(tmpdir(), "werift-rtp-webm-"));
  try {
    const path = join(dir, "input.webm");
    writeFileSync(path, buffer);
    const result = spawnSync(
      "ffmpeg",
      ["-v", "error", "-xerror", "-i", path, "-f", "framemd5", "-"],
      { encoding: "utf8" },
    );
    const frameMd5s = result.stdout
      .split("\n")
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.split(",").at(-1)!.trim());
    return { status: result.status, errors: result.stderr, frameMd5s };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// WebM

export function createWebmTracks(): WebmTrack[] {
  return [
    {
      kind: "video",
      codec: "VP8",
      clockRate: 90_000,
      trackNumber: 1,
      width: 640,
      height: 480,
    },
    { kind: "audio", codec: "OPUS", clockRate: 48_000, trackNumber: 2 },
  ];
}

/**
 * Video frames every 33 ms with a keyframe every `keyframeInterval` frames,
 * and audio frames every 20 ms, both covering `durationMs`.
 */
export function createWebmFrames(durationMs: number, keyframeInterval = 30) {
  const video = Array.from({ length: Math.ceil(durationMs / 33) }, (_, i) =>
    createFrame(
      Buffer.alloc(100, i & 0xff),
      i % keyframeInterval === 0,
      i * 33,
    ),
  );
  const audio = Array.from({ length: Math.ceil(durationMs / 20) }, (_, i) =>
    createFrame(Buffer.from([0xf8, 0xff, 0xfe, i & 0xff]), true, i * 20),
  );
  return { video, audio };
}

/** Feeds frames to `webm` in time order, then sends EOL on every track. */
export function feedWebmFrames(
  webm: WebmCallback,
  frames: ReturnType<typeof createWebmFrames>,
) {
  const events = [
    ...frames.video.map((frame) => ({ frame, input: webm.inputVideo })),
    ...frames.audio.map((frame) => ({ frame, input: webm.inputAudio })),
  ].sort((a, b) => a.frame.time - b.frame.time);
  for (const { frame, input } of events) {
    input({ frame });
  }
  webm.inputVideo({});
  webm.inputAudio({});
}

/**
 * Records with `WebmCallback` and either `saveToFileSystem` (`file`) or plain
 * concatenation of `saveToFile` chunks (`stream`), returning the bytes.
 */
export async function recordWebm(
  frames: ReturnType<typeof createWebmFrames>,
  mode: "file" | "stream" = "file",
) {
  const dir = mkdtempSync(join(tmpdir(), "werift-rtp-webm-"));
  const path = join(dir, "output.webm");
  const chunks: Buffer[] = [];
  try {
    const save = saveToFileSystem(path);
    const done = new Promise<void>((resolve) => {
      const webm = new WebmCallback(createWebmTracks(), { duration: 60_000 });
      webm.pipe(async (output: WebmOutput) => {
        if (mode === "file") {
          await save(output);
        } else if (output.saveToFile) {
          chunks.push(output.saveToFile);
        }
        if (output.eol) {
          resolve();
        }
      });
      feedWebmFrames(webm, frames);
    });
    await withTimeout(done, 5_000);
    return mode === "file" ? readFileSync(path) : Buffer.concat(chunks);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Collects every output of a `WebmCallback` recording of `frames`. */
export async function collectWebmOutputs(
  frames: ReturnType<typeof createWebmFrames>,
) {
  const outputs: WebmOutput[] = [];
  const done = new Promise<void>((resolve) => {
    const webm = new WebmCallback(createWebmTracks(), { duration: 60_000 });
    webm.pipe(async (output: WebmOutput) => {
      outputs.push(output);
      if (output.eol) {
        resolve();
      }
    });
    feedWebmFrames(webm, frames);
  });
  await withTimeout(done, 5_000);
  return outputs;
}

/** Temporary directory for WebM file writer tests, removed by `cleanup`. */
export function createWebmFileDir() {
  const dir = mkdtempSync(join(tmpdir(), "werift-rtp-webm-writer-"));
  return {
    path: (name: string) => join(dir, name),
    read: (name: string) => readFileSync(join(dir, name)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** WebM bytes saved by `saveToFileSystem` without any fault, as the reference. */
export async function saveWebmReference(outputs: WebmOutput[]) {
  const dir = createWebmFileDir();
  try {
    const save = saveToFileSystem(dir.path("reference.webm"));
    for (const output of outputs) {
      await save(output);
    }
    return dir.read("reference.webm");
  } finally {
    dir.cleanup();
  }
}

export type FsFaultOp = "open" | "write" | "truncate" | "close";

type ArmedFault = {
  op: FsFaultOp;
  code: string;
  remaining: number;
  /** write: write half of the requested bytes before throwing */
  partial: boolean;
};

function fsError(code: string, op: FsFaultOp) {
  return Object.assign(new Error(`${code}: injected ${op} fault`), { code });
}

/**
 * `open` and `sleep` for `createWebmFileWriter` over the real file system,
 * with armed faults: `arm(op, code, times)` makes the next `times` calls of
 * `op` throw an error with `code`. A faulted `close` still closes the real
 * handle, so the test process never leaks a descriptor. `opens` / `closes`
 * count the calls, `sleeps` records every backoff delay (resolved at once).
 */
export function createFaultInjectingFs() {
  const faults: ArmedFault[] = [];
  const stats = { opens: 0, closes: 0, sleeps: [] as number[] };
  const take = (op: FsFaultOp) => {
    const fault = faults.find((f) => f.op === op && f.remaining > 0);
    if (fault) {
      fault.remaining--;
    }
    return fault;
  };

  const open = async (path: string, flags: string | number) => {
    const fault = take("open");
    if (fault) {
      throw fsError(fault.code, "open");
    }
    const handle = await openFile(path, flags);
    stats.opens++;
    return {
      write: async (
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number,
      ) => {
        const fault = take("write");
        if (fault) {
          if (fault.partial && length > 1) {
            await handle.write(buffer, offset, length >> 1, position);
          }
          throw fsError(fault.code, "write");
        }
        return handle.write(buffer, offset, length, position);
      },
      truncate: async (len: number) => {
        const fault = take("truncate");
        if (fault) {
          throw fsError(fault.code, "truncate");
        }
        await handle.truncate(len);
      },
      stat: () => handle.stat(),
      close: async () => {
        stats.closes++;
        await handle.close();
        const fault = take("close");
        if (fault) {
          throw fsError(fault.code, "close");
        }
      },
    };
  };

  return {
    open,
    sleep: async (ms: number) => {
      stats.sleeps.push(ms);
    },
    stats,
    arm: (op: FsFaultOp, code: string, times = 1, partial = false) => {
      faults.push({ op, code, remaining: times, partial });
    },
    disarm: () => {
      faults.length = 0;
    },
  };
}

export type EbmlElementHeader = {
  id: number;
  /** offset of the element ID */
  position: number;
  /** offset of the element body */
  dataPosition: number;
  /** undefined for unknown size */
  size?: number;
};

export function readEbmlElementHeader(
  buf: Buffer,
  position: number,
): EbmlElementHeader {
  const idLength = vintDecode(buf, position).length;
  const id = buf.readUIntBE(position, idLength);
  const size = vintDecode(buf, position + idLength);
  return {
    id,
    position,
    dataPosition: position + idLength + size.length,
    size: size.unknown ? undefined : Number(size.value),
  };
}

/** Lists the direct children of the element at `parent` by following sizes. */
export function readEbmlChildren(buf: Buffer, parent: EbmlElementHeader) {
  const end =
    parent.size == undefined ? buf.length : parent.dataPosition + parent.size;
  const children: EbmlElementHeader[] = [];
  for (let position = parent.dataPosition; position < end; ) {
    const child = readEbmlElementHeader(buf, position);
    children.push(child);
    if (child.size == undefined) {
      break;
    }
    position = child.dataPosition + child.size;
  }
  return children;
}

/** Reads every CueClusterPosition (relative to the Segment body) in Cues. */
export function readCueClusterPositions(buf: Buffer, cues: EbmlElementHeader) {
  const ids = {
    cuePoint: 0xbb,
    cueTrackPositions: 0xb7,
    cueClusterPosition: 0xf1,
  };
  return readEbmlChildren(buf, cues)
    .filter((e) => e.id === ids.cuePoint)
    .flatMap((point) => readEbmlChildren(buf, point))
    .filter((e) => e.id === ids.cueTrackPositions)
    .flatMap((track) => readEbmlChildren(buf, track))
    .filter((e) => e.id === ids.cueClusterPosition)
    .map((e) => buf.readUIntBE(e.dataPosition, e.size!));
}

/** Runs ffprobe at `-v warning` over the WebM bytes and returns stderr. */
export function probeWebmWarnings(buffer: Buffer) {
  const dir = mkdtempSync(join(tmpdir(), "werift-rtp-webm-"));
  try {
    const path = join(dir, "output.webm");
    writeFileSync(path, buffer);
    const result = spawnSync(
      "ffprobe",
      ["-v", "warning", "-show_entries", "format=duration", path],
      { encoding: "utf8" },
    );
    return result.stderr;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// SRTP rollover counter (ROC) helpers

const srtpTestKeys: Record<
  SrtpProfile,
  { masterKey: Buffer; masterSalt: Buffer }
> = {
  [ProtectionProfileAes128CmHmacSha1_80]: {
    masterKey: Buffer.from([
      0x0d, 0xcd, 0x21, 0x3e, 0x4c, 0xbc, 0xf2, 0x8f, 0x01, 0x7f, 0x69, 0x94,
      0x40, 0x1e, 0x28, 0x89,
    ]),
    masterSalt: Buffer.from([
      0x62, 0x77, 0x60, 0x38, 0xc0, 0x6d, 0xc9, 0x41, 0x9f, 0x6d, 0xd9, 0x43,
      0x3e, 0x7c,
    ]),
  },
  [ProtectionProfileAeadAes128Gcm]: {
    masterKey: Buffer.from([
      0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
      0x0c, 0x0d, 0x0e, 0x0f,
    ]),
    masterSalt: Buffer.from([
      0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xab,
    ]),
  },
};

/** SRTP context sharing the test master key of `profile`. */
export function createSrtpTestContext(
  profile: SrtpProfile = ProtectionProfileAes128CmHmacSha1_80,
) {
  const { masterKey, masterSalt } = srtpTestKeys[profile];
  return new SrtpContext(masterKey, masterSalt, profile);
}

/** Sender / receiver SRTP contexts sharing the same test master key. */
export function createSrtpContextPair(
  profile: SrtpProfile = ProtectionProfileAes128CmHmacSha1_80,
) {
  const { masterKey, masterSalt } = srtpTestKeys[profile];
  const sender = createSrtpTestContext(profile);
  const receiver = createSrtpTestContext(profile);
  const rtcpSender = new SrtcpContext(masterKey, masterSalt, profile);
  const rtcpReceiver = new SrtcpContext(masterKey, masterSalt, profile);
  const ssrc = 0x1234;
  return {
    sender,
    receiver,
    rtcpSender,
    rtcpReceiver,
    protectRtp: (sequenceNumber: number) =>
      sender.encryptRtp(
        Buffer.from([sequenceNumber & 0xff]),
        new RtpHeader({ ssrc, sequenceNumber, payloadType: 96 }),
      ),
    protectRtcp: () =>
      rtcpSender.encryptRTCP(
        new RtcpRrPacket({ ssrc, reports: [] }).serialize(),
      ),
  };
}

/** Bare SRTP context and an empty (uninitialized) SSRC state for ROC tests. */
export function createRolloverTestContext(state: Partial<SrtpSsrcState> = {}) {
  const { masterKey, masterSalt } =
    srtpTestKeys[ProtectionProfileAes128CmHmacSha1_80];
  const context = new Context(
    masterKey,
    masterSalt,
    ProtectionProfileAes128CmHmacSha1_80,
  );
  const s: SrtpSsrcState = {
    ssrc: 0,
    rolloverCounter: 0,
    lastSequenceNumber: 0,
    ...state,
  };
  return { context, state: s };
}

/** Inclusive sequence number range. */
export function sequenceRange(from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

export type RolloverStep = {
  sequenceNumber: number;
  /** ROC used for this packet */
  roc: number;
  /** highest accepted index after this packet */
  highest: { rolloverCounter: number; lastSequenceNumber: number };
};

/**
 * Runs `sequenceNumbers` through estimate → commit (the same order as
 * `SrtpContext.encryptRtp`) and records the packet ROC and highest index.
 */
export function runRolloverSequence(
  context: Context,
  state: SrtpSsrcState,
  sequenceNumbers: number[],
): RolloverStep[] {
  return sequenceNumbers.map((sequenceNumber) => {
    const roc = context.estimateRolloverCounter(sequenceNumber, state);
    context.commitPacketIndex(sequenceNumber, roc, state);
    return {
      sequenceNumber,
      roc,
      highest: {
        rolloverCounter: state.rolloverCounter,
        lastSequenceNumber: state.lastSequenceNumber,
      },
    };
  });
}

export type SrtpTestPacket = {
  sequenceNumber: number;
  /** plain RTP packet */
  plain: Buffer;
  /** SRTP packet */
  encrypted: Buffer;
};

/** Encrypts one RTP packet per sequence number with `sender`, in order. */
export function encryptSrtpSequence(
  sender: SrtpContext,
  sequenceNumbers: number[],
  ssrc = 5000,
): SrtpTestPacket[] {
  return sequenceNumbers.map((sequenceNumber) => {
    const payload = Buffer.from([
      sequenceNumber >> 8,
      sequenceNumber & 0xff,
      0xab,
      0xcd,
    ]);
    const header = new RtpHeader({ sequenceNumber, ssrc, payloadType: 96 });
    const plain = new RtpPacket(header, payload).serialize();
    const encrypted = sender.encryptRtp(payload, header);
    return { sequenceNumber, plain, encrypted };
  });
}

/**
 * Drops the first transmission of `sequenceNumber` as if it was lost on the
 * wire. A NACK retransmission is only sent for a lost packet: delivering both
 * copies is an RFC 3711 §3.3.2 replay and the receiver rejects it.
 */
export function loseOriginalTransmission(
  packets: SrtpTestPacket[],
  sequenceNumber: number,
): SrtpTestPacket[] {
  const index = packets.findIndex((p) => p.sequenceNumber === sequenceNumber);
  return index < 0
    ? packets
    : [...packets.slice(0, index), ...packets.slice(index + 1)];
}

/**
 * Decrypts every packet with `receiver` and records whether it succeeded.
 * Failures are recorded instead of thrown.
 */
export function decryptSrtpSequence(receiver: SrtpContext, packets: Buffer[]) {
  return packets.map((packet) => {
    try {
      const [decrypted] = receiver.decryptRtp(packet);
      return { ok: true as const, decrypted };
    } catch (error) {
      return { ok: false as const, error: error as Error };
    }
  });
}

/** Copy of `buffer` with one byte flipped. */
export function tamperBuffer(buffer: Buffer, index: number, mask = 0x01) {
  const tampered = Buffer.from(buffer);
  tampered[index] ^= mask;
  return tampered;
}

/** 64bit NTP timestamp from integer seconds and a 32bit binary fraction */
export function createNtpTimestamp(seconds: number, fraction: number) {
  return (BigInt(seconds) << 32n) | BigInt(fraction);
}

export function createSenderReport(ntpTimestamp: bigint, rtpTimestamp: number) {
  return new RtcpSrPacket({
    senderInfo: new RtcpSenderInfo({
      ntpTimestamp,
      rtpTimestamp,
      packetCount: 0,
      octetCount: 0,
    }),
  });
}

export function createRtpAt(timestamp: number, sequenceNumber = 0) {
  return new RtpPacket(
    new RtpHeader({ timestamp, sequenceNumber }),
    Buffer.alloc(0),
  );
}

/**シード固定の疑似乱数 (mulberry32)。0 以上 1 未満を返す */
export function createPrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type JitterStream = {
  startSeq: number;
  startTs: number;
  /**RTP timestamp increment per packet */
  step: number;
};

/**index 番目のパケット。payload に index を入れて識別できるようにする */
export function createJitterRtp(index: number, stream: JitterStream) {
  const payload = Buffer.alloc(4);
  payload.writeUInt32BE(index);
  return new RtpPacket(
    new RtpHeader({
      sequenceNumber: (stream.startSeq + index) & 0xffff,
      timestamp: (stream.startTs + index * stream.step) >>> 0,
    }),
    payload,
  );
}

export type JitterRun = {
  /**出力された RTP の index (出力順) */
  output: number[];
  /**欠落通知を index の範囲に直したもの (出力順) */
  lost: { from: number; to: number }[];
  /**rtp と欠落通知を出力順に並べたもの */
  events: ({ rtp: number } | { lost: { from: number; to: number } })[];
};

/**到着順に jitter buffer へ入力し、最後に eol を入れて出力を集める */
export function runJitterBuffer(
  jitterBuffer: {
    processInput: (input: { rtp?: RtpPacket; eol?: boolean }) => {
      rtp?: RtpPacket;
      isPacketLost?: { from: number; to: number };
    }[];
  },
  arrivals: RtpPacket[],
  stream: JitterStream,
  { eol = true }: { eol?: boolean } = {},
): JitterRun {
  const toIndex = (seq: number) => (seq - stream.startSeq) & 0xffff;
  const run: JitterRun = { output: [], lost: [], events: [] };
  const collect = (outputs: ReturnType<typeof jitterBuffer.processInput>) => {
    for (const out of outputs) {
      if (out.rtp) {
        const index = out.rtp.payload.readUInt32BE(0);
        run.output.push(index);
        run.events.push({ rtp: index });
      }
      if (out.isPacketLost) {
        const lost = {
          from: toIndex(out.isPacketLost.from),
          to: toIndex(out.isPacketLost.to),
        };
        run.lost.push(lost);
        run.events.push({ lost });
      }
    }
  };
  for (const rtp of arrivals) {
    collect(jitterBuffer.processInput({ rtp }));
  }
  if (eol) {
    collect(jitterBuffer.processInput({ eol: true }));
  }
  return run;
}

/**index の並びから到着順のパケット列を作る */
export function createJitterArrivals(order: number[], stream: JitterStream) {
  return order.map((index) => createJitterRtp(index, stream));
}

/**
 * 欠落・重複・入れ替わりを含む到着順を乱数で作る。
 * 各パケットは本来の位置から最大 maxDelay パケット分だけ遅れて届く。
 * 先頭パケットは基準になるため必ず最初に届く。
 */
export function createRandomJitterOrder({
  count,
  rng,
  lossRate,
  duplicateRate,
  maxDelay,
  duplicateMaxDelay = maxDelay,
}: {
  count: number;
  rng: () => number;
  lossRate: number;
  duplicateRate: number;
  maxDelay: number;
  duplicateMaxDelay?: number;
}) {
  const keyed: { index: number; key: number }[] = [{ index: 0, key: -1 }];
  const received = new Set<number>([0]);
  for (let index = 1; index < count; index++) {
    if (rng() < lossRate) {
      continue;
    }
    received.add(index);
    keyed.push({ index, key: index + rng() * maxDelay });
    if (rng() < duplicateRate) {
      keyed.push({ index, key: index + rng() * duplicateMaxDelay });
    }
  }
  keyed.sort((a, b) => a.key - b.key);
  return {
    order: keyed.map((k) => k.index),
    received: [...received].sort((a, b) => a - b),
  };
}

/**昇順の index 列から、間にある欠落区間を求める */
export function findMissingRanges(indices: number[]) {
  const ranges: { from: number; to: number }[] = [];
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] - indices[i - 1] > 1) {
      ranges.push({ from: indices[i - 1] + 1, to: indices[i] - 1 });
    }
  }
  return ranges;
}

// ---------------------------------------------------------------------------
// Lipsync

/** Frames of one kind every `intervalMs` from `startMs`, covering `durationMs`. */
export function createLipsyncFrames(
  startMs: number,
  durationMs: number,
  intervalMs: number,
): CodecFrame[] {
  return Array.from({ length: Math.ceil(durationMs / intervalMs) }, (_, i) =>
    createFrame(Buffer.from([i & 0xff]), true, startMs + i * intervalMs),
  );
}

/**
 * `LipsyncCallback` whose audio / video output (frames and EOL) is collected,
 * with a controllable wall clock (`Date.now`) for the start timeout.
 */
export function createLipsyncHarness(options: Partial<LipSyncOptions> = {}) {
  let wallClock = 1_000_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => wallClock);
  const lipsync = new LipsyncCallback(options);
  const output = {
    audio: [] as CodecFrame[],
    video: [] as CodecFrame[],
    audioEol: false,
    videoEol: false,
  };
  lipsync.pipeAudio(({ frame, eol }) => {
    if (frame) output.audio.push(frame);
    if (eol) output.audioEol = true;
  });
  lipsync.pipeVideo(({ frame, eol }) => {
    if (frame) output.video.push(frame);
    if (eol) output.videoEol = true;
  });
  return {
    lipsync,
    output,
    /** moves the wall clock forward */
    advanceWallClock: (ms: number) => {
      wallClock += ms;
    },
    inputAudio: (frames: CodecFrame[]) => {
      for (const frame of frames) lipsync.inputAudio({ frame });
    },
    inputVideo: (frames: CodecFrame[]) => {
      for (const frame of frames) lipsync.inputVideo({ frame });
    },
    restore: () => nowSpy.mockRestore(),
  };
}

/**
 * Same result as the former `Object.assign(this, props)` constructors: the
 * field defaults of `create()` overwritten by every own property of `props`
 * (an explicit `undefined` included). Reference for the explicit constructors.
 */
export const assignLikeFormerConstructor = (
  create: () => object,
  props: object,
) => Object.assign(create(), props);
