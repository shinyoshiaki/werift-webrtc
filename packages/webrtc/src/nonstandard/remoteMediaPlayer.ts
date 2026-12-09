import { randomUUID } from "crypto";
import type { Readable } from "stream";

import { createWebRtcDomException } from "../errors";
import { Event } from "../imports/common";
import { MediaStream, type MediaStreamTrack } from "../media/track";
import {
  createAbortError,
  openPlaybackSession,
  PlaybackEngine,
  type PlaybackSource,
  PlaybackTimeline,
  type SegmentPlan,
  SequentialMediaSource,
  toReplayableSource,
} from "./userMedia/playbackEngine";

/**
 * Random-access input such as GCS, S3 or HTTP Range reads: the player asks
 * only for the byte ranges it needs
 * (tests/nonstandard/remoteMediaPlayerSource.test.ts "%s: play / seek / pause / stop match the buffer input").
 */
export interface RemoteMediaPlayerRangeSource {
  /** Size of the whole file in bytes (non-negative integer). */
  size: number;
  /**
   * Bytes `[start, end)`: `end` is exclusive, so this is GCS
   * `createReadStream({ start, end: end - 1 })`, S3 `GetObject` / HTTP with
   * `Range: bytes=${start}-${end - 1}`. Return exactly `end - start` bytes
   * (another length is an error); a stream (`ReadableStream` or Node
   * `Readable`, e.g. an S3 `Body`) keeps less in memory than a whole
   * `Uint8Array`
   * (tests/nonstandard/remoteMediaPlayerSource.test.ts "read may return a Uint8Array, a Buffer, a ReadableStream or a Readable; a wrong length is an error (%s)").
   * A stream is cancelled (a `Readable` destroyed) as soon as its
   * `end - start` bytes are read, or when the player stops, so a file handle
   * or an HTTP connection does not wait for GC; bytes past `end` are not read
   * (tests/nonstandard/remoteMediaPlayerSource.test.ts "every stream read returns (%s) is closed once its range is read, without waiting for stop() or GC").
   * `signal` aborts when the player stops. The same range may be asked for
   * again (one its 1 MiB cache dropped, or the file opened again).
   */
  read(
    start: number,
    end: number,
    options: { signal: AbortSignal },
  ):
    | Promise<Uint8Array | ReadableStream<Uint8Array> | Readable>
    | Uint8Array
    | ReadableStream<Uint8Array>
    | Readable;
}

/**
 * Exactly one input (tests/nonstandard/remoteMediaPlayerSource.test.ts "createRemoteMediaPlayer needs exactly one of path, buffer, stream or source, and a valid size / read").
 * The memory the player keeps does not depend on the file size
 * (tests/nonstandard/fileInputMemory.test.ts "%s: GC'd arrayBuffers stay under the cache bound while a 256 MiB file plays"):
 *
 * | input | reads | memory (cache) | seek / loop |
 * | --- | --- | --- | --- |
 * | `path` | the ranges it needs | 1 MiB | yes |
 * | `source` | the ranges it needs, via `read` | 1 MiB + reads in flight | yes |
 * | `buffer` | the caller's bytes (shared, not copied: do not change them while playing) | 0 | yes |
 * | `stream` | from the start, about 2 s ahead of what it sent | 16 MiB + 1 chunk | no |
 *
 * `source` reads the header at creation, and Cues / an MP4 index for a seek;
 * a WebM whose Cues are not reachable from its SeekHead (no Cues, or a
 * recording of werift's MediaRecorder) is scanned whole for its duration
 * (tests/nonstandard/remoteMediaPlayerSource.test.ts "WebM with Cues: creation plus a seek to the middle reads less than half of the file (and the bytes without Cues are recorded)").
 *
 * `stream` resolves once the header and the first packets are read, reads on
 * at the playback rate (the connection stays open while it plays: mind signed
 * URL expiry and idle timeouts), and drops what it has sent
 * (tests/nonstandard/remoteMediaPlayerStream.test.ts "%s: reads the header (and the first fragment) at creation, and while playing no further than about two seconds past the sent position").
 * So `seek()` rejects with `NotSupportedError`, `loop: true` is a
 * `TypeError`, `pause()` → `play()` resumes at the next key frame, `play()`
 * after `ended` is an `InvalidStateError`, and `duration` is the metadata
 * value (werift MediaRecorder's live output carries a 24 h placeholder) or
 * `Infinity`
 * (tests/nonstandard/remoteMediaPlayerStream.test.ts "seek() rejects with NotSupportedError, loop: true is a TypeError, and play() after ended is an InvalidStateError";
 * tests/nonstandard/remoteMediaPlayerStream.test.ts "duration is the metadata value or Infinity, and the stream end keeps currentTime where playback ended").
 * It plays WebM, faststart MP4 and fragmented MP4. A file that needs bytes
 * more than 16 MiB behind its furthest read fails with an error that suggests
 * `path`, `buffer` or `source`: at creation for an MP4 whose `moov` follows
 * more media than that, while playing (`onError`) for a larger fragment or
 * key frame interval
 * (tests/nonstandard/remoteMediaPlayerStream.test.ts "an MP4 whose moov follows a large mdat rejects with an error that suggests path, buffer or source";
 * tests/nonstandard/remoteMediaPlayerStream.test.ts "a fragment larger than the cache fails while playing: onError suggests path, buffer or source, the player pauses, and nothing is unhandled").
 * Write the stream to a file (`path`) or use `source` to seek.
 */
