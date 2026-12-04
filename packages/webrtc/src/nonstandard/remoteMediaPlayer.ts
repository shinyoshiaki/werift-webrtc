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
 * Input of {@link createRemoteMediaPlayer}: exactly one of `path`, `buffer`
 * or `stream`.
 *
 * - `path` is read on demand (only the ranges playback and seek need), so
 *   long recordings are not loaded into memory. `~/` is expanded.
 * - `buffer` is kept in memory for the player's lifetime.
 * - `stream` is read to the end and buffered first: seeking needs random
 *   access to the whole file.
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
  /** Restart from the beginning when the end is reached (default false). */
  loop?: boolean;
};

/**
 * - `idle`: created, never played (position 0 or the last `seek`)
 * - `playing`: sending RTP
 * - `paused`: not sending, position kept
 * - `ended`: reached the end without `loop` (`currentTime === duration`)
 * - `stopped`: terminal, after {@link RemoteMediaPlayer.stop}
 */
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
   * Position (seconds from the start of the media) of the key frame playback
   * restarts from: the last video key frame at or before `requested` (the
   * first key frame when `requested` is earlier), or for audio-only media the
   * audio packet covering `requested`. When there is no video for
   * `requested` while the audio goes on, the audio leads and the video joins
   * at its next key frame if any: before the video starts, from the audio
   * packet covering `requested`; at or after the end of the last video frame
   * (a camera turned off mid-recording; `requested` may also be inside the
   * last audio packet), from the first audio packet starting at or after
   * that end (up to one audio packet after `requested`), or from the audio
   * packet covering `requested` when it is the last one and began before
   * that end. Inside the video, also inside its last frame, and at the very
   * end of the file (no audio after it either) the key frame rule applies.
   * Seeking to `actual` again gives the same `actual` (except for that last
   * audio packet: its start is inside the video's last frame), and playback
   * (also a later `play()` after a seek while paused) starts exactly there.
   * A track that ended before
   * `actual` (audio shorter than video) sends nothing until the next loop: it
   * neither resends its last packet nor delays the other tracks.
   */
  actual: number;
}

/**
 * A media file (MP4 / WebM; H264, VP8, VP9, AV1, Opus) played on the werift
 * side and sent as `MediaStreamTrack`s, controlled by the application's own
 * control plane (for example a DataChannel driven by the remote peer). The
 * control protocol is up to the application; see
 * `examples/mediachannel/remote_player` for a DataChannel version.
 *
 * "Remote" means remote-controlled: the tracks are local sending tracks, not
 * `RTCRtpReceiver` tracks.
 *
 * - Seeking is key-frame accurate: playback restarts from the last video key
 *   frame at or before the requested position (see
 *   {@link RemoteMediaPlayerSeekResult.actual}), so receivers can decode
 *   right away. Files with long key frame intervals jump back further; exact
 *   positions would need re-encoding.
 * - Across seek / pause → play / loop the RTP sequence numbers continue and
 *   the RTP timestamps follow the real time between the last packet before
 *   and the first packet after the boundary, for audio and video alike, so
 *   receivers keep lip sync. The first video frame after a boundary is a key
 *   frame.
 * - Files without an index (WebM without Cues, for example an interrupted
 *   werift recording or `stream` output) still seek correctly; mediabunny
 *   scans the file, which can make seeks slower.
 * - PLI / FIR from the receiver are not answered: a file has no encoder to
 *   produce a new key frame. Seek to `currentTime` to resend one.
 * - The track codecs are fixed by the file (`MediaStreamTrack.codec`), so a
 *   peer connection only offers / accepts that codec for them; an answer
 *   without it is reported through `onError` and the player goes back to
 *   `paused`; `play()` itself has already resolved by then.
 * - Opus audio has to be stereo: Opus is always negotiated with 2 channels,
 *   and the channel check rejects mono Opus files (the same limitation as the
 *   `werift/polyfill` mp4/webm register).
 */
export interface RemoteMediaPlayer {
  /** Audio track, when the file has one. */
  readonly audio?: MediaStreamTrack;
  /** Video track, when the file has one. */
  readonly video?: MediaStreamTrack;
  /**
   * The same `MediaStream` on every access: `audio`, then `video` (only the
   * kinds in the file). Its `id` is the tracks' `streamId`, so
   * `pc.addTrack(track, player.mediaStream)` puts one stream id in `a=msid`
   * and the remote `track` event's `streams[0]` groups audio and video.
   * Seek / pause / play keep the same tracks; after {@link stop} the tracks
   * are ended and `active` is false. Adding or removing tracks does not
   * change what the player sends, but `removeTrack` clears the track's
   * `streamId` (later `a=msid`); use `mediaStream.clone()` for another stream.
   */
  readonly mediaStream: MediaStream;
  /** Total duration in seconds (container metadata, or computed from the packets). */
  readonly duration: number;
  /**
   * Current position in seconds from the start of the media: the start
   * position of the running segment (seek / resume `actual`) plus the elapsed
   * time on the send schedule's clock.
   */
  readonly currentTime: number;
  readonly state: RemoteMediaPlayerState;

