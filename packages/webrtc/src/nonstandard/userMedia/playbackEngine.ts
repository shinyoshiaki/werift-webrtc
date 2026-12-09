// Internal (its types reference mediabunny): the engine behind
// createFileMediaPlayer and createRemoteMediaPlayer.

import {
  BufferSource,
  CustomSource,
  type EncodedPacket,
  EncodedPacketSink,
  FilePathSource,
  Input,
  type InputAudioTrack,
  type InputTrack,
  type InputVideoTrack,
  MP4,
  ReadableStreamSource,
  WEBM,
} from "mediabunny";
import { homedir } from "os";
import { isAbsolute, resolve } from "path";
import type { Readable } from "stream";
import { setTimeout as wait } from "timers/promises";

import { createWebRtcDomException } from "../../errors";
import { Event } from "../../imports/common";
import { debug } from "../../imports/rtp";
import { useAV1X, useH264, useOPUS, useVP8, useVP9 } from "../../media/codec";
import {
  exceedsH264Level,
  isSameH264Profile,
  normalizeCodecMimeType,
} from "../../media/codecCompatibility";
import type { RTCRtpCodecParameters } from "../../media/parameters";
import { MediaStreamTrack } from "../../media/track";
import { codecParametersFromString } from "../../sdp";
import {
  createPacketizer,
  type Packetizer,
  packetizerStateKey,
  type SupportedSourceCodec,
  supportedSourceCodecs,
  toSupportedMimeType,
} from "./packetizer";
import { isNodeReadable, toBuffer, toWebStream } from "./spooledFile";

const log = debug(
  "werift:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts",
);

export type UserMediaSource =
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

/** Bytes of a random-access input (the `source` of createRemoteMediaPlayer, a spooled stream). */
export interface RangeMediaSource {
  /** Size of the whole input in bytes. */
  size: number;
  /** Bytes `[start, end)`; `signal` aborts when the Input that asked is disposed. */
  read(
    start: number,
    end: number,
    options: { signal: AbortSignal },
  ):
    | Promise<Uint8Array | ReadableStream<Uint8Array> | Readable>
    | Uint8Array
    | ReadableStream<Uint8Array>
    | Readable;
  /** Called for every Input opened on the source; returns that Input's release. */
  acquire?: () => () => void;
}

/**
 * A stream read once from the start (createRemoteMediaPlayer `stream`): one
 * Input only, so the engine never reopens it
 * (tests/nonstandard/remoteMediaPlayerStream.test.ts "seek() rejects with NotSupportedError, loop: true is a TypeError, and play() after ended is an InvalidStateError").
 */
export class SequentialMediaSource {
  private stream?: ReadableStream<Uint8Array>;

  constructor(stream: Readable | ReadableStream<Uint8Array>) {
    this.stream = isNodeReadable(stream) ? toWebStream(stream) : stream;
  }

  /** The stream, once; a second call throws InvalidStateError. */
  open() {
    const stream = this.stream;
    if (!stream) {
      throw createWebRtcDomException(
        "InvalidStateError",
        "A stream input can be read only once from the start; use path, buffer or source to play it again",
      );
    }
    this.stream = undefined;
    return stream;
  }
}

/** Inputs that can be opened again (loop, replay, replaceSource). */
export type ReplayableUserMediaSource =
  | { path: string; buffer?: never; range?: never; sequential?: never }
  | { path?: never; buffer: Buffer; range?: never; sequential?: never }
  | {
      path?: never;
      buffer?: never;
      range: RangeMediaSource;
      sequential?: never;
    };

/** Every input of the engine; `sequential` only for createRemoteMediaPlayer. */
export type PlaybackSource =
  | ReplayableUserMediaSource
  | {
      path?: never;
      buffer?: never;
      range?: never;
      sequential: SequentialMediaSource;
    };

/*
 * Cache bounds (bytes kept per open Input), measured with 3 s files of 64 KiB
 * frames (about 15 Mbps): faststart / moov-at-end / fragmented MP4 (H.264 +
 * Opus, and video only with a key frame every 10 frames) and WebM (VP8 + Opus,
 * key frames every 1 s and 3 s), played, sought, paused and resumed while each
 * bound was halved (tests/nonstandard/fileInputMemory.test.ts "%s: GC'd arrayBuffers stay under the cache bound while a 256 MiB file plays").
 */

/**
 * `path`, `source` and a spooled stream (FilePathSource / CustomSource, all
 * with the `fileSystem` prefetch). They read again what they dropped, so a
 * small cache cannot fail: down to 32 KiB nothing was late and no byte was
 * read twice. 1 MiB keeps the 64 KiB-aligned prefetch windows of both read
 * workers and nearby seeks (mediabunny's default is 8 MiB). `source` uses the
 * `fileSystem` prefetch too, not mediabunny's growing `network` one: on a WebM
 * with Cues the `network` prefetch read 1.30 MB of 2.48 MB up to a seek to the
 * middle, against 777 KB (only the bytes were measured, not the round trips
 * of a remote store).
 */
export const FILE_CACHE_BYTES = 2 ** 20;
/**
 * How far behind the furthest read a `stream` keeps its bytes: audio / video
 * interleaving, mediabunny's 1 s packet queue per track, an MP4 chunk or
 * fragment, and the look for the next key frame on resume must fit. At 15 Mbps
 * 6 MiB was the smallest that never failed (4 MiB failed a resume before a
 * 3 s key frame interval); this is about twice that (mediabunny's default is
 * 32 MiB). Higher bit rates or longer key frame intervals need more: use
 * `path` / `source` for those.
 */
export const SEQUENTIAL_CACHE_BYTES = 16 * 2 ** 20;

export type PlaybackKind = "audio" | "video";

const SEEK_TOLERANCE_SECONDS = 1e-6;

/**
 * How the RTP timestamp continues across a segment boundary.
 * restart: tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "live VP8 → VP8: the track keeps running, output seq / timestamp / PictureID continue and the first new frame is a key frame"
 * wallclock: tests/nonstandard/remoteMediaPlayer.test.ts "over a peer connection: seq stays continuous, the first frame after a seek is a key frame, and RTP time follows real time for audio and video across seek and pause"
 */
export const PlaybackTimeline = {
  restart: "restart",
  wallclock: "wallclock",
} as const;
/** @enum */
export type PlaybackTimeline =
  (typeof PlaybackTimeline)[keyof typeof PlaybackTimeline];

export interface PlaybackTrack {
  inputTrack: InputTrack;
  track: MediaStreamTrack;
  sourceCodec: SupportedSourceCodec;
  decoderDescription?:
    | ArrayBufferLike
    | ArrayBufferView<ArrayBufferLike>
    | null;
  sourceChannels?: number;
}

export interface PlaybackSession {
  input: Input;
  mediaStartTimestamp: number;
  playbackTracks: PlaybackTrack[];
  runners: TrackPlaybackRunner[];
}

