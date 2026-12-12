// Internal: byte helpers of file playback and the temporary file behind a
// one-shot stream that must be read again (loop, re-acquire, replaceSource).

import { type FileHandle, mkdtemp, open, rmdir, unlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { Readable } from "stream";

import { createWebRtcDomException } from "../../errors";
import type { RangeMediaSource } from "./playbackEngine";

/**
 * A view of `value` without copying: an `ArrayBuffer` / `SharedArrayBuffer`
 * is shared (tests/nonstandard/fileInputMemory.test.ts "an ArrayBuffer given as buffer / binary is played without a copy, and a SharedArrayBuffer is shared too").
 */
export function toBuffer(
  value: Buffer | ArrayBufferLike | ArrayBufferView | string,
): Buffer {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (typeof value === "string") {
    return Buffer.from(value);
  }
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return Buffer.from(value);
}

/**
 * Whether `value` is a Node.js readable stream, also one made by another copy
 * of the stream module (the `readable-stream` package) that `instanceof
 * Readable` misses: it can `pipe` and be iterated, and is not a web stream
 * (tests/nonstandard/remoteMediaPlayerSource.test.ts "read may return a Uint8Array, a Buffer, a ReadableStream or a Readable; a wrong length is an error (%s)").
 */
export function isNodeReadable(value: unknown): value is Readable {
  if (value instanceof Readable) {
    return true;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    value instanceof ReadableStream
  ) {
    return false;
  }
  const candidate = value as {
    pipe?: unknown;
    [Symbol.asyncIterator]?: unknown;
  };
  return (
    typeof candidate.pipe === "function" &&
    typeof candidate[Symbol.asyncIterator] === "function"
  );
}

/**
 * A web stream that pulls one chunk from `readable` per read (no read-ahead
 * of its own) and destroys it on cancel.
 */
export function toWebStream(readable: Readable): ReadableStream<Uint8Array> {
  const iterator = readable[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        for (;;) {
          const { done, value } = await iterator.next();
          if (done) {
            controller.close();
            return;
          }
          const chunk = toBuffer(value);
          if (chunk.byteLength > 0) {
            controller.enqueue(chunk);
            return;
          }
        }
      },
      cancel() {
        readable.destroy?.();
      },
    },
    { highWaterMark: 0 },
  );
}

/** @internal File system calls of {@link spoolStream} (tests inject failures). */
export interface SpoolFileSystem {
  mkdtemp(prefix: string): Promise<string>;
  open(path: string, flags: "w+"): Promise<FileHandle>;
  unlink(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
}

const nodeFileSystem: SpoolFileSystem = {
  mkdtemp: (prefix) => mkdtemp(prefix),
  open: (path, flags) => open(path, flags),
  unlink: (path) => unlink(path),
  rmdir: (path) => rmdir(path),
};

/**
 * Closes the file handle of a {@link SpooledFile} that is garbage collected
 * without its last reference released (a player the application drops
 * without `stop()` / `dispose()`): Node.js 26 throws an uncaught
 * `ERR_INVALID_STATE` for a `FileHandle` that only GC closes. Process-wide by
 * contract: a GC hook must outlive the objects it watches
 * (tests/nonstandard/polyfillMp4WebmSpool.test.ts "a spooled file dropped without release closes its file handle when it is garbage collected").
 */
const unreleasedHandles = new FinalizationRegistry<FileHandle>((handle) => {
  void handle.close().catch(() => undefined);
});

/** Leading bytes kept for the container / kind sniffing of the register. */
const SPOOLED_HEAD_BYTES = 64 * 1024;

/**
 * A stream written to an unlinked temporary file. References: the creator
 * holds one, and every `Input` opened on {@link toRangeSource} acquires its
 * own until it is disposed; the file handle closes when the last one goes
 * (tests/nonstandard/polyfillMp4WebmSpool.test.ts "replaceSource and failed / aborted reads close every temporary file, and the old player keeps reading its file until the switch").
 */
export class SpooledFile {
  readonly size: number;
  /** The first bytes of the file (at most 64 KiB). */
  readonly head: Buffer;
  private readonly handle: FileHandle;
  private references = 1;

  constructor(handle: FileHandle, size: number, head: Buffer) {
    this.handle = handle;
    this.size = size;
    this.head = head;
    unreleasedHandles.register(this, handle, this);
  }

  /** @internal Open references (0 = the file handle is closed). */
  get referenceCount() {
    return this.references;
  }

  /** One more reference; the returned function releases it once. */
  acquire(): () => void {
    if (this.references === 0) {
      throw new Error("The spooled media file has already been released");
    }
    this.references += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.release();
      }
    };
  }

  /** Drop the creator's reference (or one taken by {@link acquire}). */
  release() {
    if (this.references === 0) {
      return;
    }
    this.references -= 1;
    if (this.references === 0) {
      unreleasedHandles.unregister(this);
      void this.handle.close().catch(() => undefined);
    }
  }

  /** Bytes `[start, end)`. */
  async read(start: number, end: number): Promise<Uint8Array> {
    if (this.references === 0) {
      throw new Error("The spooled media file has already been released");
    }
    const bytes = Buffer.allocUnsafe(end - start);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await this.handle.read(
        bytes,
        offset,
        bytes.length - offset,
        start + offset,
      );
      if (bytesRead === 0) {
        throw new Error("The spooled media file ended early");
      }
      offset += bytesRead;
    }
    return bytes;
  }

  /** Input source of the file; every Input opened on it holds a reference. */
  toRangeSource(): RangeMediaSource {
    return {
      size: this.size,
      read: (start, end) => this.read(start, end),
      acquire: () => this.acquire(),
    };
  }
}

