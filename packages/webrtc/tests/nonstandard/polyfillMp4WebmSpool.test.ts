// createMp4WebmRegister({ stream }) は一度しか読めないストリームを一時ファイルへ書き出して読む。
// path は必要な範囲だけ読み、binary はコピーせず参照する。
import { existsSync } from "fs";
import { mkdtemp, open, readFile, rmdir, unlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { Readable } from "stream";

import type { MediaStreamTrack } from "../../src";
import {
  type SpoolFileSystem,
  spoolStream,
} from "../../src/nonstandard/userMedia/spooledFile";
import { createMp4WebmRegister } from "../../src/polyfill";
import {
  captureTrackRtp,
  createCountingStream,
  createH264Mp4,
  createVp8Webm,
  paddedMp4,
  type RecordedMedia,
  recordWeriftWebm,
  sleep,
  splitFrames,
  vp8FrameInfo,
  writeVirtualFile,
} from "./remoteMediaPlayerTestUtils";
import {
  arrangeMp4WebmRegister,
  holdNextInputOpen,
  trackFileHandles,
  trackSpooledFiles,
  waitUntil,
} from "./userMediaTestUtils";

/** The (tag, index) of the next `count` video frames a track sends (Act helper). */
async function nextVideoFrames(track: MediaStreamTrack, count: number) {
  const capture = captureTrackRtp(track);
  try {
    await waitUntil(
      () =>
        splitFrames(capture.packets.map(({ packet }) => packet)).length > count,
      5_000,
    );
    // 最初のフレームは途中からのことがあるので飛ばす。
    return splitFrames(capture.packets.map(({ packet }) => packet))
      .slice(1, count + 1)
      .map(vp8FrameInfo)
      .map(({ tag, index }) => `${tag}:${index}`);
  } finally {
    capture.dispose();
  }
}

/** A file system for spoolStream that records the temporary directory and every write (Arrange helper). */
function recordingFileSystem(
  overrides: Partial<SpoolFileSystem> & {
    onWrite?: (index: number) => void;
    failWrite?: (index: number) => boolean;
  } = {},
) {
  const record = {
    directory: undefined as string | undefined,
    handles: [] as Awaited<ReturnType<typeof open>>[],
    writes: [] as { directoryExists: boolean }[],
  };
  const fileSystem: SpoolFileSystem = {
    mkdtemp: async (prefix) => {
      record.directory = await (overrides.mkdtemp ?? mkdtemp)(prefix);
      return record.directory;
    },
    open: async (path, flags) => {
      const handle = await (overrides.open ?? open)(path, flags);
      record.handles.push(handle);
      const write = handle.write.bind(handle) as (
        ...args: unknown[]
      ) => Promise<{ bytesWritten: number }>;
      // テスト用に書き込みを観測・失敗させる (src のシームは fileSystem)。
      handle.write = (async (...args: unknown[]) => {
        const index = record.writes.length;
        record.writes.push({
          directoryExists: existsSync(record.directory!),
        });
        overrides.onWrite?.(index);
        if (overrides.failWrite?.(index)) {
          throw Object.assign(new Error("no space left on device"), {
            code: "ENOSPC",
          });
        }
        return write(...args);
      }) as typeof handle.write;
      return handle;
    },
    unlink: overrides.unlink ?? unlink,
    rmdir: overrides.rmdir ?? rmdir,
  };
  return { fileSystem, record };
}

describe("werift/polyfill mp4/webm stream spooling", () => {
  const recordings: RecordedMedia[] = [];
  let a: Buffer;
  let b: Buffer;
  beforeAll(async () => {
    const recordedA = await recordWeriftWebm({ tag: 1, seconds: 1 });
    const recordedB = await recordWeriftWebm({ tag: 2, seconds: 1 });
    recordings.push(recordedA, recordedB);
    a = await readFile(recordedA.path);
    b = await readFile(recordedB.path);
  });
  afterAll(async () => {
    await Promise.all(recordings.map((media) => media.cleanup()));
  });

  test.each(["readable", "web"] as const)(
    "a stream is written to an unlinked temporary file at most one chunk ahead of the disk (%s)",
    async (kind) => {
      // Arrange: 1 KiB ずつ渡すストリームと、書き込みを記録するファイルシステムを用意する。
      const media = await createH264Mp4({ seconds: 2, fillerBytes: 2048 });
      const chunk = 1024;
      const { stream, state } = createCountingStream(media, {
        kind,
        chunkSize: chunk,
      });
      const pulledAtWrite: number[] = [];
      const { fileSystem, record } = recordingFileSystem({
        onWrite: () => pulledAtWrite.push(state.pulled),
      });

      // Act: 一時ファイルへ書き出す。
      const file = await spoolStream(stream, new AbortController().signal, {
        fileSystem,
      });
      try {
        // Assert: 書き出しを始めた時点で一時ファイルとディレクトリは消えている。
        expect(record.writes.length).toBeGreaterThan(10);
        expect(record.writes.every((w) => !w.directoryExists)).toBe(true);
        // Assert: 各書き込みの時点で、読んだバイト数と書き終えたバイト数の差は 1 チャンク以下。
        pulledAtWrite.forEach((pulled, index) => {
          expect(pulled - index * chunk).toBeLessThanOrEqual(chunk);
        });
        // Assert: 一時ファイルの中身・大きさ・先頭バイトは入力と同じ。
        expect(file.size).toBe(media.length);
        expect(Buffer.from(await file.read(0, file.size))).toEqual(media);
        expect(file.head).toEqual(media.subarray(0, file.head.length));
      } finally {
        file.release();
      }
      // Assert: 最後の参照を手放すとファイルハンドルは閉じる。
      expect(file.referenceCount).toBe(0);
      await waitUntil(() => record.handles[0].fd === -1);
    },
  );

  test("abort, a stream error and a temporary file that cannot be created or written close the stream and the file and keep nothing in memory", async () => {
    // Arrange: 失敗の種類ごとに、ストリームとファイルシステムを用意する。
    const media = await createH264Mp4({ seconds: 1, fillerBytes: 2048 });
    const chunk = 1024;
    const cases: {
      name: string;
      setup: () => {
        files: ReturnType<typeof recordingFileSystem>;
        signal: AbortSignal;
      };
      error: RegExp | string;
    }[] = [
      {
        name: "abort",
        error: "AbortError",
        setup: () => {
          const controller = new AbortController();
          const files = recordingFileSystem({
            onWrite: (index) => index === 3 && controller.abort(),
          });
          return { files, signal: controller.signal };
        },
      },
      {
        name: "mkdtemp fails",
        error: /pass path or binary/,
        setup: () => ({
          files: recordingFileSystem({
            mkdtemp: () => Promise.reject(new Error("ENOENT: no tmpdir")),
          }),
          signal: new AbortController().signal,
        }),
      },
      {
        name: "unlink fails",
        error: /pass path or binary/,
        setup: () => ({
          files: recordingFileSystem({
            // 最初の unlink だけ失敗させる (後始末の unlink は成功する)。
            unlink: (() => {
              let calls = 0;
              return (path: string) =>
                calls++ === 0
                  ? Promise.reject(new Error("EPERM"))
                  : unlink(path);
            })(),
          }),
          signal: new AbortController().signal,
        }),
      },
      {
        name: "write fails (ENOSPC)",
        error: /no space left on device.*pass path or binary/,
        setup: () => ({
          files: recordingFileSystem({ failWrite: (index) => index === 2 }),
          signal: new AbortController().signal,
        }),
      },
    ];

    for (const { name, setup, error } of cases) {
      // Act: 書き出しを失敗させる。
      const { stream, state } = createCountingStream(media, {
        chunkSize: chunk,
      });
      const { files, signal } = setup();
      const outcome = await spoolStream(stream, signal, {
        fileSystem: files.fileSystem,
      }).then(
        () => undefined,
        (reason: DOMException) => reason,
      );

      // Assert: 期待した種類のエラーで reject し、ストリームは閉じ、先読みしていない。
      expect(outcome, name).toBeInstanceOf(DOMException);
      if (typeof error === "string") {
        expect(outcome!.name, name).toBe(error);
      } else {
        expect(outcome!.name, name).toBe("NotReadableError");
        expect(outcome!.message, name).toMatch(error);
      }
      expect(state.closed, name).toBe(true);
      expect(state.pulled, name).toBeLessThanOrEqual(5 * chunk);
      // Assert: 開いた一時ファイルは閉じ、ディレクトリは残らない。
      await waitUntil(() =>
        files.record.handles.every((handle) => handle.fd === -1),
      );
      if (files.record.directory) {
        expect(existsSync(files.record.directory), name).toBe(false);
      }
    }

    // Act: ストリーム自体がエラーになる。
    let pushed = 0;
    const failing = new Readable({
      read() {
        if (pushed++ < 2) {
          this.push(media.subarray(0, chunk));
        } else {
          this.destroy(new Error("upstream reset"));
        }
      },
    });
    const handles = await trackFileHandles();
    try {
      await expect(
        spoolStream(failing, new AbortController().signal),
      ).rejects.toThrow("upstream reset");

      // Assert: 書き出していた一時ファイルは閉じる。
      expect(handles.written.size).toBe(1);
      await waitUntil(() => handles.open().length === 0);
    } finally {
      handles.restore();
    }
  });

  test("the register maps a stream error and an unusable TMPDIR to NotReadableError (the latter suggesting path / binary)", async () => {
    // Arrange: 存在しない TMPDIR にする。
    const previous = process.env.TMPDIR;
    const register = createMp4WebmRegister({ stream: Readable.from([a]) });
    try {
      process.env.TMPDIR = join(tmpdir(), "werift-missing-tmpdir", "nested");

      // Act: 一時ファイルを作れない状態でプレイヤーを用意する。
      const noTmp = await register.prepare!().then(
        () => undefined,
        (error: DOMException) => error,
      );

      // Assert: path / binary を勧める NotReadableError になる。
      expect(noTmp?.name).toBe("NotReadableError");
      expect(noTmp?.message).toMatch(/pass path or binary/);
    } finally {
      if (previous === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = previous;
      }
      register.dispose();
    }

    // Act: 途中でエラーになるストリームでプレイヤーを用意する。
    const broken = createMp4WebmRegister({
      stream: new Readable({
        read() {
          this.destroy(new Error("upstream reset"));
        },
      }),
    });
    const result = await broken.prepare!().then(
      () => undefined,
      (error: DOMException) => error,
    );

    // Assert: 従来どおり NotReadableError になる。
    expect(result?.name).toBe("NotReadableError");
    expect(result?.message).toMatch(/upstream reset/);
    broken.stop();
  });

  test.each(["Readable", "ReadableStream"] as const)(
    "a %s plays, loops, is acquired again after stop() and is replaced like a binary input",
    async (kind) => {
      // Arrange: 同じ録画を stream 入力と binary 入力で登録する (loop)。
      const toStream = (bytes: Buffer) =>
        kind === "Readable"
          ? Readable.from([bytes])
          : (Readable.toWeb(
              Readable.from([bytes]),
            ) as ReadableStream<Uint8Array>);
      const run = async (
        options: Parameters<typeof createMp4WebmRegister>[0],
        next: Parameters<
          ReturnType<typeof createMp4WebmRegister>["replaceSource"]
        >[0],
      ) => {
        const { register, acquire, cleanup } = arrangeMp4WebmRegister(options);
        try {
          // Act: 1 周 + 10 フレーム再生し、stop 後に取り直し、別の録画へ差し替える。
          const first = await acquire({ video: true });
          const lap = await nextVideoFrames(first.video!, 40);
          register.stop();
          const again = await acquire({ video: true });
          const restarted = await nextVideoFrames(again.video!, 5);
          await register.replaceSource(next);
          const replaced = (await nextVideoFrames(again.video!, 20)).filter(
            (frame) => frame.startsWith("2:"),
          );
          return {
            lap,
            restarted: restarted.map((frame) => frame.split(":")[0]),
            replaced: replaced.length,
            mimeType: register.mimeType,
            kinds: [...register.kinds],
          };
        } finally {
          register.stop();
          cleanup();
        }
      };
      const handles = await trackFileHandles();
      try {
        const fromBinary = await run({ binary: a, loop: true }, { binary: b });
        const fromStream = await run(
          { stream: toStream(a), loop: true },
          { stream: toStream(b) },
        );

        // Assert: stream 入力は binary 入力と同じ順にフレームを送り、ループし、取り直し・差し替えも同じ結果になる。
        expect(fromBinary.lap.indexOf("1:0")).toBeGreaterThan(0);
        expect(fromStream.replaced).toBeGreaterThan(5);
        expect(fromStream).toEqual(fromBinary);
        // Assert: どの一時ファイルも閉じる。
        await waitUntil(() => handles.open().length <= 1);
      } finally {
        handles.restore();
      }
    },
    30_000,
  );

  test("a lazy replaceSource({ stream }) infers kinds from the head only when it holds the whole moov / Tracks", async () => {
    // Arrange: 先頭 64 KiB を超える 100 KB のファイル。映像トラックの記述は先頭に、音声トラックの記述は 80 KB の位置に置く。
    const size = 100_000;
    const mp4 = (moovSize: number) => {
      const file = Buffer.alloc(size);
      file.writeUInt32BE(16, 0);
      file.write("ftypisom", 4, "ascii");
      file.writeUInt32BE(moovSize, 16);
      file.write("moov", 20, "ascii");
      file.write("hdlr", 40, "ascii");
      file.write("vide", 52, "ascii");
      if (moovSize > 80_000) {
        file.write("hdlr", 80_000, "ascii");
        file.write("soun", 80_012, "ascii");
      } else {
        file.writeUInt32BE(size - 16 - moovSize, 16 + moovSize);
        file.write("mdat", 20 + moovSize, "ascii");
      }
      return file;
    };
    // WebM: EBML ヘッダー、サイズ不明の Segment、Tracks を指す SeekHead (中に Tracks の ID がある)、
    // `voidBytes` の Void、そして映像の TrackType を先頭に持つ Tracks。
    const webm = (tracksSize: number, voidBytes = 0) => {
      const file = Buffer.alloc(size);
      let offset = 0;
      const put = (bytes: number[]) => {
        Buffer.from(bytes).copy(file, offset);
        offset += bytes.length;
      };
      put([0x1a, 0x45, 0xdf, 0xa3, 0x80]);
      put([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff]);
      put([0xff, 0xff, 0xff, 0xff]);
      put([0x11, 0x4d, 0x9b, 0x74, 0x8f, 0x4d, 0xbb, 0x8c]);
      put([0x53, 0xab, 0x84, 0x16, 0x54, 0xae, 0x6b, 0x53, 0xac, 0x82]);
      put([0x00, 0x00]);
      if (voidBytes > 0) {
        put([0xec, 0x10]);
        file.writeUIntBE(voidBytes, offset, 3);
        offset += 3 + voidBytes;
      }
      put([0x16, 0x54, 0xae, 0x6b, 0x10]);
      file.writeUIntBE(tracksSize, offset, 3);
      offset += 3;
      const tracksStart = offset;
      put([0x83, 0x81, 0x01]);
      if (tracksSize > 80_000) {
        Buffer.from([0x83, 0x81, 0x02]).copy(file, tracksStart + 80_000 - 100);
      }
      return file;
    };
    const kindsAfterLazySwitch = async (file: Buffer) => {
      const { register, acquire, cleanup } = arrangeMp4WebmRegister({
        binary: await createH264Mp4({ seconds: 1, audioSeconds: 1 }),
      });
      try {
        // Arrange: 映像トラックを取り、先頭 1 KiB の後で止まるストリームを用意する。
        const { video } = await acquire({ video: true });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let pulled = false;
        const stream = Readable.from(
          (async function* () {
            yield file.subarray(0, 1024);
            pulled = true;
            await gate;
            yield file.subarray(1024);
          })(),
        );

        // Act: 差し替えを始め、ストリームを読んでいる間に最後のトラックを止めてから読み終える (遅延切り替え)。
        const replacing = register.replaceSource({ stream });
        await waitUntil(() => pulled);
        video!.stop();
        release();
        await replacing;
        return [...register.kinds].sort();
      } finally {
        register.stop();
        cleanup();
      }
    };

    // Assert: moov / Tracks が先頭に収まらないときは推定せず audio と video の両方にする (音声トラックを落とさない)。
    expect(await kindsAfterLazySwitch(mp4(90_000))).toEqual(["audio", "video"]);
    expect(await kindsAfterLazySwitch(webm(90_000))).toEqual([
      "audio",
      "video",
    ]);
    // Assert: 先頭に収まる moov / Tracks からは、そこに書かれた kinds (映像だけ) を推定する。
    expect(await kindsAfterLazySwitch(mp4(1_000))).toEqual(["video"]);
    expect(await kindsAfterLazySwitch(webm(1_000))).toEqual(["video"]);
    // Assert: SeekHead の中の Tracks の ID を Tracks と取り違えず、6000 バイトの Void の後ろにある本物の Tracks から推定する。
    expect(await kindsAfterLazySwitch(webm(1_000, 6_000))).toEqual(["video"]);
    // Assert: mediabunny が書いた (SeekHead のある) 64 KiB 超の WebM から、映像と音声を推定する。
    const written = await createVp8Webm({ seconds: 2, fillerBytes: 2_048 });
    expect(written.length).toBeGreaterThan(64 * 1024);
    expect(await kindsAfterLazySwitch(written)).toEqual(["audio", "video"]);
  });

  test("dispose() closes the temporary file at once and makes the register unusable", async () => {
    // Arrange: stream 入力の register で映像トラックを取り、一時ファイルに書き出させる。
    const handles = await trackFileHandles();
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      stream: Readable.from([a]),
    });
    try {
      const { video } = await acquire({ video: true });
      await nextVideoFrames(video!, 3);
      expect(handles.open()).toHaveLength(1);

      // Act: uninstall と同じく stop() してから、dispose() する。
      register.stop();
      await sleep(50);
      const openAfterStop = handles.open().length;
      register.dispose();

      // Assert: stop() では一時ファイルを残し (再 install で再生できる)、dispose() ですぐ閉じる。
      expect(openAfterStop).toBe(1);
      await waitUntil(() => handles.open().length === 0, 1_000);
      // Assert: dispose() の後は使えない。
      await expect(register.prepare!()).rejects.toMatchObject({
        name: "InvalidStateError",
      });
      await expect(register.replaceSource({ binary: b })).rejects.toMatchObject(
        { name: "InvalidStateError" },
      );
      // Assert: 2 回目の dispose() は何もしない。
      expect(() => register.dispose()).not.toThrow();
    } finally {
      cleanup();
      handles.restore();
    }
  });

  test("replaceSource and failed / aborted reads close every temporary file, and the old player keeps reading its file until the switch", async () => {
    // Arrange: 録画 A のストリームを登録し、映像を取得して再生中にする。
    const spooled = trackSpooledFiles();
    const handles = await trackFileHandles();
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      stream: Readable.from([a]),
      loop: true,
    });
    let hold: ReturnType<typeof holdNextInputOpen> | undefined;
    try {
      const { video } = await acquire({ video: true });
      await nextVideoFrames(video!, 3);
      const [fileA] = spooled.files;
      hold = holdNextInputOpen();

      // Act: 録画 B のストリームへ差し替え、新しい Input を開く途中で止める。
      const replaced = register.replaceSource({ stream: Readable.from([b]) });
      await hold.reached;

      // Assert: 切り替え前は A を手放さず、A の再生が続く。
      expect(fileA.referenceCount).toBeGreaterThan(0);
      expect(
        (await nextVideoFrames(video!, 3)).every((f) => f.startsWith("1:")),
      ).toBe(true);

      // Act: 切り替えを進める。
      hold.release();
      await replaced;

      // Assert: B へ切り替わり、古いプレイヤーが終わると A のファイルは閉じる。
      expect((await nextVideoFrames(video!, 10)).at(-1)).toMatch(/^2:/);
      await waitUntil(() => fileA.referenceCount === 0, 2_000);
      const fileB = [...spooled.files].find((file) => file !== fileA)!;
      expect(fileB.referenceCount).toBe(2);

      // Act: 読めない内容のストリーム、途中で失敗するストリーム、中断した差し替えを試す。
      const unreadable = await register
        .replaceSource({ stream: Readable.from([Buffer.from("not media")]) })
        .catch((error: DOMException) => error);
      const failing = await register
        .replaceSource({
          stream: new Readable({
            read() {
              this.destroy(new Error("upstream reset"));
            },
          }),
        })
        .catch((error: DOMException) => error);
      const controller = new AbortController();
      const pending = new Readable({ read() {} });
      pending.push(b.subarray(0, 100));
      const aborted = register
        .replaceSource({ stream: pending }, { signal: controller.signal })
        .catch((error: DOMException) => error);
      await sleep(30);
      controller.abort();

      // Assert: それぞれ NotReadableError / AbortError で reject し、B の再生は続く。
      expect((unreadable as DOMException).name).toBe("NotReadableError");
      expect((failing as DOMException).name).toBe("NotReadableError");
      expect(((await aborted) as DOMException).name).toBe("AbortError");
      expect(
        (await nextVideoFrames(video!, 3)).every((f) => f.startsWith("2:")),
      ).toBe(true);

      // Act: 停止する (stop は終端ではなく、register は B を持ち続ける)。
      register.stop();
      await sleep(50);

      // Assert: 書き出した一時ファイルのうち開いているのは register の B だけで、参照は 1。
      await waitUntil(() => handles.open().length === 1, 2_000);
      expect(fileB.referenceCount).toBe(1);
      expect(spooled.open()).toEqual([fileB]);

      // Act: 遅延差し替えで B を手放す。
      await register.replaceSource({ binary: a });

      // Assert: すべての一時ファイルが閉じ、手放したファイルを読んでいない。
      await waitUntil(() => handles.open().length === 0, 2_000);
      expect(spooled.open()).toEqual([]);
      expect(spooled.readsAfterRelease).toEqual([]);
    } finally {
      hold?.release();
      hold?.restore();
      register.stop();
      cleanup();
      spooled.restore();
      handles.restore();
    }
  }, 30_000);

  test("path reads the file through a handle on demand: loops and a new acquire after stop() read about the media, not the whole file; a missing file is NotReadableError", async () => {
    // Arrange: 1 秒の MP4 の後ろに 64 MiB の空き領域がある (疎な) ファイルを用意する。
    const media = await createH264Mp4({ seconds: 1, audioSeconds: 1 });
    const dir = await mkdtemp(join(tmpdir(), "werift-path-"));
    const path = join(dir, "padded.mp4");
    await writeVirtualFile(paddedMp4(media, 64 * 2 ** 20), path);
    const handles = await trackFileHandles();
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path,
      loop: true,
    });
    try {
      // Act: 2 周以上ループし、stop 後に取り直す。
      const first = await acquire({ video: true });
      await nextVideoFrames(first.video!, 70);
      register.stop();
      const again = await acquire({ video: true });
      await nextVideoFrames(again.video!, 10);

      // Assert: ファイルハンドルから読み、読んだ量はメディアの数倍程度 (ファイル全体の 64 MiB ではない)。
      expect(handles.state.bytesRead).toBeGreaterThan(0);
      expect(handles.state.bytesRead).toBeLessThan(8 * 2 ** 20);
    } finally {
      register.stop();
      cleanup();
      handles.restore();
      await unlink(path);
      await rmdir(dir);
    }

    // Act: 存在しないファイルを取得する。
    const missing = arrangeMp4WebmRegister({ path: join(dir, "missing.mp4") });
    try {
      const result = await missing.acquire({ video: true }).then(
        () => undefined,
        (error: DOMException) => error,
      );

      // Assert: NotReadableError になる。
      expect(result?.name).toBe("NotReadableError");
    } finally {
      missing.register.stop();
      missing.cleanup();
    }
  }, 30_000);
});