/** Start point of one segment, in container seconds. */
export interface SegmentPlan {
  /**
   * Per runner; undefined = the track's first packet, null = nothing to send
   * (tests/nonstandard/remoteMediaPlayer.test.ts "audio shorter than video: a seek past the audio end %s restarts the video at once and resends no stale audio").
   */
  startPackets: (EncodedPacket | null | undefined)[];
  /** Container timestamp scheduled at the segment start. */
  mediaOrigin: number;
  position: number;
  session?: PlaybackSession;
}

/** Packetizer / timeline state of one output track across segments and sources. */
export interface TrackOutput {
  /** tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "live VP8 → VP8: the track keeps running, output seq / timestamp / PictureID continue and the first new frame is a key frame" */
  packetizer?: { codecKey: string; packetizer: Packetizer };
  /** performance.now() of the last written packet. */
  lastScheduledAt?: number;
  /** performance.now() at which the last written packet ends. */
  lastEndAt?: number;
  lastDurationMs?: number;
  /** RTP ticks ahead of (+) / behind (-) real time (tests/pbt/wallclockTimestampStep/wallclockTimestampStepProperty.test.ts "上限 2^31 - 1 で削った分は次の境界で取り戻す (約 7 時間の pause の 90 kHz 映像)"). */
  timestampAhead?: number;
}

/** One running sequence of segments (play → loop → loop …). */
export interface PlaybackRun {
  /** The first segment's position (seconds). */
  readonly started: Promise<number>;
  /** Rejects only with errors raised while {@link startupPending}. */
  readonly settled: Promise<void>;
  startupPending: boolean;
}

export interface PlaybackEngineOptions {
  source: PlaybackSource;
  session: PlaybackSession;
  streamId: string;
  loop: boolean;
  timeline: PlaybackTimeline;
  /** Keep the Input open when a run ends (seek after the end, resume). */
  keepSessionOnEnd: boolean;
}

/** Plays an MP4 / WebM input as RTP into MediaStreamTracks, segment by segment. */
export class PlaybackEngine {
  readonly audio?: MediaStreamTrack;
  readonly video?: MediaStreamTrack;
  readonly streamId: string;
  readonly onError = new Event<[Error]>();
  /** Position (s) and performance.now() origin of a segment that starts. */
  readonly onSegmentStart = new Event<[number, number]>();
  readonly onEnded = new Event<[]>();

  /** @internal */
  session?: PlaybackSession;
  /** @internal */
  running?: Promise<void>;

  private source: PlaybackSource;
  /** Read once from the start: resume goes forward, never back (see {@link planForward}). */
  readonly sequential: boolean;
  private readonly loop: boolean;
  private readonly timeline: PlaybackTimeline;
  private readonly keepSessionOnEnd: boolean;
  private readonly outputs = new Map<MediaStreamTrack, TrackOutput>();
  private abortController?: AbortController;
  private segmentsStarted = 0;
  private stopped = false;

  constructor(options: PlaybackEngineOptions) {
    this.source = options.source;
    this.sequential = options.source.sequential != undefined;
    this.loop = options.loop;
    this.streamId = options.streamId;
    this.timeline = options.timeline;
    this.keepSessionOnEnd = options.keepSessionOnEnd;
    this.session = options.session;
    this.audio = options.session.playbackTracks.find(
      ({ track }) => track.kind === "audio",
    )?.track;
    this.video = options.session.playbackTracks.find(
      ({ track }) => track.kind === "video",
    )?.track;
  }

  get isStopped() {
    return this.stopped;
  }

  get isRunning() {
    return this.running != undefined;
  }

  /**
   * Seconds, from the packets (tests/nonstandard/remoteMediaPlayer.test.ts "seeks in %s");
   * a sequential input does not read its end for it: the metadata value or
   * Infinity (tests/nonstandard/remoteMediaPlayerStream.test.ts "duration is the metadata value or Infinity, and the stream end keeps currentTime where playback ended").
   */
  async duration() {
    const session = await this.getOrCreateSession();
    const tracks = session.playbackTracks.map(({ inputTrack }) => inputTrack);
    if (this.sequential) {
      const end = await session.input.getDurationFromMetadata(tracks);
      return end == undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(0, end - session.mediaStartTimestamp);
    }
    const end = await session.input.computeDuration(tracks);
    return Math.max(0, end - session.mediaStartTimestamp);
  }

  /**
   * Read the first packet of every track: a sequential input whose media lies
   * behind what its cache keeps (an MP4 whose moov follows a large mdat)
   * fails here, at creation, instead of at the first play()
   * (tests/nonstandard/remoteMediaPlayerStream.test.ts "an MP4 whose moov follows a large mdat rejects with an error that suggests path, buffer or source").
   */
  async readFirstPackets() {
    const session = await this.getOrCreateSession();
    try {
      for (const runner of session.runners) {
        await runner.sink.getFirstPacket();
      }
    } catch (error) {
      throw describeReadError(error);
    }
  }

  /** Start point for `position` (seconds from the media start), see {@link planSegment}. */
  async locate(position: number) {
    const session = await this.getOrCreateSession();
    return this.planSegment(session, position);
  }

  /**
   * Abort the running run, then start one from `position` (undefined: the
   * beginning), or exactly from `plan` (tests/nonstandard/remoteMediaPlayer.test.ts "an audio packet straddling the end of the video: a seek past the video end %s plays from the reported actual, not from a new lookup of it (no old key frame, no ended video)").
   */
  launch(position: number | undefined, plan?: SegmentPlan): PlaybackRun {
    if (this.stopped) {
      throw new Error("The media source has already been stopped");
    }
    this.abortController?.abort();
    const previous = this.running;
    const abortController = new AbortController();
    this.abortController = abortController;

    const started = createDeferred<number>();
    // Unawaited and aborted: tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "engine: a run aborted while it still waited for the previous run does not dispose the current session (no reopen)"
    started.promise.catch(() => undefined);
    const run: PlaybackRun = {
      started: started.promise,
      settled: undefined as unknown as Promise<void>,
      startupPending: true,
    };

    let session: PlaybackSession | undefined;
    const playback = (async () => {
      await previous?.catch(() => undefined);
      if (abortController.signal.aborted || this.stopped) {
        return;
      }
      session = await this.getOrCreateSession();
      if (abortController.signal.aborted || this.stopped) {
        return;
      }
      await this.run(
        session,
        abortController,
        position,
        (value) => started.resolve(value),
        plan,
      );
    })();

    const observed = playback.then(
      () => {
        started.reject(createAbortError());
      },
      (error) => {
        // play() and onError get the same error (with the stream hint)
        // (tests/nonstandard/remoteMediaPlayerStream.test.ts "a read of dropped bytes while play() starts: play() rejects with the same error onError gets, which suggests path, buffer or source").
        const described = describeReadError(error);
        started.reject(described);
        if (abortController.signal.aborted) {
          return;
        }
        this.onError.execute(described);
        if (run.startupPending) {
          throw described;
        }
      },
    );

    const settled = observed.finally(() => {
      if (this.abortController === abortController) {
        this.abortController = undefined;
      }
      const superseded = this.running !== settled;
      if (!superseded) {
        this.running = undefined;
      }
      // tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "engine: a run aborted while it still waited for the previous run does not dispose the current session (no reopen)"
      if (
        session &&
        (this.stopped ||
          (!this.keepSessionOnEnd && !(superseded && session === this.session)))
      ) {
        this.disposeSession(session);
      }
      // tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "engine: stop() while a run still waits for the previous run releases the current session once both runs end"
      if (this.stopped && !superseded && this.session) {
        this.disposeSession(this.session);
      }
    });
    this.running = settled;
    (run as { settled: Promise<void> }).settled = settled;
    return run;
  }