export type RemoteMediaPlayerSource =
  | { path: string; buffer?: never; stream?: never; source?: never }
  | {
      path?: never;
      buffer: Buffer | ArrayBuffer | ArrayBufferView;
      stream?: never;
      source?: never;
    }
  | {
      path?: never;
      buffer?: never;
      stream: Readable | ReadableStream<Uint8Array>;
      source?: never;
    }
  | {
      path?: never;
      buffer?: never;
      stream?: never;
      source: RemoteMediaPlayerRangeSource;
    };

export type RemoteMediaPlayerOptions = RemoteMediaPlayerSource & {
  /** tests/nonstandard/remoteMediaPlayer.test.ts "loop: true keeps playing across the end and restarts the position from 0" (not with `stream`). */
  loop?: boolean;
};

/** tests/nonstandard/remoteMediaPlayer.test.ts "state transitions: play / pause / seek while paused / ended / seek after end / play after end / stop" */
export const RemoteMediaPlayerState = {
  idle: "idle",
  playing: "playing",
  paused: "paused",
  ended: "ended",
  stopped: "stopped",
} as const;
/** @enum */
export type RemoteMediaPlayerState =
  (typeof RemoteMediaPlayerState)[keyof typeof RemoteMediaPlayerState];

export interface RemoteMediaPlayerSeekResult {
  /** Requested position in seconds, clamped to `[0, duration]`. */
  requested: number;
  /**
   * Where playback restarts (seconds): usually the last video key frame at or
   * before `requested`
   * (tests/nonstandard/remoteMediaPlayer.test.ts "plays a WebM recorded by werift MediaRecorder (Cues + Duration) and seeks to the preceding key frame";
   * tests/nonstandard/remoteMediaPlayer.test.ts "audio-only file: mediaStream contains one audio track and seeks to the covering packet";
   * tests/pbt/remotePlayerSeek/remotePlayerSeekProperty.test.ts "seeking to a reported actual again reports the same actual (tracks of different lengths and starts)").
   * Tracks of different lengths: see `PlaybackEngine.audioLeadPacket`.
   */
  actual: number;
}

/**
 * A media file (MP4 / WebM) sent as `MediaStreamTrack`s and controlled by the
 * application's own control plane (`examples/mediachannel/remote_player`).
 * Seeks land on key frames; RTP stays continuous and on real time
 * (tests/nonstandard/remoteMediaPlayer.test.ts "over a peer connection: seq stays continuous, the first frame after a seek is a key frame, and RTP time follows real time for audio and video across seek and pause").
 * Not supported: answering PLI / FIR (no encoder), mono Opus.
 */
export interface RemoteMediaPlayer {
  readonly audio?: MediaStreamTrack;

  readonly video?: MediaStreamTrack;
  /**
   * For `pc.addTrack(track, player.mediaStream)`
   * (tests/nonstandard/remoteMediaPlayer.test.ts "mediaStream: same instance, audio then video, id = streamId, a=msid and remote streams[0].id match, inactive after stop").
   * `removeTrack` clears the track's `streamId`: use `mediaStream.clone()`.
   */
  readonly mediaStream: MediaStream;
  /** Seconds (tests/nonstandard/remoteMediaPlayer.test.ts "seeks in %s"); `Infinity` for a `stream` without a duration in its metadata. */
  readonly duration: number;
  /** Seconds from the start of the media. */
  readonly currentTime: number;
  readonly state: RemoteMediaPlayerState;

