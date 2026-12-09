// createRemoteMediaPlayer({ source }): GCS / S3 / HTTP Range のような範囲読み込みの入力。
import { readFile } from "fs/promises";
import { Readable } from "stream";

import {
  createRemoteMediaPlayer,
  type RemoteMediaPlayer,
  type RemoteMediaPlayerOptions,
} from "../../src/nonstandard";
import {
  captureSentMedia,
  createH264Mp4,
  createRecordingRangeSource,
  createVp8Webm,
  type RangeReturn,
  recordWeriftWebm,
  sleep,
} from "./remoteMediaPlayerTestUtils";
import { waitUntil } from "./userMediaTestUtils";

/** The first `count` video frames sent since the `change`-th source change (Act helper). */
async function nextFrames(
  capture: ReturnType<typeof captureSentMedia>,
  change: number,
  count: number,
) {
  await waitUntil(
    () => capture.videoFramesSince(change).length >= count,
    3_000,
  );
  return capture.videoFramesSince(change).slice(0, count);
}

/** Collects unhandled rejections while `run` runs (Arrange / Assert helper). */
async function withUnhandledRejections(
  run: (unhandled: unknown[]) => Promise<void>,
) {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await run(unhandled);
    await sleep(50);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

describe("nonstandard/remoteMediaPlayer source input", () => {
  test.each([
    ["MP4 (H.264 + Opus)", "mp4"],
    ["WebM with Cues", "webm"],
  ] as const)(
    "%s: play / seek / pause / stop match the buffer input",
    async (_, format) => {
      // Arrange: 同じファイルを buffer 入力と source 入力で開く。
      const media =
        format === "webm"
          ? await createVp8Webm({ seconds: 4 })
          : await createH264Mp4({ seconds: 4, audioSeconds: 4 });
      const range = createRecordingRangeSource(media, { delayMs: 2 });
      const reference = await createRemoteMediaPlayer({ buffer: media });
      const player = await createRemoteMediaPlayer({ source: range.source });
      const captures = [reference, player].map(captureSentMedia);
      try {
        // Assert: duration は buffer 入力と同じ。
        expect(player.duration).toBe(reference.duration);

        // Act: 停止中に 2.5 秒へシークする。
        const seeks = await Promise.all(
          [reference, player].map((p) => p.seek(2.5)),
        );

        // Assert: { requested, actual } は buffer 入力と同じ。
        expect(seeks[1]).toEqual(seeks[0]);

        // Act: 再生し、最初の 3 フレームを集める。
        await Promise.all([reference, player].map((p) => p.play()));
        const firstFrames = await Promise.all(
          captures.map((capture) => nextFrames(capture, 0, 3)),
        );

        // Assert: シーク位置から送る映像フレームは buffer 入力と同じ。
        expect(firstFrames[1]).toEqual(firstFrames[0]);

        // Act: 再生中に 1.2 秒へシークし、一時停止してから再開する。
        const playingSeeks = await Promise.all(
          [reference, player].map((p) => p.seek(1.2)),
        );
        const afterSeek = await Promise.all(
          captures.map((capture) => nextFrames(capture, 1, 3)),
        );
        for (const p of [reference, player]) {
          p.pause();
        }

        // Assert: 再生中のシークも buffer 入力と同じ位置・同じフレームになり、pause で paused になる。
        expect(playingSeeks[1]).toEqual(playingSeeks[0]);
        expect(afterSeek[1]).toEqual(afterSeek[0]);
        expect(player.state).toBe("paused");

        // Act: 停止する。
        player.stop();
        await sleep(50);

        // Assert: stop の後は読み込みが始まらず、読み途中の signal は abort されている。
        const readsAtStop = range.reads.length;
        await sleep(100);
        expect(range.reads.length).toBe(readsAtStop);
        expect(range.reads.every(({ signal }) => signal.aborted)).toBe(true);
        expect(player.state).toBe("stopped");
      } finally {
        for (const capture of captures) {
          capture.dispose();
        }
        reference.stop();
        player.stop();
      }
    },
    20_000,
  );

  test("WebM with Cues: creation plus a seek to the middle reads less than half of the file (and the bytes without Cues are recorded)", async () => {
    // Arrange: フレームごとに 4 KiB を足した 20 秒の WebM (SeekHead → Cues あり) と、werift MediaRecorder の録画 (ファイル / Cues のない stream 出力) を用意する。
    const withCues = await createVp8Webm({ seconds: 20, fillerBytes: 4096 });
    const recorded = await recordWeriftWebm({ seconds: 20, fillerBytes: 4096 });
    try {
      const measure = async (media: Buffer) => {
        const range = createRecordingRangeSource(media);
        const player = await createRemoteMediaPlayer({ source: range.source });
        try {
          const atCreation = range.bytesRead();
          await player.seek(player.duration / 2);
          return `${atCreation} at creation / ${range.bytesRead()} after a seek to the middle of ${media.length}`;
        } finally {
          player.stop();
        }
      };

      // Act: それぞれを source 入力で開き、中ほどへシークする。
      const cues = createRecordingRangeSource(withCues);
      const player = await createRemoteMediaPlayer({ source: cues.source });
      const atCreation = cues.bytesRead();
      await player.seek(player.duration / 2);
      player.stop();
      const recordedFile = await measure(await readFile(recorded.path));
      const noCues = await measure(recorded.streamBuffer);
      console.info(
        `[source] WebM with Cues: ${atCreation} at creation / ${cues.bytesRead()} after a seek to the middle of ${withCues.length}; ` +
          `werift MediaRecorder file: ${recordedFile}; without Cues: ${noCues}`,
      );

      // Assert: Cues があれば、作成とシークで読むのはファイルの半分未満。
      expect(cues.bytesRead()).toBeLessThan(withCues.length / 2);
    } finally {
      await recorded.cleanup();
    }
  }, 30_000);

  test.each([
    "uint8array",
    "buffer",
    "web",
    "readable",
    "foreign readable",
  ] as const satisfies RangeReturn[])(
    "read may return a Uint8Array, a Buffer, a ReadableStream or a Readable; a wrong length is an error (%s)",
    async (returns) => {
      // Arrange: read が指定の型を返す source を用意する。
      const media = await createH264Mp4({ seconds: 1, audioSeconds: 1 });
      const range = createRecordingRangeSource(media, { returns });

      // Act: 開いて最後まで再生する。
      const player = await createRemoteMediaPlayer({ source: range.source });
      const capture = captureSentMedia(player);
      try {
        await player.play();
        await waitUntil(() => player.state === "ended", 3_000);

        // Assert: どの型でも再生できる。
        expect(capture.sent().video.length).toBe(30);
      } finally {
        capture.dispose();
        player.stop();
      }

      // Act / Assert: 要求と違う長さを返すと、作成はエラーになる。
      await withUnhandledRejections(async (unhandled) => {
        const short = createRecordingRangeSource(media, {
          returns,
          length: (start, end) => Math.max(1, end - start - 1),
        });
        await expect(
          createRemoteMediaPlayer({ source: short.source }),
        ).rejects.toThrow();
        await sleep(20);
        expect(unhandled).toEqual([]);
      });
    },
    20_000,
  );

  test.each([
    "web",
    "readable",
    "foreign readable",
  ] as const satisfies RangeReturn[])(
    "every stream read returns (%s) is closed once its range is read, without waiting for stop() or GC",
    async (returns) => {
      // Arrange: read がストリームを返す source で 2 秒のファイルを開く。
      const media = await createH264Mp4({ seconds: 2, audioSeconds: 2 });
      const range = createRecordingRangeSource(media, { returns });
      const player = await createRemoteMediaPlayer({ source: range.source });
      try {
        // Act: 最後まで再生する (stop() はまだ呼ばない)。
        await player.play();
        await waitUntil(() => player.state === "ended", 5_000);
        await sleep(20);

        // Assert: 読んだストリームは、範囲を読み終えた時点ですべて閉じている。
        expect(range.streams.length).toBeGreaterThan(0);
        expect(
          range.streams.filter((stream) => !stream.destroyed),
        ).toHaveLength(0);
      } finally {
        player.stop();
      }
    },
    20_000,
  );

  test("stop() aborts the signal of a read in flight; a read that fails rejects the creation, or pauses with onError while playing, without an unhandled rejection", async () => {
    // Arrange: キャッシュ (8 MiB) より大きい 6 秒の MP4 を用意する。
    const media = await createH264Mp4({
      seconds: 6,
      audioSeconds: 6,
      fillerBytes: 64 * 1024,
    });
    await withUnhandledRejections(async (unhandled) => {
      // Act: 読み込みが遅い source で再生し、読み途中で stop する。
      const slow = createRecordingRangeSource(media, { delayMs: 300 });
      const player = await createRemoteMediaPlayer({ source: slow.source });
      await player.play();
      const readsBefore = slow.reads.length;
      await waitUntil(
        () => slow.state.inFlight > 0 && slow.reads.length > readsBefore,
        5_000,
      );
      const inFlight = slow.reads.at(-1)!;
      player.stop();

      // Assert: 読み途中の read の signal が abort される。
      expect(inFlight.signal.aborted).toBe(true);

      // Act / Assert: 作成時の読み込み失敗は reject になる。
      const broken = createRecordingRangeSource(media, { fail: () => true });
      await expect(
        createRemoteMediaPlayer({ source: broken.source }),
      ).rejects.toThrow(/failed/);

      // Arrange: 作成後に読み込みが失敗し始める source で開く。
      let failing = false;
      const later = createRecordingRangeSource(media, {
        fail: () => failing,
      });
      const playing = await createRemoteMediaPlayer({ source: later.source });
      const errors: Error[] = [];
      playing.onError.subscribe((error) => errors.push(error));
      try {
        failing = true;

        // Act: 再生し、キャッシュにない範囲を読ませる。
        await playing.play();
        await waitUntil(() => errors.length > 0, 8_000);

        // Assert: 再生中の失敗は onError に届き、paused になる。
        expect(errors[0].message).toMatch(/failed/);
        expect(playing.state).toBe("paused");
      } finally {
        playing.stop();
      }
      // Assert: どの失敗も unhandled rejection にならない。
      await sleep(50);
      expect(unhandled).toEqual([]);
    });
  }, 30_000);

  test("createRemoteMediaPlayer needs exactly one of path, buffer, stream or source, and a valid size / read", async () => {
    // Arrange: 正しい source と、各種の不正な指定を用意する。
    const media = await createH264Mp4({ seconds: 1 });
    const { source } = createRecordingRangeSource(media);
    const invalid: unknown[] = [
      {},
      { buffer: media, source },
      { path: "/tmp/a.mp4", stream: Readable.from([media]) },
      { source: { size: -1, read: source.read } },
      { source: { size: 1.5, read: source.read } },
      { source: { size: "10", read: source.read } },
      { source: { size: media.length } },
      { source: { size: media.length, read: "not a function" } },
    ];

    // Act / Assert: 入力が 0 個・2 個以上、size / read が不正なら TypeError。
    for (const options of invalid) {
      await expect(
        createRemoteMediaPlayer(options as RemoteMediaPlayerOptions),
      ).rejects.toThrow(TypeError);
    }

    // Act / Assert: 正しい source は開ける。
    const player: RemoteMediaPlayer = await createRemoteMediaPlayer({ source });
    expect(player.duration).toBeCloseTo(1, 3);
    player.stop();
  });
});