  /** Abort the running run and wait until it has ended. */
  async halt() {
    this.abortController?.abort();
    await this.running?.catch(() => undefined);
  }

  /** Terminal: abort playback and release the Input. */
  stop() {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.abortController?.abort();
    // Now, not when the run ends: reads in flight are aborted at once
    // (tests/nonstandard/remoteMediaPlayerSource.test.ts "stop() aborts the signal of a read in flight; a read that fails rejects the creation, or pauses with onError while playing, without an unhandled rejection").
    if (this.session) {
      this.disposeSession(this.session);
    }
  }

  /**
   * Replace the input with `source`: open it (the only await), then check and
   * switch in one synchronous step
   * (tests/nonstandard/polyfillMp4WebmReplaceSourceRaces.test.ts "%s while %s: settles as expected, live tracks get RTP and the register serves what the engine plays";
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "engine: replaceSource keeps the old Input open until the switch and releases it once the old run has ended").
   */
  async replaceSource(
    source: ReplayableUserMediaSource,
    {
      validate,
      restart,
      signal,
      kinds,
      onCommit,
    }: {
      validate?: (playbackTracks: PlaybackTrack[]) => void;
      /**
       * Kinds to keep playing, read at the switch
       * (tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "engine: a kind that stopped while the new source opened is not bound, so its codec mismatch cannot stop the remaining track";
       * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "engine: a kind that became live while the new source opened is bound too").
       */
      kinds?: () => PlaybackKind[];
      restart: () => boolean;
      signal?: AbortSignal;
      /** Runs in the same turn as the switch. */
      onCommit?: (playbackTracks: PlaybackTrack[]) => void;
    },
  ) {
    if (this.stopped) {
      throw new Error("The media source has already been stopped");
    }
    // tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "live replace to a source with more kinds: the kind only the new source has is ignored and the live track keeps playing the new source"
    const existing = buildExistingTrackMap(this.audio, this.video);
    // An abort rejects at once, not when the open (file I/O) ends; a session
    // opened after it is disposed
    // (tests/nonstandard/polyfillMp4WebmReplaceSourceRaces.test.ts "%s while %s: settles as expected, live tracks get RTP and the register serves what the engine plays").
    const session = await rejectOnAbort(
      openPlaybackSession(source, this.streamId, {
        existingTracks: existing,
        existingKindsOnly: true,
        allowEmpty: validate != undefined,
      }),
      signal,
      (late) => late.input.dispose(),
    );

    try {
      signal?.throwIfAborted();
      if (this.stopped) {
        throw new Error("The media source has already been stopped");
      }
      const liveKinds = kinds?.();
      if (liveKinds) {
        session.playbackTracks = session.playbackTracks.filter(({ track }) =>
          liveKinds.includes(track.kind as PlaybackKind),
        );
        session.runners = session.runners.filter(({ track }) =>
          liveKinds.includes(track.kind as PlaybackKind),
        );
      }
      validate?.(session.playbackTracks);
      if (session.playbackTracks.length === 0) {
        throw new Error(
          "The media source does not contain playable audio or video tracks",
        );
      }
    } catch (error) {
      session.input.dispose();
      throw error;
    }

    const previousSession = this.session;
    const previousRun = this.running;
    this.abortController?.abort();
    this.source = source;
    this.session = session;
    onCommit?.(session.playbackTracks);
    if (restart()) {
      this.launch(undefined).startupPending = false;
    }
    if (previousSession && previousSession !== session) {
      const dispose = () => previousSession.input.dispose();
      void (previousRun ?? Promise.resolve()).then(dispose, dispose);
    }
  }

  private async run(
    session: PlaybackSession,
    abortController: AbortController,
    from: number | undefined,
    onStarted: (position: number) => void,
    firstPlan?: SegmentPlan,
  ) {
    let position = from;
    let given = firstPlan?.session === session ? firstPlan : undefined;
    do {
      // A sequential input never plans for a position (that lookup reads the
      // end of the video, `audioLeadPacket`): before its first segment started
      // (pause() → play() during the startup, a restart after an error then)
      // nothing was sent, so it starts from the beginning; after that it
      // resumes forward (tests/pbt/remotePlayerStream/remotePlayerStreamProperty.test.ts "%s: pause() before the first segment starts, then play(): starts from the beginning and reads no further than about two seconds past the sent position").
      const plan =
        given ??
        (this.sequential
          ? this.segmentsStarted > 0
            ? await this.planForward(session)
            : await this.planSegment(session, undefined)
          : await this.planSegment(
              session,
              position != undefined && position <= 0 ? undefined : position,
            ));
      given = undefined;
      if (abortController.signal.aborted) {
        return;
      }
      const sourceChanged = this.segmentsStarted > 0;
      this.segmentsStarted += 1;
      const startedAt = this.segmentStartTime(session, plan, sourceChanged);
      this.onSegmentStart.execute(plan.position, startedAt);
      onStarted(plan.position);
      // tests/nonstandard/remoteMediaPlayer.test.ts "a failing runner stops the other tracks too: nothing is sent while paused, and play() after the error keeps one sender per track"
      const segmentAbort = new AbortController();
      const forwardAbort = () => segmentAbort.abort();
      abortController.signal.addEventListener("abort", forwardAbort, {
        once: true,
      });
      const results = await Promise.allSettled(
        session.runners.map((runner, index) => {
          const startPacket = plan.startPackets[index];
          if (startPacket === null) {
            return undefined;
          }
          return runner
            .play({
              startPacket,
              mediaOrigin: plan.mediaOrigin,
              startedAt,
              signal: segmentAbort.signal,
              sourceChanged,
              output: this.outputFor(runner.track),
              timeline: this.timeline,
            })
            .catch((error) => {
              segmentAbort.abort();
              throw error;
            });
        }),
      );
      abortController.signal.removeEventListener("abort", forwardAbort);
      const failure = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      if (failure) {
        throw failure.reason;
      }
      if (abortController.signal.aborted) {
        return;
      }
      if (!this.loop) {
        this.onEnded.execute();
        return;
      }
      position = undefined;
    } while (!abortController.signal.aborted);
  }