  /**
   * Start or resume sending; call it once the connection is up (RTP before
   * that is dropped).
   * (tests/nonstandard/remoteMediaPlayer.test.ts "state transitions: play / pause / seek while paused / ended / seek after end / play after end / stop";
   * tests/nonstandard/remoteMediaPlayer.test.ts "pause() before playback starts rejects play() with AbortError and leaves the player paused";
   * tests/nonstandard/remoteMediaPlayer.test.ts "stop() before playback starts rejects play() with InvalidStateError";
   * tests/nonstandard/remoteMediaPlayer.test.ts "a negotiated codec that cannot carry the file: play() resolves, then onError reports it and the player goes back to paused")
   */
  play(): Promise<void>;
  /** Stop sending and keep the position (a `stream` resumes at the next key frame). */
  pause(): void;
  /**
   * Restart from the key frame at or before `position` (seconds)
   * (tests/nonstandard/remoteMediaPlayer.test.ts "rejects non-finite positions and clamps negative / too large ones";
   * tests/nonstandard/remoteMediaPlayer.test.ts "overlapping seeks: the last one wins and earlier ones reject with AbortError";
   * tests/nonstandard/remoteMediaPlayer.test.ts "seek while not playing: currentTime reports the requested position during the lookup, play() starts from it, and a failed or superseded seek leaves the committed position unchanged";
   * tests/nonstandard/remoteMediaPlayer.test.ts "seek → play() → pause() during the lookup: the paused position is kept when the lookup ends, and the next play() resumes from it";
   * tests/nonstandard/remoteMediaPlayer.test.ts "seek while playing → pause() during the lookup: the seek still completes and the player stays paused at its key frame";
   * tests/nonstandard/remoteMediaPlayer.test.ts "seek while playing that reaches the end during the lookup keeps playing from the seek position").
   * `NotSupportedError` for a `stream` input.
   */
  seek(position: number): Promise<RemoteMediaPlayerSeekResult>;
  /** Terminal: stop sending, close the file and end the tracks. */
  stop(): void;

  readonly onStateChange: Event<[RemoteMediaPlayerState]>;
  readonly onSeeked: Event<[RemoteMediaPlayerSeekResult]>;
  readonly onEnded: Event<[]>;
  /** Errors while sending; playback pauses (tests/nonstandard/remoteMediaPlayer.test.ts "a failing runner stops the other tracks too: nothing is sent while paused, and play() after the error keeps one sender per track"). */
  readonly onError: Event<[Error]>;
}

/** Open a media file for {@link RemoteMediaPlayer} (tests/nonstandard/remoteMediaPlayer.test.ts "createRemoteMediaPlayer rejects input that is not MP4 / WebM"). */
export async function createRemoteMediaPlayer(
  options: RemoteMediaPlayerOptions,
): Promise<RemoteMediaPlayer> {
  const source = toPlaybackSource(options);
  const streamId = randomUUID();
  const session = await openPlaybackSession(source, streamId);
  const engine = new PlaybackEngine({
    source,
    session,
    streamId,
    loop: options.loop ?? false,
    timeline: PlaybackTimeline.wallclock,
    keepSessionOnEnd: true,
  });
  try {
    if (engine.sequential) {
      await engine.readFirstPackets();
    }
    const duration = await engine.duration();
    return new RemoteMediaPlayerImpl(engine, duration);
  } catch (error) {
    engine.stop();
    throw error;
  }
}

class RemoteMediaPlayerImpl implements RemoteMediaPlayer {
  readonly audio?: MediaStreamTrack;
  readonly video?: MediaStreamTrack;
  readonly mediaStream: MediaStream;
  readonly duration: number;
  readonly onStateChange = new Event<[RemoteMediaPlayerState]>();
  readonly onSeeked = new Event<[RemoteMediaPlayerSeekResult]>();
  readonly onEnded = new Event<[]>();
  readonly onError = new Event<[Error]>();

