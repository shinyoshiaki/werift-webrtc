// ファイル再生のすべての入力で、werift が持つメモリはファイルの大きさに依存しない上限 (キャッシュ) に収まる。
// 他のテストの影響を避けるため独立したファイルにする。
import { mkdtemp, rm } from "fs/promises";
import { Input } from "mediabunny";
import { tmpdir } from "os";
import { join } from "path";

import {
  createRemoteMediaPlayer,
  type RemoteMediaPlayer,
} from "../../src/nonstandard";
import {
  FILE_CACHE_BYTES,
  RANGE_CACHE_BYTES,
  SEQUENTIAL_CACHE_BYTES,
} from "../../src/nonstandard/userMedia/playbackEngine";
import {
  createCountingStream,
  createH264Mp4,
  createRecordingRangeSource,
  paddedMp4,
  sleep,
  trackArrayBuffers,
  type VirtualFile,
  writeVirtualFile,
} from "./remoteMediaPlayerTestUtils";
import { arrangeMp4WebmRegister, waitUntil } from "./userMediaTestUtils";

const FILE_BYTES = 256 * 2 ** 20;
const MiB = 2 ** 20;

type Route =
  | "remote path"
  | "remote source"
  | "remote buffer"
  | "remote stream"
  | "polyfill path"
  | "polyfill binary"
  | "polyfill stream";

/** Cache bound of each route (the buffer routes keep the caller's bytes only). */
const bound: Record<Route, number> = {
  "remote path": FILE_CACHE_BYTES,
  "remote source": RANGE_CACHE_BYTES,
  "remote buffer": 0,
  "remote stream": SEQUENTIAL_CACHE_BYTES,
  "polyfill path": FILE_CACHE_BYTES,
  "polyfill binary": 0,
  "polyfill stream": FILE_CACHE_BYTES,
};

/** The 256 MiB file of a route, in the form the route takes (Arrange). */
async function arrangeInput(route: Route, file: VirtualFile, dir: string) {
  if (route.endsWith("path")) {
    const path = join(dir, "media.mp4");
    await writeVirtualFile(file, path);
    return { path };
  }
  if (route.endsWith("buffer") || route.endsWith("binary")) {
    return { bytes: file.read(0, file.size) };
  }
  if (route === "remote source") {
    return { source: createRecordingRangeSource(file).source };
  }
  return {
    stream: createCountingStream(file, { chunkSize: 64 * 1024 }).stream,
  };
}

describe("file playback memory does not depend on the file size", () => {
  let dir: string;
  let media: Buffer;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "werift-memory-"));
    // 1 秒の faststart MP4 (H.264 + Opus) の後ろに空き領域を足して 256 MiB にする。
    media = await createH264Mp4({
      seconds: 1,
      audioSeconds: 1,
      fastStart: "in-memory",
      fillerBytes: 4096,
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test.each([
    "remote path",
    "remote source",
    "remote buffer",
    "remote stream",
    "polyfill path",
    "polyfill binary",
    "polyfill stream",
  ] as const)(
    "%s: GC'd arrayBuffers stay under the cache bound while a 256 MiB file plays",
    async (route) => {
      // Arrange: 256 MiB のファイルをこの経路の入力にし、GC 後の arrayBuffers を基準にする。
      const file = paddedMp4(media, FILE_BYTES - media.length - 16);
      const input = await arrangeInput(route, file, dir);
      const memory = await trackArrayBuffers();
      const stops: (() => void)[] = [];
      try {
        if (route.startsWith("remote")) {
          // Act: 作成し、再生・(できれば) シーク・ループする。
          const player: RemoteMediaPlayer = await createRemoteMediaPlayer(
            route === "remote stream"
              ? { stream: input.stream! }
              : route === "remote source"
                ? { source: input.source!, loop: true }
                : route === "remote path"
                  ? { path: input.path!, loop: true }
                  : { buffer: input.bytes!, loop: true },
          );
          stops.push(() => player.stop());
          await memory.sample();
          await player.play();
          await sleep(400);
          await memory.sample();
          if (route !== "remote stream") {
            await player.seek(0.5);
            await sleep(900);
            await memory.sample();
          }
          await waitUntil(
            () => player.state === "ended" || player.currentTime < 0.5,
            3_000,
          );
        } else {
          // Act: getUserMedia で取得し、ループさせる。
          const { register, acquire, cleanup } = arrangeMp4WebmRegister(
            route === "polyfill stream"
              ? { stream: input.stream!, loop: true }
              : route === "polyfill path"
                ? { path: input.path!, loop: true }
                : { binary: input.bytes!, loop: true },
          );
          stops.push(() => {
            register.stop();
            cleanup();
          });
          await acquire({ video: true });
          await memory.sample();
          await sleep(1_300);
        }
        await memory.sample();

        // Assert: GC 後の arrayBuffers の増加は、キャッシュの上限 × 2 + 16 MiB に収まる (ファイルの 256 MiB ではない)。
        const limit = bound[route] * 2 + 16 * MiB;
        console.info(
          `[memory] ${route}: peak arrayBuffers +${(memory.peak() / MiB).toFixed(1)} MiB (limit ${(limit / MiB).toFixed(0)} MiB)`,
        );
        expect(memory.peak()).toBeLessThan(limit);
      } finally {
        for (const stop of stops) {
          stop();
        }
      }
    },
    60_000,
  );

  test("an ArrayBuffer given as buffer / binary is played without a copy, and a SharedArrayBuffer is shared too", async () => {
    // Arrange: ArrayBuffer と SharedArrayBuffer にファイルを置き、開かれた Input を記録する。
    const arrayBuffer = new ArrayBuffer(media.length);
    new Uint8Array(arrayBuffer).set(media);
    const shared = new SharedArrayBuffer(media.length);
    new Uint8Array(shared).set(media);
    // 開いた Input が読む bytes の ArrayBuffer (mediabunny BufferSource の内部)。
    const inputs: ArrayBufferLike[] = [];
    const original = Input.prototype.canRead;
    const spy = vi
      .spyOn(Input.prototype, "canRead")
      .mockImplementation(function (this: Input) {
        inputs.push(
          (this.source as unknown as { _bytes: Uint8Array })._bytes.buffer,
        );
        return original.call(this);
      });
    try {
      // Act: remote の buffer 入力に ArrayBuffer / SharedArrayBuffer を渡す。
      const fromArrayBuffer = await createRemoteMediaPlayer({
        buffer: arrayBuffer,
      });
      const fromShared = await createRemoteMediaPlayer({
        buffer: shared as unknown as ArrayBuffer,
      });
      fromArrayBuffer.stop();
      fromShared.stop();

      // Assert: 再生に使う bytes は渡した (Shared)ArrayBuffer そのもの (コピーしない)。
      expect(inputs[0]).toBe(arrayBuffer);
      expect(inputs[1]).toBe(shared);
      expect(fromShared.duration).toBeCloseTo(1, 3);

      // Act: polyfill の binary 入力に ArrayBuffer を渡して取得する。
      inputs.length = 0;
      const { register, acquire, cleanup } = arrangeMp4WebmRegister({
        binary: arrayBuffer,
      });
      try {
        await acquire({ video: true });

        // Assert: register の Input も同じ ArrayBuffer を参照する。
        expect(inputs.length).toBeGreaterThan(0);
        expect(inputs.every((input) => input === arrayBuffer)).toBe(true);
      } finally {
        register.stop();
        cleanup();
      }
    } finally {
      spy.mockRestore();
    }
  });
});