  /** performance.now() origin of a new segment (tests/nonstandard/remoteMediaPlayer.test.ts "seek and loop boundaries never overlap the previous audio packet on the receiver's timeline"). */
  private segmentStartTime(
    session: PlaybackSession,
    plan: SegmentPlan,
    sourceChanged: boolean,
  ) {
    let startedAt = performance.now();
    if (this.timeline !== PlaybackTimeline.wallclock || !sourceChanged) {
      return startedAt;
    }
    for (const [index, runner] of session.runners.entries()) {
      const lastEndAt = this.outputs.get(runner.track)?.lastEndAt;
      if (lastEndAt == undefined) {
        continue;
      }
      const first = plan.startPackets[index];
      if (first === null) {
        continue;
      }
      const dueAtMs = first ? (first.timestamp - plan.mediaOrigin) * 1_000 : 0;
      startedAt = Math.max(startedAt, lastEndAt - dueAtMs);
    }
    return startedAt;
  }

  /**
   * The audio packet a segment for `target` starts from when there is no
   * video for it while the audio goes on, else null (the key frame rule):
   * tests/nonstandard/remoteMediaPlayer.test.ts "a seek to a position with no video %s starts from the audio there, and the video joins at its next key frame";
   * tests/nonstandard/remoteMediaPlayer.test.ts "video shorter than audio: a seek past the video end starts from the audio at the requested position and sends no stale video";
   * tests/nonstandard/remoteMediaPlayer.test.ts "video shorter than audio, %s: a seek inside the last video frame keeps the key frame rule and sends the video";
   * tests/nonstandard/remoteMediaPlayer.test.ts "an audio packet straddling the end of the video: a seek past the video end %s plays from the reported actual, not from a new lookup of it (no old key frame, no ended video)";
   * tests/nonstandard/remoteMediaPlayer.test.ts "the last audio packet straddles the end of the video: a seek inside it after the video end starts from that audio packet and sends no video";
   * tests/nonstandard/remoteMediaPlayer.test.ts "video shorter than audio (MP4, the last audio packet has a duration): a seek inside the last audio packet starts from it, and a seek to the very end follows the key frame rule".
   * It reads the last video packet, so a sequential input never gets here:
   * its first segment starts from undefined and the next ones from {@link planForward}
   * (tests/nonstandard/remoteMediaPlayerStream.test.ts "%s: reads the header (and the first fragment) at creation, and while playing no further than about two seconds past the sent position").
   */
  private async audioLeadPacket(
    session: PlaybackSession,
    videoIndex: number,
    audioIndex: number,
    target: number,
  ): Promise<EncodedPacket | null> {
    if (videoIndex < 0 || audioIndex < 0) {
      return null;
    }
    const videoSink = session.runners[videoIndex].sink;
    const audioSink = session.runners[audioIndex].sink;
    const covering = await coveringPacket(audioSink, target);
    if (!covering) {
      return null;
    }
    const firstVideo = await videoSink.getFirstPacket();
    if (firstVideo && target < firstVideo.timestamp) {
      return audioGoesOn(audioSink, covering, target);
    }
    const lastVideo = await videoSink.getPacket(Number.MAX_VALUE);
    if (!lastVideo) {
      return audioGoesOn(audioSink, covering, target);
    }
    const videoEnd = await packetEnd(videoSink, lastVideo);
    if (target < videoEnd) {
      return null;
    }
    const lead =
      covering.timestamp + SEEK_TOLERANCE_SECONDS >= videoEnd
        ? covering
        : ((await audioSink.getNextPacket(covering)) ?? covering);
    return audioGoesOn(audioSink, lead, target);
  }

  /**
   * Resume of a sequential input: the video from its next key frame after the
   * last sent one, the audio from its first packet at or after that key frame
   * (after the last sent one), reading only forward
   * (tests/pbt/remotePlayerStream/remotePlayerStreamProperty.test.ts "pause() → play() resumes at the next key frame with continuous seq / timestamp, and nothing is read while paused").
   */
  private async planForward(session: PlaybackSession): Promise<SegmentPlan> {
    const start = session.mediaStartTimestamp;
    const startPackets: (EncodedPacket | null | undefined)[] =
      session.runners.map(() => null);
    const videoIndex = session.runners.findIndex(
      (runner) => runner.track.kind === "video",
    );
    const audioIndex = session.runners.findIndex(
      (runner) => runner.track.kind !== "video",
    );
    let origin: number | undefined;
    if (videoIndex >= 0) {
      const runner = session.runners[videoIndex];
      const options = { verifyKeyPackets: true };
      const key = runner.lastPacket
        ? await runner.sink.getNextKeyPacket(runner.lastPacket, options)
        : await runner.sink.getFirstKeyPacket(options);
      startPackets[videoIndex] = key;
      origin = key?.timestamp;
    }
    if (audioIndex >= 0) {
      const runner = session.runners[audioIndex];
      let packet = runner.lastPacket
        ? await runner.sink.getNextPacket(runner.lastPacket)
        : await runner.sink.getFirstPacket();
      while (
        packet &&
        origin != undefined &&
        packet.timestamp + SEEK_TOLERANCE_SECONDS < origin
      ) {
        packet = await runner.sink.getNextPacket(packet);
      }
      startPackets[audioIndex] = packet;
      if (origin == undefined && packet) {
        origin = packet.timestamp;
      }
    }
    // Nothing left to send (paused inside the last GOP of a video-only
    // stream, or after the audio ended): the segment ends at once, at the end
    // of what was sent, not at the start of the media
    // (tests/pbt/remotePlayerStream/remotePlayerStreamProperty.test.ts "pause() → play() inside the last GOP of a video-only stream ends where it paused, not at 0").
    const mediaOrigin = origin ?? (await sentEnd(session)) ?? start;
    return {
      startPackets,
      mediaOrigin,
      position: Math.max(0, mediaOrigin - start),
      session,
    };
  }

  private async planSegment(
    session: PlaybackSession,
    position: number | undefined,
  ): Promise<SegmentPlan> {
    const start = session.mediaStartTimestamp;
    if (position == undefined) {
      return {
        startPackets: session.runners.map(() => undefined),
        mediaOrigin: start,
        position: 0,
        session,
      };
    }

    // tests/pbt/remotePlayerSeek/remotePlayerSeekProperty.test.ts "seeking to a reported actual again reports the same actual (tracks of different lengths and starts)"
    const target = start + position + SEEK_TOLERANCE_SECONDS;
    const videoIndex = session.runners.findIndex(
      (runner) => runner.track.kind === "video",
    );
    const audioIndex = session.runners.findIndex(
      (runner) => runner.track.kind !== "video",
    );
    let origin: number;
    let leadIndex: number;
    const startPackets: (EncodedPacket | null | undefined)[] =
      session.runners.map(() => undefined);
    const audioLead = await this.audioLeadPacket(
      session,
      videoIndex,
      audioIndex,
      target,
    );
    if (videoIndex >= 0 && !audioLead) {
      const sink = session.runners[videoIndex].sink;
      const options = { verifyKeyPackets: true };
      const key =
        (await sink.getKeyPacket(target, options)) ??
        (await sink.getFirstKeyPacket(options));
      if (!key) {
        return this.planSegment(session, undefined);
      }
      startPackets[videoIndex] = key;
      origin = key.timestamp;
      leadIndex = videoIndex;
    } else {
      const audioSink = session.runners[audioIndex].sink;
      const packet =
        audioLead ??
        (await coveringPacket(audioSink, target)) ??
        (await audioSink.getPacket(target)) ??
        (await audioSink.getFirstPacket());
      if (!packet) {
        return this.planSegment(session, undefined);
      }
      startPackets[audioIndex] = packet;
      origin = packet.timestamp;
      leadIndex = audioIndex;
    }

    for (const [index, runner] of session.runners.entries()) {
      if (index === leadIndex) {
        continue;
      }
      // tests/nonstandard/remoteMediaPlayer.test.ts "audio shorter than video: a seek past the audio end %s restarts the video at once and resends no stale audio";
      // tests/nonstandard/remoteMediaPlayer.test.ts "audio starting after the video: a seek to the first key frame starts the video at once and the audio from its first packet, without delaying the video"
      startPackets[index] =
        index === videoIndex
          ? await keyPacketAtOrAfter(runner.sink, origin)
          : ((await coveringPacket(runner.sink, origin)) ??
            (await nextPacketAfter(runner.sink, origin)));
    }

    return {
      startPackets,
      mediaOrigin: origin,
      position: Math.max(0, origin - start),
      session,
    };
  }