  /**
   * Start or resume sending. Resuming after `pause()` restarts from the key
   * frame at or before the paused position (like `seek`), so a little may be
   * replayed. After `ended`, playback restarts from 0. No-op while playing.
   * Resolves when the first segment is scheduled; RTP written before the
   * tracks are attached to an `RTCRtpSender` is dropped, so call it once the
   * connection is up. Rejects with `InvalidStateError` after `stop()` (also
   * when `stop()` comes before the start) and with `AbortError` when
   * `pause()` comes before the start.
   */
  play(): Promise<void>;
  /** Stop sending and keep the position. No-op unless playing. */
  pause(): void;
  /**
   * Restart from the key frame at or before `position` (seconds, clamped to
   * `[0, duration]`). Works while playing (keeps playing, also when the media
   * reaches its end while the key frame is looked up), paused / idle
   * (only moves the position) and ended (moves to `paused`). While not
   * playing, `currentTime` reports the requested position during the key
   * frame lookup and `play()` starts from it right away: play() takes the
   * seek over, so when its lookup ends the seek neither restarts playback nor
   * moves the position (a `pause()` meanwhile keeps its position). A seek
   * started while playing still moves the position when `pause()` comes
   * during its lookup: the player stays paused at `actual`, as an
   * HTMLMediaElement completes a seek after `pause()`. Otherwise the
   * position is committed only when the seek succeeds and is the latest, so a
   * failed or superseded seek leaves it unchanged. When seeks overlap, the last one wins and earlier
   * unresolved ones reject with `AbortError`. Rejects with `TypeError` for
   * non-finite positions and `InvalidStateError` after `stop()`.
   */
  seek(position: number): Promise<RemoteMediaPlayerSeekResult>;
  /**
   * Terminal: stop sending, close the file and end the tracks. Idempotent.
   * The player cannot be used afterwards.
   */
  stop(): void;

  readonly onStateChange: Event<[RemoteMediaPlayerState]>;
  readonly onSeeked: Event<[RemoteMediaPlayerSeekResult]>;
  /** Reached the end without `loop`. */
  readonly onEnded: Event<[]>;
  /**
   * Errors raised while sending (also startup errors that reject `play`).
   * Playback pauses. A failed lookup of `seek` only rejects `seek`.
   */
  readonly onError: Event<[Error]>;
}

/**
 * Open a media file for {@link RemoteMediaPlayer}. Rejects for containers
 * other than MP4 / WebM, unsupported codecs and files without audio or
 * video. Independent of `werift/polyfill`; create one player per peer
 * connection when each peer seeks independently.
 */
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
  /**
   * The lookup a seek made for {@link position} while not playing: play()
   * starts exactly there instead of looking the reported `actual` up again,
   * which can find another start (an audio packet that begins before the end
   * of the video finds the old video key frame). Valid while `position` is
   * still that seek's `actual`.
   */
  private positionPlan?: SegmentPlan;
  /**
   * Requested position of a seek still looking up its key frame while not
   * playing. It becomes {@link position} only when that seek succeeds and is
   * the latest; a failed or superseded seek leaves `position` unchanged.
   */
  private pendingSeek?: { generation: number; position: number };
  /**
   * Generation of the pending seek whose position play() already started
   * from: that seek must not restart the same key frame when its lookup ends.
   */
  private seekStartedByPlay?: number;
  /** Running segment while playing: start position and performance.now() origin. */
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
      // Like HTMLMediaElement while seeking: report the requested position.
      return this.pendingSeek?.position ?? this.position;
    }
    // A wallclock boundary may start the segment a little in the future.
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
    // A seek still looking up its key frame decides where play() starts.
    const from =
      this.pendingSeek?.position ??
      (this._state === RemoteMediaPlayerState.ended ? 0 : this.position);
    // play() takes the pending seek over: its position becomes the committed
    // one, and the seek no longer moves the position when its lookup ends
    // (a pause() meanwhile keeps the paused position).
    this.seekStartedByPlay = this.pendingSeek?.generation;
    this.pendingSeek = undefined;
    // Resume exactly where the last seek reported, not a new lookup of it.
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
      // A seek right after play() restarts the run: still playing.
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
      // play() during the lookup starts from the requested position; the
      // committed position only changes when this seek succeeds.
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
      // stop() disposes the Input under the lookup: report it as stopped.
      this.assertNotStopped();
      throw error;
    }
    settlePending();
    // stop() bumps seekGeneration too: report it as stopped, not superseded.
    this.assertNotStopped();
    if (generation !== this.seekGeneration) {
      throw createAbortError("The seek was superseded by a newer seek");
    }

    const actual = plan.position;
    // A seek made while playing keeps playing even if the media reached its
    // end during the lookup (`ended` came from the old segment, not from the
    // user). A pause() / an error during the lookup keeps the player paused,
    // but the seek still moves it to `actual` (as HTMLMediaElement: the seek
    // completes, so the position matches the result and onSeeked).
    const endedDuringLookup =
      wasPlaying && this._state === RemoteMediaPlayerState.ended;
    const startedByPlay = this.seekStartedByPlay === generation;
    this.seekStartedByPlay = undefined;
    if (startedByPlay) {
      // play() during the lookup already started from this seek's position:
      // restarting would only send the same key frame again, and a pause()
      // since then keeps its own position.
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
    // Errors after the start reach onError; play() also sees startup errors.
    run.startupPending = false;
    this.segment = { position, startedAt: performance.now() };
    return run;
  }

  /** Not narrowed by earlier checks: the state can change while awaiting. */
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
