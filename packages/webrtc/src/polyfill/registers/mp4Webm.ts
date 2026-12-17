import type { Readable } from "stream";

import { createWebRtcDomException } from "../../errors";
import { RTCRtpCodecParameters } from "../../media/parameters";
import { type MediaStreamTrack, setTrackSourceCodecs } from "../../media/track";
import {
  assertPlaybackCodec,
  createFileMediaPlayer,
  type PlaybackTrack,
} from "../../nonstandard/userMedia";
import {
  type SpooledFile,
  spoolStream,
  toBuffer,
} from "../../nonstandard/userMedia/spooledFile";
import { OverconstrainedError } from "../../overconstrainedError";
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
import { type BinaryLike, isWebmContainer, mapStreamError } from "../sourceIo";
import { bindOwnTrackStop } from "../trackStop";

/**
 * Exactly one of `path` (the ranges playback needs), `binary` (shared, not
 * copied: do not change it while playing) or `stream` (written to a temporary
 * file under `TMPDIR` when opened, kept on disk until `replaceSource()`).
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

export interface Mp4WebmReplaceSourceOptions {
  /** Cancels the replacement until the switch (tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "abort, overlapping calls and stop: cancelled calls reject with AbortError, the last call wins, and replaceSource after stop switches lazily"; tests/nonstandard/polyfillMp4WebmReplaceSourceRaces.test.ts "%s while %s: settles as expected, live tracks get RTP and the register serves what the engine plays"). */
  signal?: AbortSignal;
}

export interface Mp4WebmRegister extends MediaRegister {
  /**
   * Replace the input source under the acquired tracks; the codec cannot
   * change (use a new register and `RTCRtpSender.replaceTrack` for that).
   * There is no end-of-media notification for playlists yet.
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "before any track: switches lazily without opening the source, and kinds / mimeType follow the new source";
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "live VP8 → VP8: the track keeps running, output seq / timestamp / PictureID continue and the first new frame is a key frame";
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "live H264 → H264 (MP4): the first new frame is an IDR preceded by SPS / PPS";
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "rejects a codec mismatch, a missing kind and an unreadable source, and keeps playing the current source";
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "live replace to a source with fewer kinds: kinds drop the kind the new source lacks";
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "live replace to a source with more kinds: the kind only the new source has is ignored and the live track keeps playing the new source";
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "only audio is live and the new source's video codec differs: the audio keeps playing and the video kind leaves the register";
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "loop: false: a source that already ended starts again with the new source while tracks are live";
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "abort, overlapping calls and stop: cancelled calls reject with AbortError, the last call wins, and replaceSource after stop switches lazily"; tests/nonstandard/polyfillMp4WebmReplaceSourceRaces.test.ts "%s while %s: settles as expected, live tracks get RTP and the register serves what the engine plays".
   * A track of an unsupported codec (e.g. AAC) makes the file unreadable.
   */
  replaceSource(
    source: Mp4WebmSource,
    options?: Mp4WebmReplaceSourceOptions,
  ): Promise<void>;
  /**
   * Stops every acquired track and releases the player; not terminal
   * (tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "uninstall then install again: the same register serves getUserMedia again (stop is not terminal)";
   * tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "stop() while a request waits for the player: the request rejects with AbortError and no player is started after the stop").
   */
  stop(): void;
  /**
   * {@link stop} and close the temporary file a `stream` source was written
   * to, at once instead of at GC; terminal: `prepare`, `createTracks` and
   * `replaceSource` then reject with `InvalidStateError`. Call it when the
   * register is no longer needed (after the polyfill's uninstall, which
   * only stops it)
   * (tests/nonstandard/polyfillMp4WebmSpool.test.ts "dispose() closes the temporary file at once and makes the register unusable").
   */
  dispose(): void;
}

type FilePlayer = Awaited<ReturnType<typeof createFileMediaPlayer>>;
/** `spooled`: a stream on disk, one reference held by the register (tests/nonstandard/polyfillMp4WebmSpool.test.ts "replaceSource and failed / aborted reads close every temporary file, and the old player keeps reading its file until the switch"). */
type ResolvedFile =
  | { path: string }
  | { buffer: Buffer }
  | { spooled: SpooledFile };

/**
 * Synchronous factory. Container I/O and player setup run in `prepare` /
 * `createTracks`, so install does not open files or consume live streams.
 */