  private outputFor(track: MediaStreamTrack) {
    let output = this.outputs.get(track);
    if (!output) {
      output = {};
      this.outputs.set(track, output);
    }
    return output;
  }

  private async getOrCreateSession(): Promise<PlaybackSession> {
    for (;;) {
      if (this.session) {
        return this.session;
      }
      const source = this.source;
      const session = await openPlaybackSession(source, this.streamId, {
        existingTracks: buildExistingTrackMap(this.audio, this.video),
      });
      if (this.stopped) {
        session.input.dispose();
        throw createAbortError();
      }
      if (this.session || this.source !== source) {
        // tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "engine: a switch committed while a run reopens the old source keeps the new source"
        session.input.dispose();
        continue;
      }
      this.session = session;
      return session;
    }
  }

  private disposeSession(session: PlaybackSession) {
    session.input.dispose();
    if (this.session === session) {
      this.session = undefined;
    }
  }
}

export class TrackPlaybackRunner {
  readonly sink: EncodedPacketSink;
  /** The last packet written as RTP (where a sequential input resumes). */
  lastPacket?: EncodedPacket;
  private readonly props: PlaybackTrack & { mediaStartTimestamp: number };

  constructor(props: PlaybackTrack & { mediaStartTimestamp: number }) {
    this.props = props;
    this.sink = new EncodedPacketSink(props.inputTrack);
  }

  get track() {
    return this.props.track;
  }

  async play({
    startPacket,
    mediaOrigin,
    startedAt,
    signal,
    sourceChanged,
    output,
    timeline,
  }: {
    startPacket: EncodedPacket | undefined;
    mediaOrigin: number;
    startedAt: number;
    signal: AbortSignal;
    sourceChanged: boolean;
    output: TrackOutput;
    timeline: PlaybackTimeline;
  }) {
    const codec = this.requireNegotiatedCodec();
    const packetizer = this.getPacketizer(codec, output);
    let sourceChangeNotified = false;

    try {
      for await (const packet of this.sink.packets(startPacket, undefined, {
        verifyKeyPackets: this.props.track.kind === "video",
      })) {
        signal.throwIfAborted?.();

        const dueAtMs = (packet.timestamp - mediaOrigin) * 1_000;
        const remainingMs = dueAtMs - (performance.now() - startedAt);
        if (remainingMs > 0) {
          await wait(remainingMs, undefined, { signal });
        }

        const rtpTimestamp = toRtpTimestamp(
          packet.timestamp,
          this.props.mediaStartTimestamp,
          codec.clockRate,
        );
        const packets = packetizer.packetize(packet, rtpTimestamp);
        if (packets.length === 0) {
          continue;
        }

        const scheduledAt = startedAt + dueAtMs;
        if (sourceChanged && !sourceChangeNotified) {
          if (timeline === PlaybackTimeline.wallclock) {
            this.props.track.notifySourceChanged(packets[0].header, {
              timestampStep: wallclockTimestampStep(
                output,
                scheduledAt,
                codec.clockRate,
              ),
            });
          } else {
            // tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "live VP8 → VP8: the track keeps running, output seq / timestamp / PictureID continue and the first new frame is a key frame"
            this.props.track.notifySourceChanged(packets[0].header);
          }
          sourceChangeNotified = true;
        }
        output.lastScheduledAt = scheduledAt;
        // tests/nonstandard/remoteMediaPlayer.test.ts "seek and loop boundaries never overlap the previous audio packet on the receiver's timeline"
        const durationMs =
          packet.duration > 0
            ? packet.duration * 1_000
            : (output.lastDurationMs ?? 0);
        output.lastDurationMs = durationMs;
        output.lastEndAt = scheduledAt + durationMs;

        for (const rtpPacket of packets) {
          this.props.track.writeRtp(rtpPacket);
        }
        this.lastPacket = packet;
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        return;
      }
      throw error;
    }
  }

  private getPacketizer(codec: RTCRtpCodecParameters, output: TrackOutput) {
    // RTCRtpSender assigns a new codec object on every offer/answer (and the
    // payload type may only be filled in after playback started), so compare
    // by value; identity would reset PictureID at the next loop.
    // Raw fmtp is not compared either: answers may add parameters such as VP8
    // max-fs / max-fr that do not change the packetizer output.
    // H264: a replaced source with other SPS / PPS (avcC) needs a new packetizer.
    const codecKey =
      packetizerStateKey({ codec, sourceCodec: this.props.sourceCodec }) +
      (this.props.sourceCodec === "avc"
        ? `|${descriptionHex(this.props.decoderDescription)}`
        : "");
    if (output.packetizer?.codecKey !== codecKey) {
      output.packetizer = {
        codecKey,
        packetizer: createPacketizer({
          codec,
          sourceCodec: this.props.sourceCodec,
          decoderDescription: this.props.decoderDescription,
        }),
      };
    }
    return output.packetizer.packetizer;
  }

  private requireNegotiatedCodec() {
    const codec = this.props.track.codec;
    if (!codec) {
      throw new Error(
        `Cannot start ${this.props.track.kind} playback before the track is attached to an RTCRtpSender`,
      );
    }
    assertPlaybackCodec(this.props, codec);
    return codec;
  }
}

/** Throws when `codec` cannot carry the source (tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "rejects a codec mismatch, a missing kind and an unreadable source, and keeps playing the current source"). */
export function assertPlaybackCodec(
  playbackTrack: Pick<
    PlaybackTrack,
    "track" | "sourceCodec" | "decoderDescription" | "sourceChannels"
  >,
  codec: RTCRtpCodecParameters,
) {
  const kind = playbackTrack.track.kind;
  const expectedMimeType = normalizeCodecMimeType(
    toSupportedMimeType(playbackTrack.sourceCodec),
  );
  const negotiatedMimeType = normalizeCodecMimeType(codec.mimeType);
  if (negotiatedMimeType !== expectedMimeType) {
    throw new Error(
      `Input ${kind} codec ${expectedMimeType} does not match negotiated codec ${codec.mimeType}`,
    );
  }

  const expectedClockRate = kind === "audio" ? 48_000 : 90_000;
  if (codec.clockRate !== expectedClockRate) {
    throw new Error(
      `Input ${kind} clock rate ${expectedClockRate} does not match negotiated clock rate ${codec.clockRate}`,
    );
  }

  assertCodecParameters({
    trackKind: kind === "audio" ? "audio" : "video",
    codec,
    sourceCodec: playbackTrack.sourceCodec,
    decoderDescription: playbackTrack.decoderDescription,
    sourceChannels: playbackTrack.sourceChannels,
  });
}

