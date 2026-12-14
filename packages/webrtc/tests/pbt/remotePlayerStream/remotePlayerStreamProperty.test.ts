import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { createRemoteMediaPlayer } from "../../../src/nonstandard";
import {
  captureSentMedia,
  captureTrackRtp,
  createCountingStream,
  createH264Mp4,
  h264FrameInfo,
  inspectMedia,
  recordWeriftWebm,
  sleep,
  splitFrames,
  vp8FrameInfo,
} from "../../nonstandard/remoteMediaPlayerTestUtils";
import { waitUntil } from "../../nonstandard/userMediaTestUtils";

/**
 * `createRemoteMediaPlayer({ stream })` paused and resumed at any point a
 * seed draws (ticket 7cfeeb33 C6 / C8 / C9), including before the first
 * segment starts and inside the last GOP, for a werift MediaRecorder WebM
 * (with or without audio) or a faststart / fragmented H264 MP4 with key
 * frames every 5 to 40 frames requested (or only the first; scenes in
 * `SCENES`), read as a `Readable` or a `ReadableStream` in chunks of 512 B to
 * 4 KiB:
 * - the stream is never read further than about two seconds past what was
 *   sent (the creation's bytes + (currentTime + 2 s) of media + one chunk),
 *   and not at all while paused;
 * - after the resume the first video frame is the first key frame (as the
 *   container marks them, read by `inspectMedia`) after the last frame sent
 *   (frame 0 when nothing was sent), with seq continuing; when no key frame
 *   is left, no video is sent;
 * - currentTime never goes back below the paused position, and the player
 *   ends with the whole stream read.
 *
 * CI runs `WERIFT_REMOTE_PLAYER_STREAM_SEEDS` (default 6) seeds from
 * `WERIFT_REMOTE_PLAYER_STREAM_SEED` (default 1); each plays its 1 to 3.5 s
 * file in real time. Real time, so it keeps the package's retry in
 * `npm test` (the deep search runs `--retry=0` and replays a failure alone).
 */
const { cases, title, seedSelected } = propertySeeds(
  "WERIFT_REMOTE_PLAYER_STREAM",
  { seeds: 6 },
);

const FPS = 30;
const LOOKAHEAD_SECONDS = 2;

/**
 * The key frames (frame indexes, as the container marks them) and the length
 * of the media: the oracle reads the file itself (a recording's stream output
 * can be shorter than the seconds asked for).
 */
async function inspect(media: Buffer) {
  const { keyframes, videoPackets } = await inspectMedia(media);
  const last = videoPackets.at(-1)!;
  return {
    keyFrames: keyframes.map((timestamp) => Math.round(timestamp * FPS)),
    seconds: last.timestamp + (last.duration || 1 / FPS),
  };
}

/**
 * The scene of a seed (`seed % 3`, so the CI seeds cover each): a pause
 * before the first segment starts on a 3.5 s file (longer than the lookahead,
 * so reading it all is caught), a pause anywhere, or a pause in a file whose
 * only key frame is its first (inside the last GOP).
 */
const SCENES = ["before first segment", "anywhere", "last GOP"] as const;
type Scene = (typeof SCENES)[number];

/** A stream file a seed draws for `scene`, with its key frames and frame parser. */
async function drawFile(rng: SeededRandom, scene: Scene) {
  const requested =
    scene === "before first segment" ? 3.5 : rng.pick([1, 1.5, 2]);
  const keyframeIntervalFrames = scene === "last GOP" ? 1000 : rng.int(5, 41);
  const format = rng.pick([
    "webm",
    "webm video only",
    "faststart MP4",
    "fragmented MP4",
  ] as const);
  if (format.startsWith("webm")) {
    const recorded = await recordWeriftWebm({
      seconds: requested,
      keyframeIntervalFrames,
      audio: format === "webm",
      fillerBytes: 2048,
    });
    await recorded.cleanup();
    return {
      format,
      media: recorded.streamBuffer,
      ...(await inspect(recorded.streamBuffer)),
      frameInfo: vp8FrameInfo,
    };
  }
  const media = await createH264Mp4({
    seconds: requested,
    audioSeconds: requested,
    keyframeIntervalFrames,
    fastStart: format === "faststart MP4" ? "in-memory" : "fragmented",
    fillerBytes: 2048,
  });
  return {
    format,
    media,
    ...(await inspect(media)),
    frameInfo: h264FrameInfo,
  };
}

const exercised = {
  beforeFirstSegment: 0,
  resumedAtKeyFrame: 0,
  noKeyFrameLeft: 0,
};