/**
 * Write `stream` chunk by chunk to a temporary file under `os.tmpdir()`
 * (unlinked at once, so only the handle keeps it): the next chunk is read
 * after the previous one is written
 * (tests/pbt/spooledFile/spooledFileProperty.test.ts "a stream is written to an unlinked temporary file at most one chunk ahead of the disk (%s)").
 * Rejects with `AbortError` on `signal`, with `NotReadableError` (suggesting
 * `path` / `binary`) when the temporary file cannot be created or written,
 * and with the stream's own error otherwise; the stream and the file are
 * closed in every case
 * (tests/nonstandard/polyfillMp4WebmSpool.test.ts "abort, a stream error and a temporary file that cannot be created or written close the stream and the file and keep nothing in memory").
 */
export async function spoolStream(
  stream: Readable | ReadableStream<Uint8Array>,
  signal: AbortSignal,
  { fileSystem = nodeFileSystem }: { fileSystem?: SpoolFileSystem } = {},
): Promise<SpooledFile> {
  const reader = openChunkReader(stream);
  const onAbort = () => reader.cancel();
  signal.addEventListener("abort", onAbort, { once: true });
  let handle: FileHandle | undefined;
  try {
    throwIfAborted(signal);
    handle = await createUnlinkedFile(fileSystem);
    throwIfAborted(signal);

    let size = 0;
    const head: Buffer[] = [];
    let headBytes = 0;
    for (;;) {
      const chunk = await reader.next();
      throwIfAborted(signal);
      if (!chunk) {
        break;
      }
      if (chunk.length === 0) {
        continue;
      }
      if (headBytes < SPOOLED_HEAD_BYTES) {
        const part = Buffer.from(
          chunk.subarray(0, SPOOLED_HEAD_BYTES - headBytes),
        );
        head.push(part);
        headBytes += part.length;
      }
      await writeAll(handle, chunk, size);
      throwIfAborted(signal);
      size += chunk.length;
    }
    reader.done();
    return new SpooledFile(handle, size, Buffer.concat(head));
  } catch (error) {
    reader.cancel();
    // Not awaited: the caller learns of the failure in this turn.
    void handle?.close().catch(() => undefined);
    if (signal.aborted) {
      throw createWebRtcDomException("AbortError", "The operation was aborted");
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function createUnlinkedFile(fileSystem: SpoolFileSystem) {
  let directory: string | undefined;
  let handle: FileHandle | undefined;
  try {
    directory = await fileSystem.mkdtemp(join(tmpdir(), "werift-media-"));
    const path = join(directory, "spool");
    handle = await fileSystem.open(path, "w+");
    await fileSystem.unlink(path);
    await fileSystem.rmdir(directory);
    return handle;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (directory != undefined) {
      const path = join(directory, "spool");
      await fileSystem.unlink(path).catch(() => undefined);
      await fileSystem.rmdir(directory).catch(() => undefined);
    }
    throw spoolFileError(error);
  }
}

async function writeAll(handle: FileHandle, chunk: Buffer, position: number) {
  let offset = 0;
  try {
    while (offset < chunk.length) {
      const { bytesWritten } = await handle.write(
        chunk,
        offset,
        chunk.length - offset,
        position + offset,
      );
      offset += bytesWritten;
    }
  } catch (error) {
    throw spoolFileError(error);
  }
}

function spoolFileError(error: unknown) {
  return createWebRtcDomException(
    "NotReadableError",
    `Cannot write the media stream to a temporary file (${
      error instanceof Error ? error.message : String(error)
    }); pass path or binary instead`,
  );
}

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) {
    throw createWebRtcDomException("AbortError", "The operation was aborted");
  }
}

interface ChunkReader {
  /** The next chunk, undefined at the end. */
  next(): Promise<Buffer | undefined>;
  /** Close the stream (idempotent). */
  cancel(): void;
  /** Release a web stream reader after the end. */
  done(): void;
}

function openChunkReader(
  stream: Readable | ReadableStream<Uint8Array>,
): ChunkReader {
  if (stream instanceof Readable) {
    const iterator = stream[Symbol.asyncIterator]();
    return {
      next: async () => {
        const { done, value } = await iterator.next();
        return done ? undefined : toBuffer(value);
      },
      cancel: () => {
        stream.destroy();
      },
      done: () => undefined,
    };
  }
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch (error) {
    throw createWebRtcDomException(
      "NotReadableError",
      error instanceof Error ? error.message : "Failed to lock media stream",
    );
  }
  let closed = false;
  const releaseLock = () => {
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  };
  return {
    next: async () => {
      const { done, value } = await reader.read();
      return done ? undefined : toBuffer(value);
    },
    cancel: () => {
      if (closed) {
        return;
      }
      closed = true;
      void reader
        .cancel()
        .catch(() => undefined)
        .finally(releaseLock);
    },
    done: () => {
      closed = true;
      releaseLock();
    },
  };
}