export function createMp4WebmRegister(
  options: CreateMp4WebmRegisterOptions,
): Mp4WebmRegister {
  let source: Mp4WebmSource = pickSource(options);
  let mimeType = initialMimeType(source);
  const kinds: MediaKind[] = [...initialKinds(source)];
  let playerPromise: Promise<FilePlayer> | undefined;
  let resolvedFile: ResolvedFile | undefined;
  /** tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "lazy replace while a request waits for the old source: the waiter rejects with AbortError instead of getting a silent track of the stopped old player" */
  let sourceGeneration = 0;
  let started = false;
  /** tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "stop() while a request waits for the player: the request rejects with AbortError and no player is started after the stop" */
  let stopGeneration = 0;
  const liveTracks = new Set<MediaStreamTrack>();
  let ioAbort = new AbortController();
  let pendingReplace: AbortController | undefined;
  let disposed = false;
  const assertNotDisposed = () => {
    if (disposed) {
      throw createWebRtcDomException(
        "InvalidStateError",
        "the mp4/webm register has been disposed",
      );
    }
  };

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
      assertNotDisposed();
      await getPlayer();
    },
    async createTracks(request: MediaGetUserMediaRequest) {
      assertNotDisposed();
      const stopAt = stopGeneration;
      const player = await getPlayer(request.signal);
      if (stopAt !== stopGeneration) {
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
      assertNotDisposed();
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
      let file: ResolvedFile | undefined;
      /** The register took `file` over (commit / lazy switch). */
      let adopted = false;
      try {
        // tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "the last track stops while the new source is read and another getUserMedia creates a new player: the new track is switched, not silenced"
        for (;;) {
          const current = playerPromise;
          if (liveTracks.size === 0 || !current) {
            switchLazily(nextSource, file);
            adopted = true;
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
            switchLazily(nextSource, file);
            adopted = true;
            return;
          }
          if (playerPromise !== current) {
            continue;
          }
          const resolved = file;
          try {
            // tests/nonstandard/polyfillMp4WebmReplaceSourceRaces.test.ts "%s while %s: settles as expected, live tracks get RTP and the register serves what the engine plays"
            await player.replaceSource(toPlayerSource(resolved), {
              validate: (playbackTracks) =>
                validateReplacement(player, playbackTracks),
              restart: () => liveTracks.size > 0,
              signal: controller.signal,
              kinds: liveKinds,
              onCommit: (playbackTracks) => {
                commitReplacement(nextSource, resolved, playbackTracks);
                adopted = true;
              },
            });
            return;
          } catch (error) {
            if (controller.signal.aborted) {
              throw error;
            }
            if (liveTracks.size === 0) {
              switchLazily(nextSource, file);
              adopted = true;
              return;
            }
            if (playerPromise !== current) {
              continue;
            }
            throw mapMediaIoError(error);
          }
        }
      } catch (error) {
        // tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "abort, overlapping calls and stop: cancelled calls reject with AbortError, the last call wins, and replaceSource after stop switches lazily"
        if (controller.signal.aborted) {
          throw toAbortError(controller.signal.reason);
        }
        throw error;
      } finally {
        replaceOptions.signal?.removeEventListener("abort", onAbort);
        if (pendingReplace === controller) {
          pendingReplace = undefined;
        }
        if (file && !adopted) {
          releaseFile(file);
        }
      }
    },
    stop() {
      stopGeneration += 1;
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
    dispose() {
      if (disposed) {
        return;
      }
      register.stop();
      disposed = true;
      // a read still in flight does not adopt its file (it releases it)
      sourceGeneration += 1;
      adoptFile(undefined);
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

  /** Runs in the same turn as the engine's switch. */
  function commitReplacement(
    nextSource: Mp4WebmSource,
    file: ResolvedFile,
    playbackTracks: PlaybackTrack[],
  ) {
    sourceGeneration += 1;
    source = nextSource;
    adoptFile(file);
    const played = playbackTracks.map(({ track }) => track.kind);
    const remaining = kinds.filter((kind) => played.includes(kind));
    kinds.splice(0, kinds.length, ...remaining);
    mimeType = mimeTypeFromContainer(containerOf(source, file), kinds);
  }

  /** Switch the source without a live player; `file` is already read. */
  function switchLazily(nextSource: Mp4WebmSource, file?: ResolvedFile) {
    releasePlayer();
    ioAbort.abort();
    sourceGeneration += 1;
    source = nextSource;
    adoptFile(file);
    ioAbort = new AbortController();
    const head = file ? headOf(file) : undefined;
    kinds.splice(
      0,
      kinds.length,
      ...(head && file
        ? (inspectKindsFromBuffer(head, isWholeFile(file, head)) ?? [
            "audio",
            "video",
          ])
        : initialKinds(nextSource)),
    );
    mimeType = mimeTypeFromContainer(containerOf(nextSource, file), kinds);
  }

  /** `file` becomes the register's; the previous one is released (its open Inputs keep their own references). */
  function adoptFile(file: ResolvedFile | undefined) {
    const previous = resolvedFile;
    resolvedFile = file;
    if (previous && previous !== file) {
      releaseFile(previous);
    }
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
    // tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "lazy replace overlapping requests that were waiting before it: an old request's abort does not cancel the new source, and the old request waiting on the old stream rejects with AbortError"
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
      let fresh: ResolvedFile | undefined;
      try {
        const file =
          resolvedFile ?? (fresh = await resolveFile(current, abort.signal));
        if (fresh && generation === sourceGeneration) {
          adoptFile(fresh);
          fresh = undefined;
        }
        // Opens (and so acquires) a spooled file in this turn.
        const player = await createFileMediaPlayer({
          loop: options.loop,
          ...toPlayerSource(file),
        });
        if (generation === sourceGeneration) {
          applyInspectedMetadata(file, player);
        }
        return player;
      } catch (error) {
        // tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "a player setup started before stop() that fails after it does not forget the setup a later request started"
        if (playerPromise === created) {
          playerPromise = undefined;
        }
        throw mapMediaIoError(error);
      } finally {
        // tests/nonstandard/polyfillMp4WebmSpool.test.ts "replaceSource and failed / aborted reads close every temporary file, and the old player keeps reading its file until the switch"
        if (fresh) {
          releaseFile(fresh);
        }
      }
    })();
    const pending = playerPromise;
    try {
      const player = await pending.catch((error) => {
        if (stopAt !== stopGeneration) {
          throw createWebRtcDomException(
            "AbortError",
            "the mp4/webm register has been stopped",
          );
        }
        throw error;
      });
      if (pending !== playerPromise) {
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
    mimeType = mimeTypeFromContainer(containerOf(source, file), kinds);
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

/** Container of an opened file from its leading bytes, else from the source. */
function containerOf(
  options: Mp4WebmSource,
  file?: ResolvedFile,
): "webm" | "mp4" {
  const head = file ? headOf(file) : undefined;
  if (head) {
    return isWebmContainer(head) ? "webm" : "mp4";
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
  try {
    return { spooled: await spoolStream(options.stream!, signal) };
  } catch (error) {
    throw mapStreamError(error, signal);
  }
}

function headOf(file: ResolvedFile) {
  if ("buffer" in file) {
    return file.buffer;
  }
  if ("spooled" in file) {
    return file.spooled.head;
  }
  return undefined;
}

function releaseFile(file: ResolvedFile) {
  if ("spooled" in file) {
    file.spooled.release();
  }
}

function toPlayerSource(file: ResolvedFile) {
  return "spooled" in file ? { range: file.spooled.toRangeSource() } : file;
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

/** Whether `head` holds every byte of `file` (a spooled file keeps only its first 64 KiB). */
function isWholeFile(file: ResolvedFile, head: Buffer) {
  return "spooled" in file ? head.length >= file.spooled.size : true;
}

/**
 * Kinds of the tracks in `buffer`. When it is only the head of the file, it
 * answers only if the head holds the whole track list (the MP4 `moov`, the
 * WebM `Tracks`), so a track described past the head is not left out
 * (tests/nonstandard/polyfillMp4WebmSpool.test.ts "a lazy replaceSource({ stream }) infers kinds from the head only when it holds the whole moov / Tracks").
 */
function inspectKindsFromBuffer(
  buffer: Buffer,
  whole = true,
): MediaKind[] | undefined {
  try {
    const webm = isWebmContainer(buffer);
    // Only the track list is searched, not the media after it: a 256 MiB
    // `binary` is inspected in microseconds, and a byte pattern inside the
    // media data is never taken for a track. A whole file without a
    // recognizable moov / Tracks (a box or element the walk cannot follow)
    // is searched whole, as before
    // (tests/nonstandard/fileInputMemory.test.ts "%s: GC'd arrayBuffers stay under the cache bound while a 256 MiB file plays").
    const region =
      (webm ? completeWebmTracks(buffer) : completeMp4Moov(buffer)) ??
      (whole ? buffer : undefined);
    if (!region) {
      return undefined;
    }
    const kinds = webm ? inspectWebmKinds(region) : inspectMp4Kinds(region);
    return kinds.length > 0 ? kinds : undefined;
  } catch {
    return undefined;
  }
}

/** The top-level `moov` box when the head holds all of it. */
function completeMp4Moov(head: Buffer) {
  let offset = 0;
  while (offset + 8 <= head.length) {
    let size = head.readUInt32BE(offset);
    const type = head.toString("ascii", offset + 4, offset + 8);
    if (size === 1) {
      if (offset + 16 > head.length) {
        return undefined;
      }
      size = Number(head.readBigUInt64BE(offset + 8));
    } else if (size === 0) {
      // the box runs to the end of the file, past the head
      return undefined;
    }
    if (size < 8) {
      return undefined;
    }
    if (type === "moov") {
      return offset + size <= head.length
        ? head.subarray(offset, offset + size)
        : undefined;
    }
    offset += size;
  }
  return undefined;
}

/**
 * The `Tracks` element when the head holds all of it: the elements are walked
 * by ID and size (EBML header, then the children of the Segment), so a
 * SeekHead entry naming the Tracks ID is not taken for it
 * (tests/nonstandard/polyfillMp4WebmSpool.test.ts "a lazy replaceSource({ stream }) infers kinds from the head only when it holds the whole moov / Tracks").
 */
function completeWebmTracks(head: Buffer) {
  const ebml = readEbmlElement(head, 0);
  if (!ebml || ebml.id !== 0x1a45dfa3 || ebml.size == undefined) {
    return undefined;
  }
  const segment = readEbmlElement(head, ebml.dataStart + ebml.size);
  if (!segment || segment.id !== 0x18538067) {
    return undefined;
  }
  const segmentEnd =
    segment.size == undefined ? head.length : segment.dataStart + segment.size;
  let offset = segment.dataStart;
  while (offset < Math.min(segmentEnd, head.length)) {
    const element = readEbmlElement(head, offset);
    // an unknown size (a Cluster being written) ends the walk
    if (!element || element.size == undefined) {
      return undefined;
    }
    const end = element.dataStart + element.size;
    if (element.id === 0x1654ae6b) {
      return end <= head.length
        ? head.subarray(element.dataStart, end)
        : undefined;
    }
    offset = end;
  }
  return undefined;
}

/** ID and size (undefined: unknown) of the EBML element at `offset`. */
function readEbmlElement(buffer: Buffer, offset: number) {
  const id = readEbmlVint(buffer, offset, 4, true);
  if (!id) {
    return undefined;
  }
  const size = readEbmlVint(buffer, offset + id.width, 8, false);
  if (!size) {
    return undefined;
  }
  return {
    id: id.value,
    size: size.unknown ? undefined : size.value,
    dataStart: offset + id.width + size.width,
  };
}

function readEbmlVint(
  buffer: Buffer,
  offset: number,
  maxWidth: number,
  keepMarker: boolean,
) {
  if (offset >= buffer.length) {
    return undefined;
  }
  const first = buffer[offset];
  const width = Math.clz32(first) - 23;
  if (width < 1 || width > maxWidth || offset + width > buffer.length) {
    return undefined;
  }
  let value = keepMarker ? first : first & (0xff >> width);
  let unknown = (first & (0xff >> width)) === 0xff >> width;
  for (let i = 1; i < width; i++) {
    const byte = buffer[offset + i];
    value = value * 256 + byte;
    unknown &&= byte === 0xff;
  }
  return { value, width, unknown };
}

function inspectMp4Kinds(buffer: Buffer): MediaKind[] {
  const found = new Set<MediaKind>();
  // indexOf searches natively; a string per byte took seconds on a large file.
  for (
    let index = buffer.indexOf("hdlr", 4, "ascii");
    index >= 0 && index < buffer.length - 16;
    index = buffer.indexOf("hdlr", index + 1, "ascii")
  ) {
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
  const trackTypeId = Buffer.from([0x83, 0x81]);
  for (
    let index = buffer.indexOf(trackTypeId);
    index >= 0 && index < buffer.length - 2;
    index = buffer.indexOf(trackTypeId, index + 1)
  ) {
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