describe("remote player stream pause / resume property", () => {
  test.each(cases)(
    title(
      "どこで止めて再開しても、送った位置 + 約 2 秒より先を読まず、次のキーフレームから seq を続けて送り、位置は戻らない",
    ),
    async ({ seed }) => {
      // Arrange: seed が選んだファイル・ストリームの種類・チャンク・止める位置。
      const rng = seededRandom(seed);
      const scene = SCENES[seed % SCENES.length];
      const file = await drawFile(rng, scene);
      const chunk = rng.pick([512, 1024, 4096]);
      const { stream, state } = createCountingStream(file.media, {
        kind: rng.pick(["readable", "web"] as const),
        chunkSize: chunk,
      });
      const pauseAt =
        scene === "before first segment"
          ? 0
          : rng.between(0.1, Math.max(0.15, file.seconds - 0.2));
      const player = await createRemoteMediaPlayer({ stream });
      const atCreation = state.pulled;
      const video = captureTrackRtp(player.video!);
      const bytesPerSecond = file.media.length / file.seconds;
      const overRead: string[] = [];
      const timer = setInterval(() => {
        const limit =
          atCreation +
          (player.currentTime + LOOKAHEAD_SECONDS) * bytesPerSecond +
          chunk;
        if (state.pulled > limit)
          overRead.push(`${state.pulled} > ${limit} at ${player.currentTime}`);
      }, 20);
      try {
        // Act: 再生し、pauseAt 秒で止める (0 なら最初のセグメントが始まる前に止める)。
        const first = player.play();
        if (pauseAt === 0) {
          player.pause();
          await expect(first).rejects.toMatchObject({ name: "AbortError" });
          exercised.beforeFirstSegment++;
        } else {
          await first;
          await sleep(pauseAt * 1000);
          player.pause();
        }
        const paused = player.currentTime;
        await sleep(50);
        const beforeResume = splitFrames(video.packets.map((p) => p.packet));
        const pulledWhilePaused = state.pulled;
        await sleep(150);

        // Assert: 止めている間はストリームを読まない。
        expect(state.pulled).toBe(pulledWhilePaused);

        // Act: 再開し、最後まで再生する。
        const sentBefore = beforeResume.flat().length;
        await player.play();
        const afterPlay = player.currentTime;
        await waitUntil(
          () => player.state === "ended",
          (file.seconds + 3) * 1000,
        );
        clearInterval(timer);

        // Assert: 再開後の最初の映像フレームは、止める前に送った最後のフレームより後のキーフレーム (何も送っていなければフレーム 0)。
        const frames = splitFrames(video.packets.map((p) => p.packet));
        const after = frames.slice(beforeResume.length).map(file.frameInfo);
        const lastSent =
          beforeResume.length > 0
            ? file.frameInfo(beforeResume.at(-1)!).index
            : -1;
        const nextKey = file.keyFrames.find((index) => index > lastSent);
        if (nextKey != undefined) {
          expect(after[0]?.key).toBe(true);
          expect(after[0]?.index).toBe(nextKey);
          exercised.resumedAtKeyFrame++;
        } else {
          // キーフレームが残っていなければ映像は送らない。
          expect(after).toEqual([]);
          exercised.noKeyFrameLeft++;
        }
        // Assert: seq は途切れない。
        const packets = video.packets.map(
          (p) => p.packet.header.sequenceNumber,
        );
        if (sentBefore > 0 && packets.length > sentBefore) {
          expect(packets[sentBefore]).toBe(
            (packets[sentBefore - 1] + 1) & 0xffff,
          );
        }
        // Assert: 再生位置は止めた位置より戻らない。
        expect(afterPlay).toBeGreaterThanOrEqual(paused - 0.05);
        expect(player.currentTime).toBeGreaterThanOrEqual(paused - 0.05);
        // Assert: 送った位置 + 約 2 秒より先を読まず、最後まで読んで ended になる。
        expect(overRead).toEqual([]);
        expect(state.pulled).toBe(file.media.length);
      } finally {
        clearInterval(timer);
        video.dispose();
        player.stop();
      }
    },
    30_000,
  );

  test.skipIf(seedSelected)(
    "seeds paused before the first segment, resumed at a key frame and paused with no key frame left",
    () => {
      // Assert: 最初のセグメントの前で止める・キーフレームから再開する・キーフレームが残っていない、をそれぞれ調べた。
      for (const count of Object.values(exercised))
        expect(count).toBeGreaterThan(0);
    },
  );
});

describe("remote player stream pause / resume fixed cases", () => {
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
});
