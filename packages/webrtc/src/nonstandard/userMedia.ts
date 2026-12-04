import { randomUUID } from "crypto";
import { setImmediate as onNextTurn } from "timers/promises";

import type { MediaStreamTrack } from "../media/track";
import {
  createReplayableSource,
  openPlaybackSession,
  PlaybackEngine,
  PlaybackTimeline,
  type PlaybackTrack,
  type ReplayableUserMediaSource,
  type UserMediaSource,
} from "./userMedia/playbackEngine";

export type { PlaybackTrack } from "./userMedia/playbackEngine";
export { assertPlaybackCodec } from "./userMedia/playbackEngine";

export type FileMediaTrackSource = UserMediaSource & {
  loop?: boolean;
};

/**
 * Internal file player used by the polyfill mp4/webm register (and e2e).
 * Not exported from `werift/nonstandard`; the public, seekable player is
 * `createRemoteMediaPlayer`. Both run on the same {@link PlaybackEngine}.
 */
export const createFileMediaPlayer = async (options: FileMediaTrackSource) => {
  assertSupportedOptions(options);
  const replayableSource = await createReplayableSource(options);
  const streamId = randomUUID().toString();
  const session = await openPlaybackSession(replayableSource, streamId);
  return new MediaPlayer(
    new PlaybackEngine({
      source: replayableSource,
      session,
      streamId,
      loop: options.loop ?? false,
      timeline: PlaybackTimeline.restart,
      keepSessionOnEnd: false,
    }),
  );
};

class MediaPlayer {
  readonly audio?: MediaStreamTrack;
  readonly video?: MediaStreamTrack;
  readonly onError;

  private readonly engine: PlaybackEngine;

  constructor(engine: PlaybackEngine) {
    this.engine = engine;
    this.audio = engine.audio;
    this.video = engine.video;
    this.onError = engine.onError;
  }

  /** @internal Open playback session (tests observe its release). */
  get session() {
    return this.engine.session;
  }

  /** @internal Running playback (tests observe its end). */
  get running() {
    return this.engine.running;
  }

  /** Start from the beginning; no-op while running. Startup errors reject. */
  async start() {
    if (this.engine.isStopped) {
      throw new Error("The media source has already been stopped");
    }
    if (this.engine.isRunning) {
      return;
    }

    const run = this.engine.launch(undefined);
    try {
      await Promise.race([run.settled, onNextTurn()]);
    } finally {
      run.startupPending = false;
    }
  }

  /** File playback mirrors the previous process-backed behavior: stop() is terminal. */
  stop() {
    this.engine.stop();
  }

  /**
   * @internal Switch to `source` without changing the output tracks (polyfill
   * `replaceSource`). `validate` rejects incompatible sources before anything
   * changes; the checks and the switch run synchronously after the new source
   * opened (see {@link PlaybackEngine.replaceSource}). Playback restarts from
   * the beginning of the new source when `restart()` returns true at the
   * switch.
   */
  async replaceSource(
    source: ReplayableUserMediaSource,
    options: {
      validate?: (playbackTracks: PlaybackTrack[]) => void;
      restart: () => boolean;
      signal?: AbortSignal;
      /** Kinds to bind to the new source, read at the switch. */
      kinds?: () => ("audio" | "video")[];
      /** Runs in the same turn as the switch (commit the caller's state). */
      onCommit?: (playbackTracks: PlaybackTrack[]) => void;
    },
  ) {
    await this.engine.replaceSource(source, options);
  }
}

function assertSupportedOptions(options: FileMediaTrackSource) {
  const legacyOptions = options as FileMediaTrackSource & {
    width?: unknown;
    height?: unknown;
  };

  if (legacyOptions.width != undefined || legacyOptions.height != undefined) {
    throw new Error(
      "File playback no longer accepts { width, height }. Resize or re-encode the source before creating the mp4/webm register.",
    );
  }
}