/** Open `source` and pick its playback tracks; `existingTracks` are re-bound to it. */
export async function openPlaybackSession(
  source: PlaybackSource,
  streamId: string,
  {
    existingTracks,
    existingKindsOnly = false,
    allowEmpty = false,
  }: {
    /** tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "a new source without any live kind rejects with NotFoundError and keeps playing" */
    allowEmpty?: boolean;
    existingTracks?: Partial<Record<PlaybackKind, MediaStreamTrack>>;
    /** tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "live replace to a source with more kinds: the kind only the new source has is ignored and the live track keeps playing the new source" */
    existingKindsOnly?: boolean;
  } = {},
): Promise<PlaybackSession> {
  // Synchronous: a range source is acquired in the caller's turn.
  const input = createInput(source);
  try {
    if (!(await input.canRead())) {
      throw new Error("Only MP4 and WebM file playback is supported");
    }

    const playbackTracks = await selectPlaybackTracks(
      input,
      streamId,
      existingTracks,
      existingKindsOnly,
    );
    if (playbackTracks.length === 0) {
      if (!allowEmpty) {
        throw new Error(
          "The media source does not contain playable audio or video tracks",
        );
      }
      return { input, mediaStartTimestamp: 0, playbackTracks, runners: [] };
    }

    const mediaStartTimestamp = await input.getFirstTimestamp(
      playbackTracks.map(({ inputTrack }) => inputTrack),
    );

    return {
      input,
      mediaStartTimestamp,
      playbackTracks,
      runners: playbackTracks.map(
        (playbackTrack) =>
          new TrackPlaybackRunner({ mediaStartTimestamp, ...playbackTrack }),
      ),
    };
  } catch (error) {
    input.dispose();
    throw describeReadError(error);
  }
}

async function selectPlaybackTracks(
  input: Input,
  streamId: string,
  existingTracks: Partial<Record<PlaybackKind, MediaStreamTrack>> = {},
  existingKindsOnly = false,
) {
  const wanted = (kind: PlaybackKind) =>
    !existingKindsOnly || existingTracks[kind] != undefined;
  const videoCandidate = await input.getPrimaryVideoTrack();
  const primaryVideoTrack = wanted("video") ? videoCandidate : null;
  const audioCandidate = videoCandidate
    ? ((await videoCandidate.getPrimaryPairableAudioTrack()) ??
      (await input.getPrimaryAudioTrack()))
    : await input.getPrimaryAudioTrack();
  const primaryAudioTrack = wanted("audio") ? audioCandidate : null;

  const playbackTracks: PlaybackTrack[] = [];
  if (primaryAudioTrack) {
    playbackTracks.push(
      await createPlaybackTrack(
        primaryAudioTrack,
        streamId,
        existingTracks.audio,
      ),
    );
  }
  if (primaryVideoTrack) {
    playbackTracks.push(
      await createPlaybackTrack(
        primaryVideoTrack,
        streamId,
        existingTracks.video,
      ),
    );
  }

  if (!videoCandidate && !audioCandidate && wanted("audio")) {
    const fallbackAudioTrack = await input.getPrimaryAudioTrack();
    if (fallbackAudioTrack) {
      playbackTracks.push(
        await createPlaybackTrack(
          fallbackAudioTrack,
          streamId,
          existingTracks.audio,
        ),
      );
    }
  }

  return playbackTracks;
}

async function createPlaybackTrack(
  inputTrack: InputAudioTrack | InputVideoTrack,
  streamId: string,
  track?: MediaStreamTrack,
): Promise<PlaybackTrack> {
  const sourceCodec = await requireSupportedCodec(inputTrack);
  const decoderConfig = await inputTrack.getDecoderConfig();
  const kind = inputTrack.isAudioTrack() ? "audio" : "video";

  return {
    inputTrack,
    sourceCodec,
    decoderDescription:
      decoderConfig && "description" in decoderConfig
        ? (decoderConfig.description ?? null)
        : null,
    sourceChannels:
      decoderConfig && "numberOfChannels" in decoderConfig
        ? decoderConfig.numberOfChannels
        : undefined,
    track:
      track ??
      new MediaStreamTrack({
        kind,
        streamId,
        codec: codecParametersForSource(
          sourceCodec,
          decoderConfig && "description" in decoderConfig
            ? (decoderConfig.description ?? null)
            : null,
        ),
      }),
  };
}

function codecParametersForSource(
  sourceCodec: SupportedSourceCodec,
  decoderDescription?:
    | ArrayBufferLike
    | ArrayBufferView<ArrayBufferLike>
    | null,
) {
  switch (sourceCodec) {
    case "avc": {
      const profileLevelId = getH264ProfileLevelId(decoderDescription);
      if (!profileLevelId) {
        return useH264();
      }
      return useH264({
        parameters: `profile-level-id=${profileLevelId};packetization-mode=1;level-asymmetry-allowed=1`,
      });
    }
    case "vp8":
      return useVP8();
    case "vp9":
      return useVP9();
    case "av1":
      return useAV1X();
    case "opus":
      return useOPUS();
  }
}

async function requireSupportedCodec(inputTrack: InputTrack) {
  const codec = await inputTrack.getCodec();
  if (codec && supportedSourceCodecs.includes(codec as SupportedSourceCodec)) {
    return codec as SupportedSourceCodec;
  }

  const codecLabel =
    codec ??
    (await inputTrack.getCodecParameterString()) ??
    String((await inputTrack.getInternalCodecId()) ?? "unknown");

  throw new Error(
    `Unsupported ${inputTrack.type} codec "${codecLabel}". File playback supports H264, VP8, VP9, AV1, and Opus only.`,
  );
}

/** `path` / `buffer` of the public options (a buffer is shared, not copied). */
export function toReplayableSource(
  options:
    | { path: string }
    | { buffer: Buffer | ArrayBuffer | ArrayBufferView },
): ReplayableUserMediaSource {
  if ("path" in options && typeof options.path === "string") {
    return { path: options.path };
  }
  return { buffer: toBuffer((options as { buffer: Buffer }).buffer) };
}

const MEDIA_FORMATS = [MP4, WEBM];
const ignoreUnhandledError = () => undefined;

/**
 * One Input per open, reading only what the demuxer asks for (and the
 * source's bounded cache): tests/nonstandard/fileInputMemory.test.ts "%s: GC'd arrayBuffers stay under the cache bound while a 256 MiB file plays".
 */
