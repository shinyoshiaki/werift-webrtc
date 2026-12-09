// createRemoteMediaPlayer({ stream }): 先頭から再生に必要な分だけ順に読み、読んだ分は捨てる。

import { Input } from "mediabunny";
import { Readable } from "stream";

import { createRemoteMediaPlayer } from "../../src/nonstandard";
import {
  PlaybackEngine,
  SEQUENTIAL_CACHE_BYTES,
} from "../../src/nonstandard/userMedia/playbackEngine";
import {
  captureSentMedia,
  captureTrackRtp,
  createCountingStream,
  createH264Mp4,
  h264FrameInfo,
  paddedMp4,
  playToEnd,
  recordWeriftWebm,
  sleep,
  splitFrames,
  vp8FrameInfo,
} from "./remoteMediaPlayerTestUtils";
import { waitUntil } from "./userMediaTestUtils";

type Format =
  | "WebM (MediaRecorder stream output)"
  | "faststart MP4"
  | "fragmented MP4";

async function createMedia(format: Format) {
  if (format === "WebM (MediaRecorder stream output)") {
    const recorded = await recordWeriftWebm({ seconds: 2 });
    await recorded.cleanup();
    return recorded.streamBuffer;
  }
  return createH264Mp4({
    seconds: 2,
    audioSeconds: 2,
    fastStart: format === "faststart MP4" ? "in-memory" : "fragmented",
  });
}

