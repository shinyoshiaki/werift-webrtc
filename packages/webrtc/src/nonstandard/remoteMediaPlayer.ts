import { randomUUID } from "crypto";
import type { Readable } from "stream";

import { createWebRtcDomException } from "../errors";
import { Event } from "../imports/common";
import { MediaStream, type MediaStreamTrack } from "../media/track";
import {
  createAbortError,
  createReplayableSource,
  openPlaybackSession,
  PlaybackEngine,
  PlaybackTimeline,
  type SegmentPlan,
} from "./userMedia/playbackEngine";

/**
 * Exactly one of `path` (read on demand), `buffer` or `stream` (read to the
 * end first: seeking needs random access).
 */
export type RemoteMediaPlayerSource =
  | { path: string; buffer?: never; stream?: never }
  | {
      path?: never;
      buffer: Buffer | ArrayBuffer | ArrayBufferView;
      stream?: never;
    }
  | {
      path?: never;
      buffer?: never;
      stream: Readable | ReadableStream<Uint8Array>;
    };

export type RemoteMediaPlayerOptions = RemoteMediaPlayerSource & {
  /** tests/nonstandard/remoteMediaPlayer.test.ts "loop: true keeps playing across the end and restarts the position from 0" */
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
  /** Seconds (tests/nonstandard/remoteMediaPlayer.test.ts "seeks in %s"). */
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
  /** Stop sending and keep the position. */
  pause(): void;
  /**
   * Restart from the key frame at or before `position` (seconds)
   * (tests/nonstandard/remoteMediaPlayer.test.ts "rejects non-finite positions and clamps negative / too large ones";
   * tests/nonstandard/remoteMediaPlayer.test.ts "overlapping seeks: the last one wins and earlier ones reject with AbortError";
   * tests/nonstandard/remoteMediaPlayer.test.ts "seek while not playing: currentTime reports the requested position during the lookup, play() starts from it, and a failed or superseded seek leaves the committed position unchanged";
   * tests/nonstandard/remoteMediaPlayer.test.ts "seek → play() → pause() during the lookup: the paused position is kept when the lookup ends, and the next play() resumes from it";
   * tests/nonstandard/remoteMediaPlayer.test.ts "seek while playing → pause() during the lookup: the seek still completes and the player stays paused at its key frame";
   * tests/nonstandard/remoteMediaPlayer.test.ts "seek while playing that reaches the end during the lookup keeps playing from the seek position").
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
  assertSingleSource(options);
  const source = await createReplayableSource(options);
  const streamId = randomUUID();
  const session = await openPlaybackSession(source, streamId, {
    seekable: true,
  });
  const engine = new PlaybackEngine({
    source,
    session,
    streamId,
    loop: options.loop ?? false,
    timeline: PlaybackTimeline.wallclock,
    keepSessionOnEnd: true,
  });
  try {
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
      this.position = this.duration;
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

function assertSingleSource(options: RemoteMediaPlayerOptions) {
  const count = [options.path, options.buffer, options.stream].filter(
    (value) => value != undefined,
  ).length;
  if (count !== 1) {
    throw new TypeError(
      "createRemoteMediaPlayer needs exactly one of path, buffer or stream",
    );
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}