function createInput(source: PlaybackSource): Input {
  if (typeof source.path === "string") {
    return new Input({
      source: new FilePathSource(resolveUserMediaPath(source.path), {
        maxCacheSize: FILE_CACHE_BYTES,
        handleUnhandledError: ignoreUnhandledError,
      }),
      formats: MEDIA_FORMATS,
    });
  }
  if (source.buffer != undefined) {
    return new Input({
      source: new BufferSource(source.buffer),
      formats: MEDIA_FORMATS,
    });
  }
  if (source.range != undefined) {
    return createRangeInput(source.range);
  }
  return new Input({
    source: new ReadableStreamSource(source.sequential.open(), {
      maxCacheSize: SEQUENTIAL_CACHE_BYTES,
      handleUnhandledError: ignoreUnhandledError,
    }),
    formats: MEDIA_FORMATS,
  });
}

/**
 * A CustomSource of its own per Input, with its own AbortController: the
 * dispose of an old Input never stops a newer one
 * (tests/nonstandard/remoteMediaPlayerSource.test.ts "stop() aborts the signal of a read in flight; a read that fails rejects the creation, or pauses with onError while playing, without an unhandled rejection").
 */
function createRangeInput(range: RangeMediaSource) {
  const release = range.acquire?.();
  const controller = new AbortController();
  const openStreams = new Set<() => void>();
  try {
    return new Input({
      source: new CustomSource({
        getSize: () => range.size,
        read: async (start, end) => {
          const data = await range.read(start, end, {
            signal: controller.signal,
          });
          if (isNodeReadable(data) || data instanceof ReadableStream) {
            return readRange(
              isNodeReadable(data) ? toWebStream(data) : data,
              end - start,
              openStreams,
            );
          }
          return data;
        },
        dispose: () => {
          controller.abort();
          for (const close of [...openStreams]) {
            close();
          }
          release?.();
        },
        maxCacheSize: FILE_CACHE_BYTES,
        prefetchProfile: "fileSystem",
        handleUnhandledError: ignoreUnhandledError,
      }),
      formats: MEDIA_FORMATS,
    });
  } catch (error) {
    release?.();
    throw error;
  }
}

/**
 * `length` bytes of `source`, which is closed as soon as they are read:
 * mediabunny's CustomSource reads a returned stream only up to the requested
 * end and then just releases its reader (also when it throws), so a Node
 * `Readable` (`fs` / GCS `createReadStream`) or a fetch body would stay open
 * until GC. Streams still open when the Input is disposed are closed through
 * `openStreams` (tests/nonstandard/remoteMediaPlayerSource.test.ts "every stream read returns (%s) is closed once its range is read, without waiting for stop() or GC").
 */
function readRange(
  source: ReadableStream<Uint8Array>,
  length: number,
  openStreams: Set<() => void>,
) {
  const reader = source.getReader();
  let remaining = length;
  const close = () => {
    if (!openStreams.delete(close)) {
      return;
    }
    void reader.cancel().catch(ignoreUnhandledError);
  };
  openStreams.add(close);
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let result: Awaited<ReturnType<typeof reader.read>>;
        try {
          result = await reader.read();
        } catch (error) {
          openStreams.delete(close);
          controller.error(error);
          return;
        }
        if (result.done) {
          openStreams.delete(close);
          controller.close();
          return;
        }
        const chunk =
          result.value.byteLength > remaining
            ? result.value.subarray(0, remaining)
            : result.value;
        remaining -= chunk.byteLength;
        controller.enqueue(chunk);
        if (remaining <= 0) {
          close();
          controller.close();
        }
      },
      cancel(reason) {
        if (openStreams.delete(close)) {
          return reader.cancel(reason).catch(ignoreUnhandledError);
        }
      },
    },
    { highWaterMark: 0 },
  );
}

export function resolveUserMediaPath(path: string) {
  if (path === "~") {
    return homedir();
  }
  if (path.startsWith("~/")) {
    return resolve(homedir(), path.slice(2));
  }
  return isAbsolute(path) ? path : resolve(path);
}

export function buildExistingTrackMap(
  audio?: MediaStreamTrack,
  video?: MediaStreamTrack,
): Partial<Record<PlaybackKind, MediaStreamTrack>> {
  return {
    ...(audio ? { audio } : {}),
    ...(video ? { video } : {}),
  };
}

function assertCodecParameters({
  trackKind,
  codec,
  sourceCodec,
  decoderDescription,
  sourceChannels,
}: {
  trackKind: PlaybackKind;
  codec: RTCRtpCodecParameters;
  sourceCodec: SupportedSourceCodec;
  decoderDescription?:
    | ArrayBufferLike
    | ArrayBufferView<ArrayBufferLike>
    | null;
  sourceChannels?: number;
}) {
  if (sourceCodec === "opus" && sourceChannels && codec.channels != undefined) {
    if (codec.channels !== sourceChannels) {
      throw new Error(
        `Input ${trackKind} channels ${sourceChannels} do not match negotiated channels ${codec.channels}`,
      );
    }
    return;
  }

  if (sourceCodec !== "avc") {
    // mediabunny exposes codec-specific decoder configuration for H264 only here.
    return;
  }

  const negotiatedParameters = codecParametersFromString(
    codec.parameters ?? "",
  );
  const negotiatedPacketizationMode = Number(
    negotiatedParameters["packetization-mode"] ?? 1,
  );
  if (negotiatedPacketizationMode !== 1) {
    throw new Error(
      `Input ${trackKind} packetization-mode 1 does not match negotiated packetization-mode ${negotiatedPacketizationMode}`,
    );
  }

  const sourceProfileLevelId = getH264ProfileLevelId(decoderDescription);
  const negotiatedProfileLevelId = normalizeOptionalHexParameter(
    negotiatedParameters["profile-level-id"],
  );

  if (!sourceProfileLevelId) {
    return;
  }

  if (!negotiatedProfileLevelId) {
    throw new Error(
      `Input ${trackKind} profile-level-id ${sourceProfileLevelId} does not match negotiated profile-level-id <missing>`,
    );
  }

  // The profile decides whether the receiver can decode the file; the level
  // may differ (a level 1.3 `42c00d` MP4 is sent as the `42e01f` a browser
  // answers with), as negotiation pairs them (`isSameH264Profile`).
  if (!isSameH264Profile(sourceProfileLevelId, negotiatedProfileLevelId)) {
    throw new Error(
      `Input ${trackKind} profile-level-id ${sourceProfileLevelId} does not match negotiated profile-level-id ${negotiatedProfileLevelId}`,
    );
  }
  // A level above the answer's is still sent: a pre-encoded file cannot lower
  // its level, and browsers answer level 3.1 whatever they decode (a 1080p
  // file is level 4.0 or more), so it is logged, not rejected
  // (tests/nonstandard/userMedia.test.ts "a source level above the negotiated H264 level is sent and logged").
  if (exceedsH264Level(sourceProfileLevelId, negotiatedProfileLevelId)) {
    log(
      `Input ${trackKind} profile-level-id ${sourceProfileLevelId} has a higher level than negotiated profile-level-id ${negotiatedProfileLevelId}; a receiver that enforces its level may fail to decode it`,
    );
  }
}