describe("nonstandard/remoteMediaPlayer stream input", () => {
  describe.each([
    "WebM (MediaRecorder stream output)",
    "faststart MP4",
    "fragmented MP4",
  ] as const)("%s", (format) => {
    test.each(["Readable", "ReadableStream"] as const)(
      "plays to the end from a %s with the RTP of the buffer input",
      async (kind) => {
        // Arrange: 同じファイルを buffer 入力と stream 入力で開く。
        const media = await createMedia(format);
        const { stream, state } = createCountingStream(media, {
          kind: kind === "Readable" ? "readable" : "web",
          chunkSize: 512,
        });
        const reference = await createRemoteMediaPlayer({ buffer: media });
        const player = await createRemoteMediaPlayer({ stream });
        try {
          // Act: 両方を先頭から最後まで同時に再生する。
          const [expected, actual] = await Promise.all([
            playToEnd(reference),
            playToEnd(player),
          ]);

          // Assert: stream 入力は buffer 入力と同じ映像フレーム・音声パケットを同じ順に送る。
          expect(actual.video.length).toBeGreaterThan(30);
          expect(actual.audio.length).toBeGreaterThan(50);
          expect(actual).toEqual(expected);
          // Assert: 最後まで読み、終端で ended になる。
          expect(state.pulled).toBe(media.length);
          expect(player.state).toBe("ended");
        } finally {
          reference.stop();
          player.stop();
        }
      },
      20_000,
    );
  });

  test("duration is the metadata value or Infinity, and the stream end keeps currentTime where playback ended", async () => {
    // Arrange: メタデータに長さのある faststart MP4、ない断片化 MP4、werift MediaRecorder の stream 出力 (仮の 24 時間) を用意する。
    const faststart = await createMedia("faststart MP4");
    const fragmented = await createMedia("fragmented MP4");
    const webm = await createMedia("WebM (MediaRecorder stream output)");

    // Act: それぞれを stream 入力で開く。
    const players = await Promise.all(
      [faststart, fragmented, webm].map((media) =>
        createRemoteMediaPlayer({ stream: Readable.from([media]) }),
      ),
    );
    try {
      // Assert: duration はメタデータの値、なければ Infinity (末尾を読んで求めない)。
      expect(players[0].duration).toBeCloseTo(2, 3);
      expect(players[1].duration).toBe(Number.POSITIVE_INFINITY);
      expect(players[2].duration).toBe(86_400);

      // Act: 長さのない断片化 MP4 を最後まで再生する。
      await playToEnd(players[1]);

      // Assert: ended の位置は再生した長さ (Infinity にしない)。
      expect(players[1].currentTime).toBeGreaterThan(1.5);
      expect(players[1].currentTime).toBeLessThan(3);
    } finally {
      for (const player of players) {
        player.stop();
      }
    }
  }, 20_000);

  test.each(["faststart MP4", "fragmented MP4"] as const)(
    "%s: reads the header (and the first fragment) at creation, and while playing no further than about two seconds past the sent position",
    async (format) => {
      // Arrange: フレームごとに 4 KiB を足した 3 秒のファイルを 1 KiB ずつ読むストリームにする。
      const media = await createH264Mp4({
        seconds: 3,
        audioSeconds: 3,
        fastStart: format === "faststart MP4" ? "in-memory" : "fragmented",
        fillerBytes: 4096,
      });
      const chunk = 1024;
      const { stream, state } = createCountingStream(media, {
        kind: "readable",
        chunkSize: chunk,
      });

      // Act: 開く。
      const player = await createRemoteMediaPlayer({ stream });
      const atCreation = state.pulled;
      try {
        // Act: 再生しながら、読んだバイト数と送った位置を記録する。
        const samples: { pulled: number; sent: number }[] = [];
        const video = captureTrackRtp(player.video!);
        const timer = setInterval(() => {
          samples.push({ pulled: state.pulled, sent: player.currentTime });
        }, 50);
        await playToEnd(player);
        clearInterval(timer);
        video.dispose();

        // Assert: 作成時に読むのはヘッダーと最初のパケットの近く (断片化 MP4 は最初の 1 秒の断片) まで。
        expect(atCreation).toBeLessThan(
          format === "faststart MP4"
            ? media.length / 10
            : media.length / 3 + chunk * 8,
        );
        // Assert: 再生中は送った位置より約 2 秒 (mediabunny の 1 秒分のパケットキュー + MP4 のチャンク / 次の断片) を超えて先を読まない。
        const bytesPerSecond = media.length / 3;
        const lookaheadSeconds = 2;
        expect(samples.length).toBeGreaterThan(20);
        for (const { pulled, sent } of samples) {
          expect(pulled).toBeLessThanOrEqual(
            atCreation + (sent + lookaheadSeconds) * bytesPerSecond + chunk,
          );
        }
        expect(state.pulled).toBe(media.length);
      } finally {
        player.stop();
      }
    },
    20_000,
  );

  test("pause() → play() resumes at the next key frame with continuous seq / timestamp, and nothing is read while paused", async () => {
    // Arrange: 1/3 秒ごとにキーフレームのある 3 秒の録画を stream 入力で開く。
    const recorded = await recordWeriftWebm({
      seconds: 3,
      keyframeIntervalFrames: 10,
    });
    await recorded.cleanup();
    const { stream, state } = createCountingStream(recorded.streamBuffer, {
      chunkSize: 256,
    });
    const player = await createRemoteMediaPlayer({ stream });
    const capture = captureSentMedia(player);
    try {
      // Act: 0.5 秒再生して一時停止し、停止中に読んだバイト数を見る。
      await player.play();
      await sleep(500);
      player.pause();
      await sleep(100);
      const beforePause = capture.video!.packets.length;
      const audioBeforePause = capture.audio!.packets.length;
      const pulledWhilePaused = state.pulled;
      await sleep(300);

      // Assert: 停止中はストリームを読まない。
      expect(state.pulled).toBe(pulledWhilePaused);

      // Act: 再開する。
      await player.play();
      await waitUntil(
        () =>
          splitFrames(capture.video!.sinceChange(1)).length >= 3 &&
          capture.audio!.sinceChange(1).length >= 3,
        3_000,
      );

      // Assert: 再開後の最初の映像フレームは、止めた位置より後のキーフレーム。
      const before = splitFrames(
        capture
          .video!.packets.slice(0, beforePause)
          .map(({ packet }) => packet),
      ).map(vp8FrameInfo);
      const after = splitFrames(capture.video!.sinceChange(1)).map(
        vp8FrameInfo,
      );
      expect(after[0].key).toBe(true);
      expect(after[0].index).toBeGreaterThan(before.at(-1)!.index);
      expect(after[0].index % 10).toBe(0);
      expect(after[1].index).toBe(after[0].index + 1);
      // Assert: RTP の seq は途切れず、timestamp は進む (映像・音声とも)。
      for (const [track, count] of [
        [capture.video!, beforePause],
        [capture.audio!, audioBeforePause],
      ] as const) {
        const last = track.packets[count - 1].packet.header;
        const first = track.sinceChange(1)[0].header;
        expect(first.sequenceNumber).toBe((last.sequenceNumber + 1) & 0xffff);
        expect((first.timestamp - last.timestamp) >>> 0 < 2 ** 31).toBe(true);
        expect(first.timestamp).not.toBe(last.timestamp);
      }
      // Assert: 音声は再開したキーフレームの時刻以降から送る。
      const firstAudioAfter = capture.audio!.sinceChange(1)[0].payload;
      const audioIndex = firstAudioAfter.readUInt16LE(2);
      expect(audioIndex / 50).toBeGreaterThanOrEqual(
        after[0].index / 30 - 1e-6,
      );
      // Assert: 再生位置は再開したキーフレームから進む。
      expect(player.currentTime).toBeGreaterThanOrEqual(after[0].index / 30);
    } finally {
      capture.dispose();
      player.stop();
    }
  }, 20_000);

  test.each(["faststart MP4", "fragmented MP4"] as const)(
    "%s: pause() before the first segment starts, then play(): starts from the beginning and reads no further than about two seconds past the sent position",
    async (format) => {
      // Arrange: フレームごとに 4 KiB を足した 6 秒のファイルを 1 KiB ずつ読むストリームにする。
      const media = await createH264Mp4({
        seconds: 6,
        audioSeconds: 6,
        fastStart: format === "faststart MP4" ? "in-memory" : "fragmented",
        fillerBytes: 4096,
      });
      const chunk = 1024;
      const { stream, state } = createCountingStream(media, {
        kind: "readable",
        chunkSize: chunk,
      });
      const player = await createRemoteMediaPlayer({ stream });
      const atCreation = state.pulled;
      const video = captureTrackRtp(player.video!);
      try {
        // Act: 最初のセグメントが始まる前に一時停止し、すぐ再開する。
        const first = player.play();
        player.pause();
        await expect(first).rejects.toMatchObject({ name: "AbortError" });
        await player.play();

        // Act: 1 秒再生しながら、読んだバイト数と送った位置を記録する。
        const samples: { pulled: number; sent: number }[] = [];
        const timer = setInterval(() => {
          samples.push({ pulled: state.pulled, sent: player.currentTime });
        }, 50);
        await sleep(1_000);
        clearInterval(timer);

        // Assert: 再生中は送った位置より約 2 秒を超えて先を読まない (ストリーム全体を読んでから始めない)。
        const bytesPerSecond = media.length / 6;
        const lookaheadSeconds = 2;
        expect(samples.length).toBeGreaterThan(10);
        for (const { pulled, sent } of samples) {
          expect(pulled).toBeLessThanOrEqual(
            atCreation + (sent + lookaheadSeconds) * bytesPerSecond + chunk,
          );
        }
        expect(state.pulled).toBeLessThan(media.length);
        // Assert: 何も送っていなかったので、先頭のキーフレーム (フレーム 0) から送る。
        const [firstFrame] = splitFrames(
          video.packets.map(({ packet }) => packet),
        ).map(h264FrameInfo);
        expect(firstFrame).toMatchObject({ key: true, index: 0 });
        expect(player.state).toBe("playing");
      } finally {
        video.dispose();
        player.stop();
      }
    },
    20_000,
  );

  test("pause() → play() inside the last GOP of a video-only stream ends where it paused, not at 0", async () => {
    // Arrange: キーフレームが先頭の 1 枚だけの、映像だけの 2 秒の録画を stream 入力で開く。
    const recorded = await recordWeriftWebm({
      seconds: 2,
      audio: false,
      keyframeIntervalFrames: 1_000,
    });
    await recorded.cleanup();
    const { stream } = createCountingStream(recorded.streamBuffer, {
      chunkSize: 256,
    });
    const player = await createRemoteMediaPlayer({ stream });
    try {
      // Act: 0.8 秒再生して一時停止する (以降にキーフレームはない)。
      await player.play();
      await sleep(800);
      player.pause();
      const paused = player.currentTime;

      // Act: 再開する。送るものが残っていないので ended になる。
      await player.play();
      const afterPlay = player.currentTime;
      await waitUntil(() => player.state === "ended", 3_000);

      // Assert: 再生位置は 0 に戻らず、止めた位置以上のまま ended になる。
      expect(paused).toBeGreaterThan(0.5);
      expect(afterPlay).toBeGreaterThanOrEqual(paused - 0.05);
      expect(player.currentTime).toBeGreaterThanOrEqual(paused - 0.05);
    } finally {
      player.stop();
    }
  }, 20_000);

  test("seek() rejects with NotSupportedError, loop: true is a TypeError, and play() after ended is an InvalidStateError", async () => {
    // Arrange: 1 秒の録画を stream 入力で開く。
    const recorded = await recordWeriftWebm({ seconds: 1 });
    await recorded.cleanup();
    const { stream, state } = createCountingStream(recorded.streamBuffer);

    // Act / Assert: loop: true は作成時に TypeError。
    await expect(
      createRemoteMediaPlayer({
        stream: Readable.from([recorded.streamBuffer]),
        loop: true,
      }),
    ).rejects.toThrow(TypeError);

    const player = await createRemoteMediaPlayer({ stream });
    try {
      // Act / Assert: seek は NotSupportedError で reject し、状態を変えない。
      await expect(player.seek(0.5)).rejects.toMatchObject({
        name: "NotSupportedError",
      });
      expect(player.state).toBe("idle");
      expect(player.currentTime).toBe(0);

      // Act / Assert: 最後まで送ると ended、その後の play は InvalidStateError。
      await playToEnd(player);
      expect(player.state).toBe("ended");
      await expect(player.play()).rejects.toMatchObject({
        name: "InvalidStateError",
      });
      expect(player.state).toBe("ended");
      await expect(player.seek(0)).rejects.toMatchObject({
        name: "NotSupportedError",
      });
    } finally {
      player.stop();
    }
    // Assert: stop でストリームは閉じられる。
    expect(state.closed).toBe(true);
  }, 20_000);

  test.each(["Readable", "ReadableStream"] as const)(
    "stop() while playing closes a %s, and closing the stream during creation rejects and disposes the Input",
    async (kind) => {
      // Arrange: 3 秒の録画を stream 入力で開いて再生する。
      const recorded = await recordWeriftWebm({ seconds: 3 });
      await recorded.cleanup();
      const counted = createCountingStream(recorded.streamBuffer, {
        kind: kind === "Readable" ? "readable" : "web",
        chunkSize: 256,
      });
      const player = await createRemoteMediaPlayer({ stream: counted.stream });
      await player.play();
      await sleep(200);

      // Act: 再生中に stop する。
      player.stop();

      // Assert: ストリームが cancel / destroy され、最後までは読んでいない。
      await waitUntil(() => counted.state.closed, 1_000);
      expect(counted.state.pulled).toBeLessThan(recorded.streamBuffer.length);

      // Arrange: ヘッダーの途中で止まるストリームを用意する。
      const dispose = vi.spyOn(Input.prototype, "dispose");
      const header = recorded.streamBuffer.subarray(0, 40);
      let sentHeader = false;
      const hanging = new Readable({
        read() {
          if (!sentHeader) {
            sentHeader = true;
            this.push(header);
          }
        },
      });
      const web =
        kind === "ReadableStream" ? Readable.toWeb(hanging) : undefined;
      try {
        // Act: 作成中にストリームを閉じる。
        const creating = createRemoteMediaPlayer({
          stream: (web ?? hanging) as Readable,
        });
        await waitUntil(() => sentHeader);
        await sleep(20);
        hanging.destroy(new Error("closed by the application"));

        // Assert: 作成は reject し、開いた Input は破棄される。
        await expect(creating).rejects.toThrow();
        expect(dispose).toHaveBeenCalled();
      } finally {
        dispose.mockRestore();
      }
    },
    20_000,
  );

  test("an MP4 whose moov follows a large mdat rejects with an error that suggests path, buffer or source", async () => {
    // Arrange: moov が mdat より後ろで、間に SEQUENTIAL_CACHE_BYTES を超える領域がある MP4 を用意する。
    const media = await createH264Mp4({ seconds: 1, audioSeconds: 1 });
    const file = paddedMp4(media, SEQUENTIAL_CACHE_BYTES + 2 ** 20, {
      box: "moov",
    });
    const { stream, state } = createCountingStream(file, {
      chunkSize: 2 ** 20,
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      // Act: stream 入力で開く。
      const result = createRemoteMediaPlayer({ stream });

      // Assert: 作成時点で、使える入力を勧めるエラーになり、ストリームは閉じられる。
      await expect(result).rejects.toThrow(/path, buffer or source/);
      expect(state.closed).toBe(true);
      await sleep(50);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 20_000);

  test("a read of dropped bytes while play() starts: play() rejects with the same error onError gets, which suggests path, buffer or source", async () => {
    // Arrange: stream 入力を開き、最初のセグメントの計画で、キャッシュから捨てた範囲を読むエラーを起こす。
    const recorded = await recordWeriftWebm({ seconds: 1 });
    await recorded.cleanup();
    const { stream } = createCountingStream(recorded.streamBuffer);
    const player = await createRemoteMediaPlayer({ stream });
    const errors: Error[] = [];
    player.onError.subscribe((error) => errors.push(error));
    const planSegment = vi
      .spyOn(
        PlaybackEngine.prototype as unknown as {
          planSegment: () => Promise<unknown>;
        },
        "planSegment",
      )
      .mockRejectedValueOnce(
        new Error(
          "Attempted to read data from an already-evicted part of the cache.",
        ),
      );
    try {
      // Act: 再生する。
      const error = await player.play().then(
        () => undefined,
        (reason: Error) => reason,
      );

      // Assert: play() の reject と onError は、使える入力を勧める同じエラー。
      expect(error?.message).toMatch(/path, buffer or source/);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBe(error);
    } finally {
      planSegment.mockRestore();
      player.stop();
    }
  });

  test("a fragment larger than the cache fails while playing: onError suggests path, buffer or source, the player pauses, and nothing is unhandled", async () => {
    // Arrange: 最初の断片の後ろに SEQUENTIAL_CACHE_BYTES を超える領域がある断片化 MP4 を開く。
    const media = await createH264Mp4({
      seconds: 3,
      audioSeconds: 3,
      fastStart: "fragmented",
    });
    const file = paddedMp4(media, SEQUENTIAL_CACHE_BYTES + 2 ** 20, {
      box: "moof",
      occurrence: 1,
    });
    const { stream } = createCountingStream(file, { chunkSize: 2 ** 20 });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const player = await createRemoteMediaPlayer({ stream });
    const errors: Error[] = [];
    player.onError.subscribe((error) => errors.push(error));
    try {
      // Act: 再生する。
      await player.play();
      await waitUntil(() => errors.length > 0, 5_000);

      // Assert: 使える入力を勧めるエラーが onError に届き、paused になる。
      expect(errors[0].message).toMatch(/path, buffer or source/);
      expect(player.state).toBe("paused");
      await sleep(50);
      expect(unhandled).toEqual([]);
    } finally {
      player.stop();
      process.off("unhandledRejection", onUnhandled);
    }
  }, 20_000);
});