  private readonly engine: PlaybackEngine;
  private _state: RemoteMediaPlayerState = RemoteMediaPlayerState.idle;
  /** Committed position while not playing (seconds). */
  private position = 0;
  /** The lookup behind {@link position} (tests/nonstandard/remoteMediaPlayer.test.ts "an audio packet straddling the end of the video: a seek past the video end %s plays from the reported actual, not from a new lookup of it (no old key frame, no ended video)"). */
  private positionPlan?: SegmentPlan;
  /** A seek still looking up its key frame while not playing (tests/nonstandard/remoteMediaPlayer.test.ts "seek while not playing: currentTime reports the requested position during the lookup, play() starts from it, and a failed or superseded seek leaves the committed position unchanged"). */
  private pendingSeek?: { generation: number; position: number };
  /** The pending seek play() took over (tests/nonstandard/remoteMediaPlayer.test.ts "seek → play() → pause() during the lookup: the paused position is kept when the lookup ends, and the next play() resumes from it"). */
  private seekStartedByPlay?: number;
  private segment = { position: 0, startedAt: 0 };
  private seekGeneration = 0;

  constructor(engine: PlaybackEngine, duration: number) {
    this.engine = engine;
    this.duration = duration;
    this.audio = engine.audio;
    this.video = engine.video;
    this.mediaStream = new MediaStream({ id: engine.streamId });
    for (const track of [this.audio, this.video]) {
      if (track) {
        this.mediaStream.addTrack(track);
      }
    }

    engine.onSegmentStart.subscribe((position, startedAt) => {
      this.segment = { position, startedAt };
    });
    engine.onEnded.subscribe(() => {
      if (this._state !== RemoteMediaPlayerState.playing) {
        return;
      }
      // A stream's duration is only its metadata (or Infinity): keep where it ended.
      this.position = this.engine.sequential ? this.currentTime : this.duration;
      this.setState(RemoteMediaPlayerState.ended);
      this.onEnded.execute();
    });
    engine.onError.subscribe((error) => {
      if (this._state === RemoteMediaPlayerState.playing) {
        this.position = this.currentTime;
        this.setState(RemoteMediaPlayerState.paused);
      }
      this.onError.execute(error);
    });
  }

  get state() {
    return this._state;
  }

  get currentTime() {
    if (this._state !== RemoteMediaPlayerState.playing) {
      return this.pendingSeek?.position ?? this.position;
    }
    const elapsed = Math.max(
      0,
      (performance.now() - this.segment.startedAt) / 1_000,
    );
    return clamp(this.segment.position + elapsed, 0, this.duration);
  }

  async play() {
    this.assertNotStopped();
    if (this._state === RemoteMediaPlayerState.playing) {
      return;
    }
    if (
      this.engine.sequential &&
      this._state === RemoteMediaPlayerState.ended
    ) {
      throw createWebRtcDomException(
        "InvalidStateError",
        "A stream input has been played to its end; use path, buffer or source to play it again",
      );
    }
    const from =
      this.pendingSeek?.position ??
      (this._state === RemoteMediaPlayerState.ended ? 0 : this.position);
    this.seekStartedByPlay = this.pendingSeek?.generation;
    this.pendingSeek = undefined;
    const plan =
      this.positionPlan && this.positionPlan.position === from
        ? this.positionPlan
        : undefined;
    this.positionPlan = undefined;
    this.position = from;
    const run = this.launch(from, plan);
    this.setState(RemoteMediaPlayerState.playing);
    try {
      await run.started;
    } catch (error) {
      if (this.engine.isStopped) {
        throw createWebRtcDomException(
          "InvalidStateError",
          "The remote media player has been stopped",
        );
      }
      // tests/nonstandard/remoteMediaPlayer.test.ts "play() followed at once by seek() resolves and keeps playing from the seek position"
      if ((error as Error)?.name === "AbortError" && this.isPlaying()) {
        return;
      }
      throw error;
    }
  }

  pause() {
    if (this._state !== RemoteMediaPlayerState.playing) {
      return;
    }
    this.position = this.currentTime;
    this.setState(RemoteMediaPlayerState.paused);
    void this.engine.halt();
  }

