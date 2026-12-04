import type { Readable } from "stream";

import { createWebRtcDomException, OverconstrainedError } from "../../errors";
import { RTCRtpCodecParameters } from "../../media/parameters";
import { type MediaStreamTrack, setTrackSourceCodecs } from "../../media/track";
import {
  assertPlaybackCodec,
  createFileMediaPlayer,
  type PlaybackTrack,
} from "../../nonstandard/userMedia";
import type {
  MediaGetUserMediaRequest,
  MediaKind,
  MediaRegister,
  MediaRegisterCommonOptions,
} from "../mediaRegister";
import {
  type RtpCodecFromMimeTypeOptions,
  rtpCodecFromMimeType,
} from "../rtpCodec";
import {
  type BinaryLike,
  isWebmContainer,
  readEntireStream,
  toBuffer,
} from "../sourceIo";
import { bindOwnTrackStop } from "../trackStop";

/**
 * Input of {@link createMp4WebmRegister} and
 * {@link Mp4WebmRegister.replaceSource}: exactly one of `path`, `binary` or
 * `stream`. A `stream` is read to the end (and buffered) when the source is
 * opened.
 */
export type Mp4WebmSource =
  | { path: string; binary?: never; stream?: never }
  | { path?: never; binary: BinaryLike; stream?: never }
  | {
      path?: never;
      binary?: never;
      stream: Readable | ReadableStream<Uint8Array>;
    };

export type Mp4WebmCodecHint =
  | string
  | RtpCodecFromMimeTypeOptions
  | RTCRtpCodecParameters;

export type CreateMp4WebmRegisterOptions = Mp4WebmSource &
  MediaRegisterCommonOptions & {
    loop?: boolean;
    /**
     * RTP codecs advertised on acquired tracks.
     * Omitted kinds are filled from the container via mediabunny.
     */
    codecs?: {
      audio?: Mp4WebmCodecHint;
      video?: Mp4WebmCodecHint;
    };
  };

/** Options of {@link Mp4WebmRegister.replaceSource}. */
export interface Mp4WebmReplaceSourceOptions {
  /**
   * Cancels the replacement (`AbortError`, whatever `signal.reason` is); the
   * current source keeps playing. Only effective before the switch is
   * committed: once playback switched, the call resolves.
   */
  signal?: AbortSignal;
}

/** The register {@link createMp4WebmRegister} returns. */
export interface Mp4WebmRegister extends MediaRegister {
  /**
   * Replace the input source (`path` / `binary` / `stream`). Tracks already
   * acquired through `getUserMedia` keep running and continue with the new
   * source from its beginning; no `replaceTrack` or renegotiation is needed.
   *
   * - No live track (before the first `getUserMedia`, after `prepare` only,
   *   or after every acquired track stopped): resolves at once without
   *   opening anything; the next `prepare` / `getUserMedia` opens the new
   *   source and `kinds` / `mimeType` follow it.
   * - Live tracks: the new source is opened and checked first, then playback
   *   switches at a segment boundary. RTP sequence numbers / timestamps and
   *   the VP8 PictureID continue, and the first video frame is the new
   *   source's first key frame. The register's `loop` applies to the new
   *   source; playback restarts even if the old one had already ended.
   *   The new source must contain every live kind (`NotFoundError`) with the
   *   same codec as the live track: mime type, clock rate, Opus channels,
   *   H264 `packetization-mode` / `profile-level-id`, and the `codecs` hint
   *   (`OverconstrainedError` with constraint `mimeType`). Kinds only the new
   *   source has are ignored, and kinds without a live track are no longer
   *   served (they leave `kinds`; `getUserMedia` for them rejects with
   *   `NotFoundError`), whatever their codec in the new source among the
   *   supported ones (H.264, VP8, VP9, AV1, Opus). To switch codecs, create a
   *   new register / track and use `RTCRtpSender.replaceTrack`.
   * - Unreadable or unsupported files reject with `NotReadableError`. This
   *   includes a new source with a track of an unsupported codec (for example
   *   AAC) in a kind the register has, even when that kind is not live: the
   *   same file fails when the register opens it first.
   * - On any rejection the current source keeps playing.
   * - A newer call, `options.signal` or `register.stop()` cancels a pending
   *   call with `AbortError` (a pending `stream` read stops too), whatever
   *   the abort reason. Cancellation is only possible before the switch is
   *   committed: the checks and the switch run in one synchronous step after
   *   the new source opened, and a call whose switch happened resolves even
   *   if it is aborted afterwards. After `stop()` there is no live track, so
   *   a call switches lazily.
   *
   * There is no end-of-media notification yet, so a playlist has to schedule
   * the next `replaceSource` itself.
   */
  replaceSource(
    source: Mp4WebmSource,
    options?: Mp4WebmReplaceSourceOptions,
  ): Promise<void>;
  /**
   * Stops every acquired track and releases the player (called by the
   * polyfill's uninstall). Pending `prepare` / `getUserMedia` / `replaceSource`
   * calls reject with `AbortError`. Not terminal: the register can be
   * installed again, and the next `prepare` / `getUserMedia` opens the current
   * source again (a `stream` source only if it was read to the end before).
   */
  stop(): void;
}

