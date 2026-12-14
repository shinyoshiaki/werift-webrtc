import { randomUUID } from "crypto";
import { setImmediate as onNextTurn } from "timers/promises";

import type { MediaStreamTrack } from "../media/track";
import {
  openPlaybackSession,
  PlaybackEngine,
  PlaybackTimeline,
  type PlaybackTrack,
  type ReplayableUserMediaSource,
  toReplayableSource,
  type UserMediaSource,
} from "./userMedia/playbackEngine";
import { type SpooledFile, spoolStream } from "./userMedia/spooledFile";

export type { PlaybackTrack } from "./userMedia/playbackEngine";
export { assertPlaybackCodec } from "./userMedia/playbackEngine";

/** `range`: an input the caller keeps alive (the register's spooled stream). */
export type FileMediaTrackSource = (
  | UserMediaSource
  | Extract<ReplayableUserMediaSource, { range: unknown }>
) & {
  loop?: boolean;
};

/**
 * Internal file player of the polyfill mp4/webm register (and e2e); the
 * public one is `createRemoteMediaPlayer`. A `stream` is written to a
 * temporary file first (it is opened again at every start), released by
 * `stop()`.
 */
export const createFileMediaPlayer = async (options: FileMediaTrackSource) => {
  assertSupportedOptions(options);
  let spooled: SpooledFile | undefined;
  let source: ReplayableUserMediaSource;
  if ("range" in options && options.range != undefined) {
    source = { range: options.range };
  } else if ("stream" in options && options.stream != undefined) {
    spooled = await spoolStream(options.stream, new AbortController().signal);
    source = { range: spooled.toRangeSource() };
  } else {
    source = toReplayableSource(
      options as { path: string } | { buffer: Buffer },
    );
  }
  try {
    const streamId = randomUUID().toString();
    const session = await openPlaybackSession(source, streamId);
    return new MediaPlayer(
      new PlaybackEngine({
        source,
        session,
        streamId,
        loop: options.loop ?? false,
        timeline: PlaybackTimeline.restart,
        keepSessionOnEnd: false,
      }),
      spooled,
    );
  } catch (error) {
    spooled?.release();
    throw error;
  }
};

class MediaPlayer {
  readonly audio?: MediaStreamTrack;
  readonly video?: MediaStreamTrack;
  readonly onError;

  private readonly engine: PlaybackEngine;
  private readonly spooled?: SpooledFile;

  constructor(engine: PlaybackEngine, spooled?: SpooledFile) {
    this.engine = engine;
    this.spooled = spooled;
    this.audio = engine.audio;
    this.video = engine.video;
    this.onError = engine.onError;
  }

  /** @internal */
  get session() {
    return this.engine.session;
  }

  /** @internal */
  get running() {
    return this.engine.running;
  }

  /** Start from the beginning; no-op while running. */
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
    if (this.engine.isStopped) {
      return;
    }
    this.engine.stop();
    this.spooled?.release();
  }

  /** @internal See {@link PlaybackEngine.replaceSource}. */
  async replaceSource(
    source: ReplayableUserMediaSource,
    options: {
      validate?: (playbackTracks: PlaybackTrack[]) => void;
      restart: () => boolean;
      signal?: AbortSignal;
      kinds?: () => ("audio" | "video")[];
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