function getH264ProfileLevelId(
  decoderDescription?:
    | ArrayBufferLike
    | ArrayBufferView<ArrayBufferLike>
    | null,
) {
  if (!decoderDescription) {
    return undefined;
  }

  const description = toDescriptionBuffer(decoderDescription);
  if (description.length < 4) {
    throw new Error("invalid H264 decoder configuration");
  }

  return description.subarray(1, 4).toString("hex");
}

function descriptionHex(
  decoderDescription?:
    | ArrayBufferLike
    | ArrayBufferView<ArrayBufferLike>
    | null,
) {
  return decoderDescription
    ? toDescriptionBuffer(decoderDescription).toString("hex")
    : "";
}

function normalizeOptionalHexParameter(value: unknown) {
  return typeof value === "string" ? value.toLowerCase() : undefined;
}

function toRtpTimestamp(
  packetTimestamp: number,
  mediaStartTimestamp: number,
  clockRate: number,
) {
  const relativeSeconds = Math.max(0, packetTimestamp - mediaStartTimestamp);
  return Math.round(relativeSeconds * clockRate) >>> 0;
}

/** Packet playing at `timestamp`, or null. */
async function coveringPacket(sink: EncodedPacketSink, timestamp: number) {
  const packet = await sink.getPacket(timestamp);
  if (!packet) {
    return null;
  }
  const end = await packetEnd(sink, packet);
  return end + SEEK_TOLERANCE_SECONDS >= timestamp ? packet : null;
}

/** End of `packet` in seconds (also without a known duration). */
/** The end of the last packet sent on any track, reading only forward (a sequential input). */
async function sentEnd(session: PlaybackSession) {
  let end: number | undefined;
  for (const runner of session.runners) {
    const last = runner.lastPacket;
    if (!last) {
      continue;
    }
    const lastEnd =
      last.duration > 0
        ? last.timestamp + last.duration
        : ((await runner.sink.getNextPacket(last))?.timestamp ??
          last.timestamp);
    end = Math.max(end ?? lastEnd, lastEnd);
  }
  return end;
}

async function packetEnd(sink: EncodedPacketSink, packet: EncodedPacket) {
  if (packet.duration > 0) {
    return packet.timestamp + packet.duration;
  }
  const next = await sink.getNextPacket(packet);
  if (next) {
    return next.timestamp;
  }
  // tests/nonstandard/remoteMediaPlayer.test.ts "video shorter than audio, %s: a seek inside the last video frame keeps the key frame rule and sends the video"
  const previous = await sink.getPacket(packet.timestamp - 1e-7);
  if (previous && previous.timestamp < packet.timestamp) {
    return packet.timestamp + (packet.timestamp - previous.timestamp);
  }
  return packet.timestamp;
}

/** `packet` when the audio goes on from it past `target`, else null. */
async function audioGoesOn(
  sink: EncodedPacketSink,
  packet: EncodedPacket,
  target: number,
) {
  if ((await packetEnd(sink, packet)) > target) {
    return packet;
  }
  return (await sink.getNextPacket(packet)) ? packet : null;
}

async function keyPacketAtOrAfter(sink: EncodedPacketSink, timestamp: number) {
  const options = { verifyKeyPackets: true };
  const atOrBefore = await sink.getKeyPacket(timestamp, options);
  if (
    atOrBefore &&
    atOrBefore.timestamp + SEEK_TOLERANCE_SECONDS >= timestamp
  ) {
    return atOrBefore;
  }
  const before = await sink.getPacket(timestamp);
  return before
    ? sink.getNextKeyPacket(before, options)
    : sink.getFirstKeyPacket(options);
}

async function nextPacketAfter(sink: EncodedPacketSink, timestamp: number) {
  const before = await sink.getPacket(timestamp);
  return before ? sink.getNextPacket(before) : sink.getFirstPacket();
}

/**
 * RTP ticks from the last written packet to a new segment's first packet
 * (tests/pbt/wallclockTimestampStep/wallclockTimestampStepProperty.test.ts "上限 2^31 - 1 で削った分は次の境界で取り戻す (約 7 時間の pause の 90 kHz 映像)";
 * tests/pbt/wallclockTimestampStep/wallclockTimestampStepProperty.test.ts "戻れない境界で足した分は次の境界で差し引く").
 */
export function wallclockTimestampStep(
  output: TrackOutput,
  scheduledAt: number,
  clockRate: number,
) {
  if (output.lastScheduledAt == undefined) {
    return 1;
  }
  const wanted =
    Math.round(((scheduledAt - output.lastScheduledAt) / 1_000) * clockRate) -
    (output.timestampAhead ?? 0);
  const step = Math.min(Math.max(1, wanted), 0x7fff_ffff);
  output.timestampAhead = step - wanted;
  return step;
}

export function isAbortError(error: unknown) {
  return (
    error instanceof Error &&
    (error.name === "AbortError" ||
      error.message === "The operation was aborted")
  );
}

export function createAbortError(message = "The operation was aborted") {
  return new DOMException(message, "AbortError");
}

export function toError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * A `stream` read that needs bytes the sequential cache has dropped becomes
 * an error that names the inputs that can read it
 * (tests/nonstandard/remoteMediaPlayerStream.test.ts "an MP4 whose moov follows a large mdat rejects with an error that suggests path, buffer or source").
 */
export function describeReadError(error: unknown) {
  const cause = toError(error);
  if (!cause.message.includes("already-evicted")) {
    return cause;
  }
  return new Error(
    "A stream input is read once from the start, and this file needs bytes it has already dropped " +
      "(an MP4 whose moov is at the end, or key frames / tracks farther apart than the stream cache): " +
      "use path, buffer or source instead",
    { cause },
  );
}

function toDescriptionBuffer(
  decoderDescription: ArrayBufferLike | ArrayBufferView<ArrayBufferLike>,
) {
  if (ArrayBuffer.isView(decoderDescription)) {
    return Buffer.from(
      decoderDescription.buffer,
      decoderDescription.byteOffset,
      decoderDescription.byteLength,
    );
  }

  return Buffer.from(decoderDescription);
}

/** `promise`, or `signal.reason` as soon as it aborts (`onLate` gets a value that arrives after that). */
function rejectOnAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onLate: (value: T) => void,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  return new Promise<T>((resolveValue, rejectValue) => {
    const onAbort = () => {
      rejectValue(signal.reason);
      promise.then(onLate, () => undefined);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolveValue(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        rejectValue(error);
      },
    );
  });
}

function createDeferred<T>() {
  let resolveValue!: (value: T) => void;
  let rejectValue!: (reason?: unknown) => void;
  let settled = false;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolveValue = innerResolve;
    rejectValue = innerReject;
  });
  return {
    promise,
    resolve: (value: T) => {
      if (!settled) {
        settled = true;
        resolveValue(value);
      }
    },
    reject: (reason?: unknown) => {
      if (!settled) {
        settled = true;
        rejectValue(reason);
      }
    },
  };
}