type FilePlayer = Awaited<ReturnType<typeof createFileMediaPlayer>>;
type ResolvedFile = { path: string } | { buffer: Buffer };

/**
 * Synchronous factory. Container I/O and player setup run in `prepare` /
 * `createTracks`, so install does not open files or consume live streams.
 * The source can be replaced later with {@link Mp4WebmRegister.replaceSource}.
 */
export function createMp4WebmRegister(
  options: CreateMp4WebmRegisterOptions,
): Mp4WebmRegister {
  let source: Mp4WebmSource = pickSource(options);
  let mimeType = initialMimeType(source);
  const kinds: MediaKind[] = [...initialKinds(source)];
  let playerPromise: Promise<FilePlayer> | undefined;
  let resolvedFile: ResolvedFile | undefined;
  /** Bumped when the source changes; stale player setups are discarded. */
  let sourceGeneration = 0;
  let started = false;
  /**
   * Bumped by stop(). stop() is not terminal (uninstall, then install again
   * reuses the register, as the other registers): it only cancels what is in
   * flight, and requests made before it must not create a player after it.
   */
  let stopGeneration = 0;
  const liveTracks = new Set<MediaStreamTrack>();
  let ioAbort = new AbortController();
  let pendingReplace: AbortController | undefined;

  const register: Mp4WebmRegister = {
    get mimeType() {
      return mimeType;
    },
    get kinds() {
      return kinds;
    },
    deviceId: options.deviceId,
    groupId: options.groupId,
    label: options.label,
    async prepare() {
      await getPlayer();
    },
    async createTracks(request: MediaGetUserMediaRequest) {
      const stopAt = stopGeneration;
      const player = await getPlayer(request.signal);
      if (stopAt !== stopGeneration) {
        // stop() came while this request waited: do not start a player after it.
        throw createWebRtcDomException(
          "AbortError",
          "the mp4/webm register has been stopped",
        );
      }
      const sourceTrack =
        request.kind === "audio" ? player.audio : player.video;
      if (!sourceTrack || !kinds.includes(request.kind)) {
        throw createWebRtcDomException(
          "NotFoundError",
          `mp4/webm source has no ${request.kind} track`,
        );
      }
      const track = sourceTrack.clone();
      applyInspectedOrExplicitCodec(
        sourceTrack,
        track,
        request.kind,
        options.codecs?.[request.kind],
      );
      liveTracks.add(track);
      bindOwnTrackStop(track, () => {
        liveTracks.delete(track);
        if (liveTracks.size === 0) {
          releasePlayer();
        }
      });
      if (!started) {
        started = true;
        void player.start().catch(() => undefined);
      }
      return [track];
    },
    async replaceSource(next, replaceOptions = {}) {
      const nextSource = pickSource(next as CreateMp4WebmRegisterOptions);
      if (replaceOptions.signal?.aborted) {
        throw toAbortError(replaceOptions.signal.reason);
      }

      pendingReplace?.abort(
        createWebRtcDomException(
          "AbortError",
          "replaced by a newer replaceSource call",
        ),
      );
      const controller = new AbortController();
      pendingReplace = controller;
      const onAbort = () => controller.abort(replaceOptions.signal?.reason);
      replaceOptions.signal?.addEventListener("abort", onAbort, {
        once: true,
      });
      try {
        let file: ResolvedFile | undefined;
        // A player swap while the source opened (all tracks stopped, then a
        // new `getUserMedia` created another player) retries on the new player.
        for (;;) {
          const current = playerPromise;
          if (liveTracks.size === 0 || !current) {
            // Nothing is playing: switch lazily, without opening the source.
            switchLazily(nextSource, file);
            return;
          }

          const player = await current;
          file ??= await resolveFile(nextSource, controller.signal).catch(
            (error) => {
              throw mapMediaIoError(error);
            },
          );
          controller.signal.throwIfAborted();
          if (liveTracks.size === 0) {
            // The last track stopped meanwhile: nothing is playing any more.
            switchLazily(nextSource, file);
            return;
          }
          if (playerPromise !== current) {
            // Another player took over: switch that one instead.
            continue;
          }
          const resolved = file;
          try {
            // The engine checks and switches synchronously after opening the
            // source; the register's state is committed in that same turn
            // (onCommit), so it always names what the engine plays. Once
            // committed, the call resolves even if it is aborted later.
            await player.replaceSource(resolved, {
              validate: (playbackTracks) =>
                validateReplacement(player, playbackTracks),
              restart: () => liveTracks.size > 0,
              signal: controller.signal,
              // Kinds without a live track are not checked: they leave the register.
              kinds: liveKinds,
              onCommit: (playbackTracks) =>
                commitReplacement(nextSource, resolved, playbackTracks),
            });
            return;
          } catch (error) {
            if (controller.signal.aborted) {
              throw error;
            }
            if (liveTracks.size === 0) {
              // The player was stopped concurrently: same as nothing playing.
              switchLazily(nextSource, file);
              return;
            }
            if (playerPromise !== current) {
              continue;
            }
            throw mapMediaIoError(error);
          }
        }
      } catch (error) {
        // Whatever the abort reason (a user `signal.reason`, a newer call,
        // stop()) or where it surfaced (stream read, engine), a cancelled
        // call rejects with AbortError.
        if (controller.signal.aborted) {
          throw toAbortError(controller.signal.reason);
        }
        throw error;
      } finally {
        replaceOptions.signal?.removeEventListener("abort", onAbort);
        if (pendingReplace === controller) {
          pendingReplace = undefined;
        }
      }
    },
    stop() {
      stopGeneration += 1;
      // Stop reading the current source; later requests use a fresh controller.
      ioAbort.abort();
      ioAbort = new AbortController();
      pendingReplace?.abort(
        createWebRtcDomException(
          "AbortError",
          "the mp4/webm register has been stopped",
        ),
      );
      for (const track of [...liveTracks]) {
        track.stop();
      }
      liveTracks.clear();
      releasePlayer();
    },
  };
  return register;

  function liveKinds(): MediaKind[] {
    return [...new Set([...liveTracks].map(({ kind }) => kind))].filter(
      (kind): kind is MediaKind => kind === "audio" || kind === "video",
    );
  }

  function validateReplacement(
    player: FilePlayer,
    playbackTracks: PlaybackTrack[],
  ) {
    for (const kind of new Set([...liveTracks].map(({ kind }) => kind))) {
      const playbackTrack = playbackTracks.find(
        ({ track }) => track.kind === kind,
      );
      if (!playbackTrack) {
        throw createWebRtcDomException(
          "NotFoundError",
          `the new mp4/webm source has no ${kind} track`,
        );
      }
      const sourceTrack = kind === "audio" ? player.audio : player.video;
      const codecs = [
        ...[...liveTracks]
          .filter((track) => track.kind === kind)
          .map(({ codec }) => codec),
        sourceTrack?.codec,
      ].filter((codec): codec is RTCRtpCodecParameters => codec != undefined);
      for (const codec of codecs) {
        try {
          assertPlaybackCodec(playbackTrack, codec);
        } catch (error) {
          throw new OverconstrainedError(
            "mimeType",
            `the new mp4/webm source does not match the live ${kind} track: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  }

  /** Adopt the source the engine switched to (same turn as the switch). */
  function commitReplacement(
    nextSource: Mp4WebmSource,
    file: ResolvedFile,
    playbackTracks: PlaybackTrack[],
  ) {
    sourceGeneration += 1;
    source = nextSource;
    resolvedFile = file;
    // Only the kinds the engine plays now can still be acquired.
    const played = playbackTracks.map(({ track }) => track.kind);
    const remaining = kinds.filter((kind) => played.includes(kind));
    kinds.splice(0, kinds.length, ...remaining);
    mimeType = mimeTypeFromContainer(
      containerOf(source, "buffer" in file ? file.buffer : undefined),
      kinds,
    );
  }

  /** Switch the source without a live player; `file` is already read. */
  function switchLazily(nextSource: Mp4WebmSource, file?: ResolvedFile) {
    releasePlayer();
    // Stop reading the old source (a pending `stream`); requests waiting on it
    // reject, new requests use a fresh controller.
    ioAbort.abort();
    sourceGeneration += 1;
    source = nextSource;
    // A consumed `stream` cannot be read again: keep what was read.
    resolvedFile = file;
    ioAbort = new AbortController();
    const buffer = file && "buffer" in file ? file.buffer : undefined;
    kinds.splice(
      0,
      kinds.length,
      ...(buffer ? initialKinds({ binary: buffer }) : initialKinds(nextSource)),
    );
    mimeType = mimeTypeFromContainer(containerOf(nextSource, buffer), kinds);
  }

  function releasePlayer() {
    started = false;
    const pending = playerPromise;
    playerPromise = undefined;
    void pending?.then(
      (player) => player.stop(),
      () => undefined,
    );
  }

  async function getPlayer(signal?: AbortSignal): Promise<FilePlayer> {
    // Capture the controller now: replaceSource swaps `ioAbort`, and an abort
    // of a request made before the swap must not cancel the new source's I/O.
    const abort = ioAbort;
    const onAbort = () => abort.abort();
    if (signal?.aborted) {
      abort.abort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
    const generation = sourceGeneration;
    const stopAt = stopGeneration;
    const current = source;
    let created: Promise<FilePlayer> | undefined;
    playerPromise ??= created = (async () => {
      try {
        const file = resolvedFile ?? (await resolveFile(current, abort.signal));
        if (generation === sourceGeneration) {
          resolvedFile = file;
        }
        const player = await createFileMediaPlayer({
          loop: options.loop,
          ...file,
        });
        if (generation === sourceGeneration) {
          applyInspectedMetadata(file, player);
        }
        return player;
      } catch (error) {
        // Only forget this setup: after a stop() / source switch another
        // request may already have started a newer one.
        if (playerPromise === created) {
          playerPromise = undefined;
        }
        throw mapMediaIoError(error);
      }
    })();
    const pending = playerPromise;
    try {
      const player = await pending.catch((error) => {
        // stop() came while this request waited: it is cancelled, whatever
        // the setup's own outcome.
        if (stopAt !== stopGeneration) {
          throw createWebRtcDomException(
            "AbortError",
            "the mp4/webm register has been stopped",
          );
        }
        throw error;
      });
      if (pending !== playerPromise) {
        // The player was released (replaceSource switched sources, or the
        // last track stopped) while this request waited for it.
        player.stop();
        if (stopAt !== stopGeneration) {
          throw createWebRtcDomException(
            "AbortError",
            "the mp4/webm register has been stopped",
          );
        }
        return await getPlayer(signal);
      }
      return player;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  function applyInspectedMetadata(file: ResolvedFile, player: FilePlayer) {
    kinds.splice(0, kinds.length, ...kindsFromPlayer(player));
    const container = containerOf(
      source,
      "buffer" in file ? file.buffer : undefined,
    );
    mimeType = mimeTypeFromContainer(container, kinds);
  }
}

function pickSource(options: CreateMp4WebmRegisterOptions): Mp4WebmSource {
  const count = [options.path, options.binary, options.stream].filter(
    (value) => value != undefined,
  ).length;
  if (count !== 1) {
    throw new TypeError(
      "an mp4/webm source needs exactly one of path, binary or stream",
    );
  }
  if (options.path != undefined) {
    return { path: options.path };
  }
  if (options.binary != undefined) {
    return { binary: options.binary };
  }
  return { stream: options.stream! };
}

function initialKinds(options: Mp4WebmSource): MediaKind[] {
  if ("binary" in options && options.binary != undefined) {
    return (
      inspectKindsFromBuffer(toBuffer(options.binary)) ?? ["audio", "video"]
    );
  }
  return ["audio", "video"];
}

function initialMimeType(options: Mp4WebmSource): string {
  const kinds = initialKinds(options);
  return mimeTypeFromContainer(containerOf(options), kinds);
}

function containerOf(options: Mp4WebmSource, buffer?: Buffer): "webm" | "mp4" {
  if (buffer) {
    return isWebmContainer(buffer) ? "webm" : "mp4";
  }
  if ("path" in options && options.path != undefined) {
    return containerFromPath(options.path);
  }
  if ("binary" in options && options.binary != undefined) {
    return isWebmContainer(toBuffer(options.binary)) ? "webm" : "mp4";
  }
  return "mp4";
}

async function resolveFile(
  options: Mp4WebmSource,
  signal: AbortSignal,
): Promise<ResolvedFile> {
  if ("path" in options && options.path != undefined) {
    return { path: options.path };
  }
  if ("binary" in options && options.binary != undefined) {
    return { buffer: toBuffer(options.binary) };
  }
  return { buffer: await readEntireStream(options.stream, signal) };
}

function kindsFromPlayer(player: FilePlayer): MediaKind[] {
  const next: MediaKind[] = [];
  if (player.audio) {
    next.push("audio");
  }
  if (player.video) {
    next.push("video");
  }
  return next;
}

function containerFromPath(path: string): "webm" | "mp4" {
  const lower = path.toLowerCase();
  if (lower.endsWith(".webm") || lower.endsWith(".weba")) {
    return "webm";
  }
  return "mp4";
}

function mimeTypeFromContainer(
  container: "webm" | "mp4",
  kinds: readonly MediaKind[],
): string {
  const hasVideo = kinds.includes("video");
  if (container === "webm") {
    return hasVideo ? "video/webm" : "audio/webm";
  }
  return hasVideo ? "video/mp4" : "audio/mp4";
}

function inspectKindsFromBuffer(buffer: Buffer): MediaKind[] | undefined {
  try {
    const kinds = isWebmContainer(buffer)
      ? inspectWebmKinds(buffer)
      : inspectMp4Kinds(buffer);
    return kinds.length > 0 ? kinds : undefined;
  } catch {
    return undefined;
  }
}

function inspectMp4Kinds(buffer: Buffer): MediaKind[] {
  const found = new Set<MediaKind>();
  for (let index = 4; index < buffer.length - 16; index++) {
    if (buffer.toString("ascii", index, index + 4) !== "hdlr") {
      continue;
    }
    const handler = buffer.toString("ascii", index + 12, index + 16);
    if (handler === "soun") {
      found.add("audio");
    } else if (handler === "vide") {
      found.add("video");
    }
  }
  return [...found];
}

function inspectWebmKinds(buffer: Buffer): MediaKind[] {
  const found = new Set<MediaKind>();
  for (let index = 0; index < buffer.length - 2; index++) {
    if (buffer[index] !== 0x83 || buffer[index + 1] !== 0x81) {
      continue;
    }
    const trackType = buffer[index + 2];
    if (trackType === 0x01) {
      found.add("video");
    } else if (trackType === 0x02) {
      found.add("audio");
    }
  }
  return [...found];
}

function toAbortError(reason: unknown) {
  if (reason instanceof DOMException && reason.name === "AbortError") {
    return reason;
  }
  return createWebRtcDomException(
    "AbortError",
    reason instanceof Error && reason.message
      ? `replaceSource was aborted: ${reason.message}`
      : "replaceSource was aborted",
  );
}

function mapMediaIoError(error: unknown) {
  if (error instanceof DOMException) {
    return error;
  }
  return createWebRtcDomException(
    "NotReadableError",
    error instanceof Error ? error.message : "Failed to read media source",
  );
}

function applyInspectedOrExplicitCodec(
  source: MediaStreamTrack,
  track: MediaStreamTrack,
  kind: MediaKind,
  hint: Mp4WebmCodecHint | undefined,
) {
  const inspected = source.codec;
  if (hint == undefined) {
    if (inspected == undefined) {
      throw createWebRtcDomException(
        "NotReadableError",
        `mp4/webm source has no RTP codec for ${kind}`,
      );
    }
    track.codec = inspected;
    setTrackSourceCodecs(track, [inspected]);
    return;
  }
  const explicit = resolveMp4WebmCodecHint(hint);
  if (
    inspected &&
    inspected.mimeType.toLowerCase() !== explicit.mimeType.toLowerCase()
  ) {
    throw new OverconstrainedError(
      "mimeType",
      `explicit ${kind} codec ${explicit.mimeType} does not match inspected ${inspected.mimeType}`,
    );
  }
  source.codec = explicit;
  track.codec = explicit;
  setTrackSourceCodecs(source, [explicit]);
  setTrackSourceCodecs(track, [explicit]);
}

function resolveMp4WebmCodecHint(
  hint: Mp4WebmCodecHint,
): RTCRtpCodecParameters {
  if (typeof hint === "string") {
    return rtpCodecFromMimeType({ mimeType: hint });
  }
  if (hint instanceof RTCRtpCodecParameters) {
    return hint;
  }
  return rtpCodecFromMimeType(hint);
}