  async seek(position: number): Promise<RemoteMediaPlayerSeekResult> {
    if (typeof position !== "number" || !Number.isFinite(position)) {
      throw new TypeError(
        `seek position must be a finite number of seconds: ${String(position)}`,
      );
    }
    this.assertNotStopped();
    if (this.engine.sequential) {
      throw createWebRtcDomException(
        "NotSupportedError",
        "A stream input cannot seek; use path, buffer or source to seek",
      );
    }
    const requested = clamp(position, 0, this.duration);
    const generation = ++this.seekGeneration;
    const wasPlaying = this._state === RemoteMediaPlayerState.playing;
    if (!wasPlaying) {
      this.pendingSeek = { generation, position: requested };
    }
    const settlePending = () => {
      if (this.pendingSeek?.generation === generation) {
        this.pendingSeek = undefined;
      }
    };

    let plan: Awaited<ReturnType<PlaybackEngine["locate"]>>;
    try {
      plan = await this.engine.locate(requested);
    } catch (error) {
      settlePending();
      if (this.seekStartedByPlay === generation) {
        this.seekStartedByPlay = undefined;
      }
      this.assertNotStopped();
      throw error;
    }
    settlePending();
    this.assertNotStopped();
    if (generation !== this.seekGeneration) {
      throw createAbortError("The seek was superseded by a newer seek");
    }

    const actual = plan.position;
    // tests/nonstandard/remoteMediaPlayer.test.ts "seek while playing that reaches the end during the lookup keeps playing from the seek position";
    // tests/nonstandard/remoteMediaPlayer.test.ts "seek while playing → pause() during the lookup: the seek still completes and the player stays paused at its key frame"
    const endedDuringLookup =
      wasPlaying && this._state === RemoteMediaPlayerState.ended;
    const startedByPlay = this.seekStartedByPlay === generation;
    this.seekStartedByPlay = undefined;
    if (startedByPlay) {
      // tests/nonstandard/remoteMediaPlayer.test.ts "seek → play() → pause() during the lookup: the paused position is kept when the lookup ends, and the next play() resumes from it"
    } else if (
      this._state === RemoteMediaPlayerState.playing ||
      endedDuringLookup
    ) {
      this.launch(actual, plan);
      this.setState(RemoteMediaPlayerState.playing);
    } else {
      this.position = actual;
      this.positionPlan = plan;
      if (this._state === RemoteMediaPlayerState.ended) {
        this.setState(RemoteMediaPlayerState.paused);
      }
    }
    const result = { requested, actual };
    this.onSeeked.execute(result);
    return result;
  }

  stop() {
    if (this._state === RemoteMediaPlayerState.stopped) {
      return;
    }
    this.seekGeneration++;
    this.position = this.currentTime;
    this.pendingSeek = undefined;
    this.engine.stop();
    this.audio?.stop();
    this.video?.stop();
    this.setState(RemoteMediaPlayerState.stopped);
  }

  private launch(position: number, plan?: SegmentPlan) {
    const run = this.engine.launch(position, plan);
    run.startupPending = false;
    this.segment = { position, startedAt: performance.now() };
    return run;
  }

  private isPlaying() {
    return this._state === RemoteMediaPlayerState.playing;
  }

  private setState(state: RemoteMediaPlayerState) {
    if (this._state === state) {
      return;
    }
    this._state = state;
    this.onStateChange.execute(state);
  }

  private assertNotStopped() {
    if (
      this._state === RemoteMediaPlayerState.stopped ||
      this.engine.isStopped
    ) {
      throw createWebRtcDomException(
        "InvalidStateError",
        "The remote media player has been stopped",
      );
    }
  }
}

function toPlaybackSource(options: RemoteMediaPlayerOptions): PlaybackSource {
  const count = [
    options.path,
    options.buffer,
    options.stream,
    options.source,
  ].filter((value) => value != undefined).length;
  if (count !== 1) {
    throw new TypeError(
      "createRemoteMediaPlayer needs exactly one of path, buffer, stream or source",
    );
  }
  if (options.stream != undefined) {
    if (options.loop) {
      throw new TypeError(
        "loop: true needs an input that can be read again (path, buffer or source), not stream",
      );
    }
    return { sequential: new SequentialMediaSource(options.stream) };
  }
  if (options.source != undefined) {
    const source = options.source;
    if (
      typeof source !== "object" ||
      !Number.isInteger(source.size) ||
      source.size < 0
    ) {
      throw new TypeError(
        `source.size must be a non-negative integer: ${String(source?.size)}`,
      );
    }
    if (typeof source.read !== "function") {
      throw new TypeError("source.read must be a function");
    }
    return {
      range: {
        size: source.size,
        read: (start, end, readOptions) => source.read(start, end, readOptions),
      },
    };
  }
  return toReplayableSource(
    options as
      | { path: string }
      | { buffer: Buffer | ArrayBuffer | ArrayBufferView },
  );
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}
