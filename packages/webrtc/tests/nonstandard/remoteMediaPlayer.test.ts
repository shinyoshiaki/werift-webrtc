import { useH264, useOPUS } from "../../src";
import {
  createRemoteMediaPlayer,
  type RemoteMediaPlayerState,
} from "../../src/nonstandard";
import { PlaybackEngine } from "../../src/nonstandard/userMedia/playbackEngine";
import {
  captureTrackRtp,
  connectPlayer,
  createH264Mp4,
  createRecordedPlayer,
  expectedKeyframe,
  h264FrameInfo,
  inspectMedia,
  recordWeriftWebm,
  sleep,
  splitFrames,
  vp8FrameInfo,
} from "./remoteMediaPlayerTestUtils";
import { createOpusWebmBuffer, waitUntil } from "./userMediaTestUtils";

describe("nonstandard/remoteMediaPlayer", () => {
  test("plays a WebM recorded by werift MediaRecorder (Cues + Duration) and seeks to the preceding key frame", async () => {
    // Arrange: werift の MediaRecorder で 4 秒 / 1 秒ごとにキーフレームの WebM を録画して開く。
    const { media, player, cleanup } = await createRecordedPlayer();
    try {
      const { keyframes, duration } = await inspectMedia(media.path);
      const video = captureTrackRtp(player.video!);

      // Act: 再生を始め、少し流してから 2.5 秒へシークする。
      await player.play();
      await sleep(200);
      const result = await player.seek(2.5);
      await waitUntil(() => video.sourceChanges.length === 1);
      await waitUntil(() => splitFrames(video.sinceChange(1)).length >= 3);

      // Assert: 総再生時間はファイルと一致し、着地点は 2.5 秒以前で最も近いキーフレーム。
      expect(player.duration).toBeCloseTo(duration, 3);
      expect(keyframes.length).toBeGreaterThan(2);
      expect(result.requested).toBe(2.5);
      expect(result.actual).toBeCloseTo(expectedKeyframe(keyframes, 2.5), 6);
      expect(result.actual).toBeLessThanOrEqual(result.requested);
      // Assert: シーク後に最初に送るフレームはそのキーフレーム、以降は続きのフレーム。
      const frames = splitFrames(video.sinceChange(1)).map(vp8FrameInfo);
      expect(frames[0].key).toBe(true);
      expect(frames[0].index).toBe(Math.round(result.actual * 30));
      expect(frames[1].index).toBe(frames[0].index + 1);
      // Assert: 再生位置は actual から進む。
      expect(player.currentTime).toBeGreaterThanOrEqual(result.actual);
      expect(player.currentTime).toBeLessThan(result.actual + 1);
      video.dispose();
    } finally {
      await cleanup();
    }
  });

  test.each([
    ["WebM without Cues / Duration", "webm"],
    ["MP4 (H264)", "mp4"],
  ] as const)("seeks in %s", async (_, kind) => {
    // Arrange: Cues のない WebM (中断された録画相当) と H264 の MP4 を用意する。
    const recorded = kind === "webm" ? await recordWeriftWebm() : undefined;
    const buffer =
      kind === "webm" ? recorded!.streamBuffer : await createH264Mp4();
    const player = await createRemoteMediaPlayer({ buffer });
    try {
      const { keyframes, duration } = await inspectMedia(buffer);
      const video = captureTrackRtp(player.video!);

      // Act: 再生中に 1.5 秒へシークする。
      await player.play();
      await sleep(100);
      const result = await player.seek(1.5);
      await waitUntil(() => splitFrames(video.sinceChange(1)).length >= 2);

      // Assert: インデックスがなくても総再生時間とシーク位置が求まり、キーフレームから再開する。
      expect(player.duration).toBeCloseTo(duration, 3);
      expect(result.actual).toBeCloseTo(expectedKeyframe(keyframes, 1.5), 6);
      const [first] = splitFrames(video.sinceChange(1));
      const info = kind === "webm" ? vp8FrameInfo(first) : h264FrameInfo(first);
      expect(info.key).toBe(true);
      expect(info.index).toBe(Math.round(result.actual * 30));
      if (kind === "mp4") {
        // H264: avcC の SPS / PPS を IDR の前に送る。
        expect(h264FrameInfo(first).nalTypes.slice(0, 3)).toEqual([7, 8, 5]);
      }
      video.dispose();
    } finally {
      player.stop();
      await recorded?.cleanup();
    }
  });

  test("state transitions: play / pause / seek while paused / ended / seek after end / play after end / stop", async () => {
    // Arrange: 1 秒の短い録画を開き、状態変化を記録する。
    const { player, cleanup } = await createRecordedPlayer({
      seconds: 1,
      keyframeIntervalFrames: 10,
    });
    const states: RemoteMediaPlayerState[] = [];
    player.onStateChange.subscribe((state) => states.push(state));
    let ended = 0;
    player.onEnded.subscribe(() => ended++);
    try {
      // Act / Assert: 作成直後は idle、play で playing。
      expect(player.state).toBe("idle");
      await player.play();
      expect(player.state).toBe("playing");

      // Act / Assert: pause で位置を保ったまま paused になり、位置は進まない。
      await sleep(150);
      player.pause();
      const pausedAt = player.currentTime;
      await sleep(100);
      expect(player.state).toBe("paused");
      expect(player.currentTime).toBe(pausedAt);
      expect(pausedAt).toBeGreaterThan(0.05);

      // Act / Assert: 一時停止中のシークは位置だけ変え、paused のまま。
      const seeked = await player.seek(0.5);
      expect(player.state).toBe("paused");
      expect(player.currentTime).toBe(seeked.actual);

      // Act / Assert: play で再開し、終端で ended になり onEnded が 1 回届く。
      await player.play();
      await waitUntil(() => player.state === "ended", 3_000);
      expect(ended).toBe(1);
      expect(player.currentTime).toBe(player.duration);

      // Act / Assert: 終端後のシークは paused へ移り、位置が変わる。
      const afterEnd = await player.seek(0.2);
      expect(player.state).toBe("paused");
      expect(player.currentTime).toBe(afterEnd.actual);

      // Act / Assert: ended の後の play は先頭から再生する。
      await player.seek(player.duration);
      await player.play();
      await waitUntil(() => player.state === "ended", 3_000);
      await player.play();
      expect(player.state).toBe("playing");
      expect(player.currentTime).toBeLessThan(0.3);

      // Act / Assert: stop は終端。以後の play / seek は InvalidStateError。
      player.stop();
      player.stop();
      expect(player.state).toBe("stopped");
      await expect(player.play()).rejects.toMatchObject({
        name: "InvalidStateError",
      });
      await expect(player.seek(0)).rejects.toMatchObject({
        name: "InvalidStateError",
      });
      expect(states).toEqual([
        "playing",
        "paused",
        "playing",
        "ended",
        "paused",
        "playing",
        "ended",
        "playing",
        "stopped",
      ]);
    } finally {
      await cleanup();
    }
  });

  test("seek while not playing: currentTime reports the requested position during the lookup, play() starts from it, and a failed or superseded seek leaves the committed position unchanged", async () => {
    // Arrange: キーフレームが 1 秒ごとの 4 秒の録画を開き、1 秒へシークしておく。key frame の検索は止められるようにする。
    const { player, cleanup } = await createRecordedPlayer({ seconds: 4 });
    const original = PlaybackEngine.prototype.locate;
    const locate = vi.spyOn(PlaybackEngine.prototype, "locate");
    const holdLookup = () => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      locate.mockImplementationOnce(async function (
        this: PlaybackEngine,
        position: number,
      ) {
        await released;
        return original.call(this, position);
      });
      return release;
    };
    try {
      const committed = (await player.seek(1.0)).actual;

      // Act: 検索が失敗するシーク。
      locate.mockRejectedValueOnce(new Error("lookup failed"));
      const failed = await player.seek(3.2).catch((error) => error);

      // Assert: 失敗したシークは確定済みの位置を変えない。
      expect((failed as Error).message).toBe("lookup failed");
      expect(player.currentTime).toBe(committed);

      // Act: 検索中のシークを後のシークで追い越す。
      const releaseFirst = holdLookup();
      const first = player.seek(3.2).catch((error) => error);
      const duringLookup = player.currentTime;
      const second = await player.seek(2.5);
      releaseFirst();

      // Assert: 検索中は要求した位置を返し、追い越されたシークは AbortError で、位置は最新のシークの結果になる。
      expect(duringLookup).toBe(3.2);
      expect((await first).name).toBe("AbortError");
      expect(second.actual).toBeCloseTo(2, 1);
      expect(player.currentTime).toBe(second.actual);

      // Act: 検索中に play() する。
      const releaseThird = holdLookup();
      const third = player.seek(3.5);
      const launch = vi.spyOn(PlaybackEngine.prototype, "launch");
      await player.play();
      const startedAt = player.currentTime;
      releaseThird();
      const result = await third;
      const launches = launch.mock.calls.length;
      launch.mockRestore();

      // Assert: play() は検索中のシークの位置 (3.5 以前のキーフレーム = 3 秒) から始まり、再生を続ける。
      expect(startedAt).toBeGreaterThanOrEqual(2.9);
      expect(startedAt).toBeLessThan(3.5);
      expect(result.actual).toBeCloseTo(3, 1);
      expect(player.state).toBe("playing");
      // Assert: 検索が終わってもシークは同じキーフレームから再開し直さない (launch は play() の 1 回だけ)。
      expect(launches).toBe(1);
    } finally {
      locate.mockRestore();
      await cleanup();
    }
  });

  test("seek → play() → pause() during the lookup: the paused position is kept when the lookup ends, and the next play() resumes from it", async () => {
    // Arrange: キーフレームが 1 秒ごとの 5 秒の録画を開き、key frame の検索を止められるようにする。
    const { player, cleanup } = await createRecordedPlayer({ seconds: 5 });
    const original = PlaybackEngine.prototype.locate;
    const locate = vi.spyOn(PlaybackEngine.prototype, "locate");
    try {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      locate.mockImplementationOnce(async function (
        this: PlaybackEngine,
        position: number,
      ) {
        await released;
        return original.call(this, position);
      });

      // Act: 2.5 秒へシークし、検索中に play() → 約 1.2 秒再生 → pause() してから検索を終える。
      const seeked = player.seek(2.5);
      await player.play();
      await sleep(1_200);
      player.pause();
      const pausedAt = player.currentTime;
      release();
      await seeked;
      const afterLookup = player.currentTime;
      await player.play();
      const resumedAt = player.currentTime;

      // Assert: 一時停止位置 (2 秒のキーフレームから約 1.2 秒 = 約 3.2 秒) は検索の完了で上書きされない。
      expect(pausedAt).toBeGreaterThan(2.9);
      expect(afterLookup).toBe(pausedAt);
      // Assert: 次の play() は一時停止位置以前のキーフレーム (3 秒) から再開する (シーク先 2 秒ではない)。
      expect(resumedAt).toBeGreaterThanOrEqual(2.95);
      expect(resumedAt).toBeLessThanOrEqual(pausedAt + 0.05);
    } finally {
      locate.mockRestore();
      await cleanup();
    }
  });

  test("seek while playing → pause() during the lookup: the seek still completes and the player stays paused at its key frame", async () => {
    // Arrange: キーフレームが 1 秒ごとの 5 秒の録画を 3.5 秒付近から再生し、key frame の検索を止められるようにする。
    const { player, cleanup } = await createRecordedPlayer({ seconds: 5 });
    const original = PlaybackEngine.prototype.locate;
    const locate = vi.spyOn(PlaybackEngine.prototype, "locate");
    try {
      await player.seek(3.5);
      await player.play();
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      locate.mockImplementationOnce(async function (
        this: PlaybackEngine,
        position: number,
      ) {
        await released;
        return original.call(this, position);
      });

      // Act: 再生中に 1.5 秒へシークし、検索中に pause() してから検索を終える。
      const seeked = player.seek(1.5);
      player.pause();
      release();
      const result = await seeked;

      // Assert: HTMLMediaElement と同じく、シークは完了して paused のままその位置 (1 秒のキーフレーム) に移る。
      expect(player.state).toBe("paused");
      expect(result.actual).toBeCloseTo(1, 1);
      expect(player.currentTime).toBe(result.actual);
    } finally {
      locate.mockRestore();
      await cleanup();
    }
  });

  test("ended → seek → play() during the lookup: playback starts from the seek position, not from 0", async () => {
    // Arrange: 3 秒の録画を最後まで再生して ended にし、key frame の検索を止められるようにする。
    const { player, cleanup } = await createRecordedPlayer({ seconds: 3 });
    const original = PlaybackEngine.prototype.locate;
    const locate = vi.spyOn(PlaybackEngine.prototype, "locate");
    const starts: number[] = [];
    try {
      await player.seek(player.duration - 0.2);
      await player.play();
      await waitUntil(() => player.state === "ended", 3_000);
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      locate.mockImplementationOnce(async function (
        this: PlaybackEngine,
        position: number,
      ) {
        await released;
        return original.call(this, position);
      });
      player.onStateChange.subscribe(() => starts.push(player.currentTime));

      // Act: ended のまま 1.5 秒へシークし、検索中に play() する。
      const seeked = player.seek(1.5);
      await player.play();
      const startedAt = player.currentTime;
      release();
      const result = await seeked;

      // Assert: play() は 0 からではなく、シーク位置 (1.5 以前のキーフレーム = 1 秒) から始まる。
      expect(starts[0]).toBeCloseTo(1.5, 2);
      expect(startedAt).toBeGreaterThanOrEqual(0.9);
      expect(result.actual).toBeCloseTo(1, 1);
      expect(player.state).toBe("playing");
    } finally {
      locate.mockRestore();
      await cleanup();
    }
  });

  test("seek while playing that reaches the end during the lookup keeps playing from the seek position", async () => {
    // Arrange: 3 秒の録画を終端の直前から再生し、key frame の検索を止められるようにする。
    const { player, cleanup } = await createRecordedPlayer({ seconds: 3 });
    const original = PlaybackEngine.prototype.locate;
    const locate = vi.spyOn(PlaybackEngine.prototype, "locate");
    try {
      await player.seek(player.duration - 0.3);
      await player.play();
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      locate.mockImplementationOnce(async function (
        this: PlaybackEngine,
        position: number,
      ) {
        await released;
        return original.call(this, position);
      });

      // Act: 再生中に 1 秒へシークし、検索中に終端へ達してから検索を終える。
      const seeked = player.seek(1.0);
      await waitUntil(() => player.state === "ended", 3_000);
      release();
      const result = await seeked;

      // Assert: 再生中に始めたシークなので、終端の ended ではなくシーク位置から再生を続ける。
      expect(result.actual).toBeCloseTo(1, 1);
      expect(player.state).toBe("playing");
      expect(player.currentTime).toBeGreaterThanOrEqual(0.9);
      expect(player.currentTime).toBeLessThan(1.5);
    } finally {
      locate.mockRestore();
      await cleanup();
    }
  });

  test("pause() before playback starts rejects play() with AbortError and leaves the player paused", async () => {
    // Arrange: 1 秒の録画を開く。
    const { player, cleanup } = await createRecordedPlayer({ seconds: 1 });
    try {
      // Act: play() の開始を待たずに pause() する。
      const played = player.play().catch((error) => error);
      player.pause();

      // Assert: play() は AbortError で reject し、player は paused。
      expect((await played).name).toBe("AbortError");
      expect(player.state).toBe("paused");
    } finally {
      await cleanup();
    }
  });

  test("stop() before playback starts rejects play() with InvalidStateError", async () => {
    // Arrange: 1 秒の録画を開く。
    const { player, cleanup } = await createRecordedPlayer({ seconds: 1 });
    try {
      // Act: play() の開始を待たずに stop() する。
      const played = player.play().catch((error) => error);
      player.stop();

      // Assert: play() は InvalidStateError で reject する。
      expect((await played).name).toBe("InvalidStateError");
      expect(player.state).toBe("stopped");
    } finally {
      await cleanup();
    }
  });

  test("a negotiated codec that cannot carry the file: play() resolves, then onError reports it and the player goes back to paused", async () => {
    // Arrange: VP8 の録画を開き、映像トラックの codec をファイルと違う H264 にする (相手がその codec で answer した状態)。
    const { player, cleanup } = await createRecordedPlayer({ seconds: 1 });
    const errors: Error[] = [];
    player.onError.subscribe((error) => errors.push(error));
    try {
      player.video!.codec = useH264();

      // Act: 再生する。
      await player.play();
      await waitUntil(() => errors.length > 0);

      // Assert: play() は resolve 済みで、codec の不一致は onError で届き、paused に戻る。
      expect(errors[0].message).toMatch(/does not match negotiated codec/);
      expect(player.state).toBe("paused");
    } finally {
      await cleanup();
    }
  });

  test("createRemoteMediaPlayer rejects input that is not MP4 / WebM", async () => {
    // Act / Assert: MP4 でも WebM でもないバッファは開けない。
    await expect(
      createRemoteMediaPlayer({
        buffer: Buffer.from("not an mp4 / webm file"),
      }),
    ).rejects.toThrow();
  });

  test("loop: true keeps playing across the end and restarts the position from 0", async () => {
    // Arrange: 1 秒の録画を loop で開く。
    const { player, cleanup } = await createRecordedPlayer(
      { seconds: 1, keyframeIntervalFrames: 10 },
      { loop: true },
    );
    try {
      const video = captureTrackRtp(player.video!);
      let ended = 0;
      player.onEnded.subscribe(() => ended++);

      // Act: 終端の手前へシークして再生し、終端をまたぐ。
      await player.seek(player.duration);
      await player.play();
      await waitUntil(() => video.sourceChanges.length >= 1, 3_000);
      await waitUntil(() => splitFrames(video.sinceChange(1)).length >= 1);

      // Assert: ended にならず、先頭のキーフレームから再生を続ける。
      expect(player.state).toBe("playing");
      expect(ended).toBe(0);
      expect(player.currentTime).toBeLessThan(0.5);
      const [first] = splitFrames(video.sinceChange(1));
      expect(vp8FrameInfo(first)).toMatchObject({ key: true, index: 0 });
      video.dispose();
    } finally {
      await cleanup();
    }
  });

  test("overlapping seeks: the last one wins and earlier ones reject with AbortError", async () => {
    // Arrange: 4 秒の録画を開いて再生する。
    const { player, cleanup } = await createRecordedPlayer();
    try {
      await player.play();
      const seekedEvents: number[] = [];
      player.onSeeked.subscribe(({ actual }) => seekedEvents.push(actual));

      // Act: 3 回続けてシークする。
      const results = await Promise.allSettled([
        player.seek(1.2),
        player.seek(2.2),
        player.seek(3.2),
      ]);

      // Assert: 最後の要求だけが解決し、前の要求は AbortError。onSeeked も最後の 1 回だけ。
      expect(results[0]).toMatchObject({
        status: "rejected",
        reason: { name: "AbortError" },
      });
      expect(results[1]).toMatchObject({
        status: "rejected",
        reason: { name: "AbortError" },
      });
      expect(results[2]).toMatchObject({
        status: "fulfilled",
        value: { requested: 3.2, actual: 3 },
      });
      expect(seekedEvents).toEqual([3]);
      expect(player.state).toBe("playing");
      expect(player.currentTime).toBeGreaterThanOrEqual(3);
    } finally {
      await cleanup();
    }
  });

  test("play() followed at once by seek() resolves and keeps playing from the seek position", async () => {
    // Arrange: 4 秒の録画を開く。
    const { player, cleanup } = await createRecordedPlayer();
    try {
      // Act: play の完了を待たずにシークする。
      const playing = player.play();
      const seeked = await player.seek(2.5);

      // Assert: play は reject されず、シーク位置から再生が続く。
      await expect(playing).resolves.toBeUndefined();
      expect(seeked.actual).toBe(2);
      expect(player.state).toBe("playing");
      expect(player.currentTime).toBeGreaterThanOrEqual(2);
    } finally {
      await cleanup();
    }
  });

  test("rejects non-finite positions and clamps negative / too large ones", async () => {
    // Arrange: 4 秒の録画を開く。
    const { player, cleanup } = await createRecordedPlayer();
    try {
      // Act / Assert: NaN / Infinity は TypeError で、状態も位置も変えない。
      for (const position of [Number.NaN, Infinity, -Infinity]) {
        await expect(player.seek(position)).rejects.toBeInstanceOf(TypeError);
      }
      await expect(
        player.seek("1" as unknown as number),
      ).rejects.toBeInstanceOf(TypeError);
      expect(player.state).toBe("idle");
      expect(player.currentTime).toBe(0);

      // Act / Assert: 負数は 0 に、duration を超える値は duration に丸める。
      expect(await player.seek(-3)).toEqual({ requested: 0, actual: 0 });
      const end = await player.seek(1_000);
      expect(end.requested).toBe(player.duration);
      expect(end.actual).toBe(3);
    } finally {
      await cleanup();
    }
  });

  test("audio-only file: mediaStream contains one audio track and seeks to the covering packet", async () => {
    // Arrange: 音声だけの WebM を開く。
    const recorded = await recordWeriftWebm({ video: false, seconds: 2 });
    const player = await createRemoteMediaPlayer({ path: recorded.path });
    try {
      // Act: 0.51 秒へシークする。
      const result = await player.seek(0.51);

      // Assert: トラックは音声 1 本だけで、着地点は 0.51 秒を含む 20 ms パケットの先頭。
      expect(player.video).toBeUndefined();
      expect(player.mediaStream.getTracks()).toEqual([player.audio]);
      expect(player.mediaStream.getVideoTracks()).toEqual([]);
      expect(result.actual).toBeCloseTo(0.5, 6);
    } finally {
      player.stop();
      await recorded.cleanup();
    }
  });

  test.each([
    ["while playing", true],
    ["from paused", false],
  ] as const)(
    "audio shorter than video: a seek past the audio end %s restarts the video at once and resends no stale audio",
    async (_, playing) => {
      // Arrange: 映像 6 秒 / 音声 1 秒の録画を開き、音声が終わった後まで再生する。
      const { player, cleanup } = await createRecordedPlayer({
        seconds: 6,
        audioSeconds: 1,
      });
      try {
        await player.play();
        await sleep(1_200);
        if (!playing) {
          player.pause();
        }
        const audio = captureTrackRtp(player.audio!);
        const video = captureTrackRtp(player.video!);

        // Act: 音声の終端より後のキーフレームへシークし、一時停止中なら再生を再開する。
        const result = await player.seek(4.5);
        const seekedAt = performance.now();
        if (!playing) {
          await player.play();
        }
        await waitUntil(() => splitFrames(video.sinceChange(1)).length >= 3);
        const firstVideoAt = video.packets.find(
          ({ at }) => at >= video.sourceChanges[0].at,
        )!.at;
        await sleep(200);

        // Assert: 着地点は 4.5 秒以前のキーフレーム (4 秒) で、映像はすぐ (300 ms 以内) にそこから再開する。
        expect(result.actual).toBeCloseTo(4, 6);
        expect(firstVideoAt - seekedAt).toBeLessThan(300);
        const [first] = splitFrames(video.sinceChange(1)).map(vp8FrameInfo);
        expect(first.key).toBe(true);
        expect(first.index).toBe(120);
        // Assert: 終わった音声の最後のパケットを送り直さない。
        expect(audio.packets).toEqual([]);
        audio.dispose();
        video.dispose();
      } finally {
        await cleanup();
      }
    },
  );

  test("video shorter than audio: a seek past the video end starts from the audio at the requested position and sends no stale video", async () => {
    // Arrange: 映像 1 秒 / 音声 6 秒の録画を開き、映像が終わった後まで再生する。
    const { player, cleanup } = await createRecordedPlayer({
      seconds: 6,
      videoSeconds: 1,
    });
    try {
      await player.play();
      await sleep(1_200);
      const audio = captureTrackRtp(player.audio!);
      const video = captureTrackRtp(player.video!);

      // Act: 映像の終端より後の 4.01 秒へシークする。
      const result = await player.seek(4.01);
      const seekedAt = performance.now();
      await waitUntil(() => audio.sinceChange(1).length >= 3);
      const firstAudioAt = audio.packets.find(
        ({ at }) => at >= audio.sourceChanges[0].at,
      )!.at;
      await sleep(200);

      // Assert: 最後のキーフレーム (0 秒) へ戻らず、4.01 秒を含む音声パケット (4.0 秒) から音声がすぐ再開する。
      expect(result.actual).toBeCloseTo(4, 6);
      expect(firstAudioAt - seekedAt).toBeLessThan(300);
      expect(player.currentTime).toBeGreaterThanOrEqual(result.actual);
      // Assert: 終わった映像の古いフレームは送らない。
      expect(video.packets).toEqual([]);
      audio.dispose();
      video.dispose();
    } finally {
      await cleanup();
    }
  });

  test("loop: true with audio shorter than video: every lap restarts the audio, its RTP never overlaps, and A/V stay on real time across laps", async () => {
    // Arrange: 映像 2 秒 / 音声 1 秒の録画を loop で開き、werift の受信側につなぐ。
    const { player, cleanup } = await createRecordedPlayer(
      { seconds: 2, audioSeconds: 1 },
      { loop: true },
    );
    const peers = await connectPlayer(player);
    try {
      await waitUntil(() => !!peers.remote.audio && !!peers.remote.video);
      const audio = captureTrackRtp(peers.remote.audio!);
      const video = captureTrackRtp(peers.remote.video!);
      const offset = (
        entries: typeof audio.packets,
        clockRate: number,
        from: number,
        to: number,
      ) => {
        const values = entries
          .filter(({ at }) => at >= from && at < to)
          .map(
            ({ at, packet }) =>
              at - (packet.header.timestamp / clockRate) * 1_000,
          )
          .sort((a, b) => a - b);
        return values[Math.floor(values.length / 2)];
      };

      // Act: 3 周目に入るまで再生する (1 周 = duration)。
      const lapMs = player.duration * 1_000;
      await player.play();
      const playedAt = performance.now();
      await sleep(lapMs * 2 + 600);

      // Assert: 各周の音声区間 (先頭 1 秒) に音声が届く (2 周目以降も先頭から再開する)。
      const lap = (index: number, from: number, to: number) =>
        audio.packets.filter(
          ({ at }) =>
            at >= playedAt + index * lapMs + from &&
            at < playedAt + index * lapMs + to,
        ).length;
      expect(lap(0, 100, 800)).toBeGreaterThan(25);
      expect(lap(1, 100, 800)).toBeGreaterThan(25);
      expect(lap(2, 100, 400)).toBeGreaterThan(8);
      // Assert: 音声の無い区間 (各周の 1 秒以降) には音声を送らない。
      expect(lap(0, 1_100, lapMs - 100)).toBe(0);
      expect(lap(1, 1_100, lapMs - 100)).toBe(0);
      // Assert: 受信した音声の連続するパケットは周をまたいでも 1 パケット (960 tick) 以上離れる。
      const timestamps = audio.packets.map(
        ({ packet }) => packet.header.timestamp,
      );
      for (let i = 1; i < timestamps.length; i++) {
        expect((timestamps[i] - timestamps[i - 1]) >>> 0 >= 960).toBe(true);
      }
      // Assert: 「到着時刻 - RTP 時刻」は音声・映像とも周をまたいで 40 ms 以上動かず、A/V の差も保たれる。
      const window = (index: number) =>
        [
          playedAt + index * lapMs + 100,
          playedAt + index * lapMs + 800,
        ] as const;
      const audio0 = offset(audio.packets, 48_000, ...window(0));
      const audio1 = offset(audio.packets, 48_000, ...window(1));
      const video0 = offset(video.packets, 90_000, ...window(0));
      const video1 = offset(video.packets, 90_000, ...window(1));
      expect(Math.abs(audio1 - audio0)).toBeLessThan(40);
      expect(Math.abs(video1 - video0)).toBeLessThan(40);
      expect(Math.abs(video1 - audio1 - (video0 - audio0))).toBeLessThan(40);
      audio.dispose();
      video.dispose();
    } finally {
      await peers.close();
      await cleanup();
    }
  });

  test.each([
    ["audio ended (audio shorter)", { seconds: 3, audioSeconds: 1 }],
    ["video ended (video shorter)", { seconds: 3, videoSeconds: 1 }],
  ] as const)(
    "paused → seek where the %s → play(): reaches the end like an aligned recording (onEnded once, currentTime === duration)",
    async (_, recording) => {
      // Arrange: 片方のトラックが 1 秒で終わる 3 秒の録画を開き、状態変化と終端を記録する。
      const { player, cleanup } = await createRecordedPlayer(recording);
      const states: RemoteMediaPlayerState[] = [];
      player.onStateChange.subscribe((state) => states.push(state));
      let ended = 0;
      player.onEnded.subscribe(() => ended++);
      try {
        await player.play();
        await sleep(100);
        player.pause();

        // Act: 片方のトラックが終わった後の 2 秒へシークし、最後まで再生する。
        const result = await player.seek(2.0);
        await player.play();
        await waitUntil(() => player.state === "ended", 3_000);
        await sleep(200);

        // Assert: 2 秒から再生して終端で ended になり、onEnded は 1 回、位置は duration。
        expect(result.actual).toBeCloseTo(2, 6);
        expect(ended).toBe(1);
        expect(player.currentTime).toBe(player.duration);
        expect(states).toEqual(["playing", "paused", "playing", "ended"]);
      } finally {
        await cleanup();
      }
    },
  );

  test("audio starting after the video: a seek to the first key frame starts the video at once and the audio from its first packet, without delaying the video", async () => {
    // Arrange: 音声が 0.5 秒から始まる 3 秒の録画を開き、再生中にする。
    const { player, cleanup } = await createRecordedPlayer({
      seconds: 3,
      audioStartSeconds: 0.5,
    });
    try {
      await player.play();
      await sleep(1_200);
      const audio = captureTrackRtp(player.audio!);
      const video = captureTrackRtp(player.video!);

      // Act: 先頭のキーフレーム (0 秒) へ戻るシークをする。
      const result = await player.seek(0.2);
      const seekedAt = performance.now();
      await waitUntil(() => audio.sinceChange(1).length >= 3, 2_000);
      const firstVideoAt = video.packets.find(
        ({ at }) => at >= video.sourceChanges[0].at,
      )!.at;
      const firstAudioAt = audio.packets.find(
        ({ at }) => at >= audio.sourceChanges[0].at,
      )!.at;

      // Assert: 着地点は 0 秒。映像はすぐ (300 ms 以内) 先頭のキーフレームから再開する。
      expect(result.actual).toBe(0);
      expect(firstVideoAt - seekedAt).toBeLessThan(300);
      const [first] = splitFrames(video.sinceChange(1)).map(vp8FrameInfo);
      expect(first).toMatchObject({ key: true, index: 0 });
      // Assert: 音声は origin より後の最初のパケット (0.5 秒) から、映像の約 0.5 秒後に始まる。
      expect(firstAudioAt - firstVideoAt).toBeGreaterThan(400);
      expect(firstAudioAt - firstVideoAt).toBeLessThan(700);
      expect(
        audio.sinceChange(1)[0].header.sequenceNumber,
      ).toBeGreaterThanOrEqual(0);
      audio.dispose();
      video.dispose();
    } finally {
      await cleanup();
    }
  });

  test("video shorter than audio (MP4, the last audio packet has a duration): a seek inside the last audio packet starts from it, and a seek to the very end follows the key frame rule", async () => {
    // Arrange: 映像 1 秒 / 音声 3 秒の H.264 + Opus の MP4 を開く (最後の音声パケットは 2.98 秒から 20 ms)。
    const player = await createRemoteMediaPlayer({
      buffer: await createH264Mp4({ seconds: 1, audioSeconds: 3 }),
    });
    try {
      const audio = captureTrackRtp(player.audio!);
      const video = captureTrackRtp(player.video!);

      // Act: 最後の音声パケットの途中 (2.99 秒) へシークして再生する。
      const inside = await player.seek(2.99);
      await player.play();
      await waitUntil(() => player.state === "ended", 2_000);

      // Assert: 古い映像キーフレーム (0 秒) へ戻らず、2.99 秒を含む最後の音声パケット (2.98 秒) から音声だけを送る。
      expect(player.duration).toBeCloseTo(3, 3);
      expect(inside.actual).toBeCloseTo(2.98, 6);
      expect(audio.packets.length).toBe(1);
      expect(video.packets).toEqual([]);

      // Act: ファイル終端ちょうど (duration) へシークして再生する。
      const atEnd = await player.seek(player.duration);
      await player.play();
      await waitUntil(() => player.state === "ended", 3_000);

      // Assert: 音声も続かない終端なので、従来どおり最後の映像キーフレーム (0 秒) から再生する。
      expect(atEnd.actual).toBe(0);
      const [first] = splitFrames(
        video.packets.map(({ packet }) => packet),
      ).map(h264FrameInfo);
      expect(first).toMatchObject({ key: true, index: 0 });
      audio.dispose();
      video.dispose();
    } finally {
      player.stop();
    }
  });

  test.each([["before the video starts", 1, 0.5, 30]] as const)(
    "a seek to a position with no video %s starts from the audio there, and the video joins at its next key frame",
    async (_, videoStartSeconds, position, joinFrame) => {
      // Arrange: 音声 3 秒、映像 1 秒目から 3 秒目までの H.264 + Opus の MP4 を開く。
      const player = await createRemoteMediaPlayer({
        buffer: await createH264Mp4({
          seconds: 3,
          audioSeconds: 3,
          videoStartSeconds,
        }),
      });
      try {
        const audio = captureTrackRtp(player.audio!);
        const video = captureTrackRtp(player.video!);

        // Act: 映像の無い位置へシークして再生する。
        const result = await player.seek(position);
        await player.play();
        const playedAt = performance.now();
        await waitUntil(() => video.packets.length > 0, 2_000);
        const firstVideoAt = video.packets[0].at;

        // Assert: 前のキーフレームへ戻らず (次のキーフレームへも進まず)、要求位置を含む音声パケットから始まる。
        expect(result.actual).toBeCloseTo(position, 6);
        expect(audio.packets[0].at - playedAt).toBeLessThan(200);
        // Assert: 映像は最初のキーフレームから、その時刻に合流する。
        const [first] = splitFrames(
          video.packets.map(({ packet }) => packet),
        ).map(h264FrameInfo);
        expect(first).toMatchObject({ key: true, index: joinFrame });
        const joinDelayMs = (joinFrame / 30 - position) * 1_000;
        expect(firstVideoAt - playedAt).toBeGreaterThan(joinDelayMs - 100);
        expect(firstVideoAt - playedAt).toBeLessThan(joinDelayMs + 200);
        audio.dispose();
        video.dispose();
      } finally {
        player.stop();
      }
    },
  );

  test.each([
    ["from paused", false],
    ["while playing", true],
  ] as const)(
    "an audio packet straddling the end of the video: a seek past the video end %s plays from the reported actual, not from a new lookup of it (no old key frame, no ended video)",
    async (_, playing) => {
      // Arrange: 映像 32 フレーム (1.0667 秒で終わり、キーフレームは 0 秒だけ) / 音声 3 秒の MP4 を開く。
      // 1.06 秒からの音声パケット (20 ms) が映像の終端をまたぐ。
      const player = await createRemoteMediaPlayer({
        buffer: await createH264Mp4({
          seconds: 1.06,
          keyframeIntervalFrames: 60,
          audioSeconds: 3,
        }),
      });
      try {
        if (playing) {
          await player.play();
          await sleep(200);
        }
        const video = captureTrackRtp(player.video!);
        const audio = captureTrackRtp(player.audio!);

        // Act: 映像の終端より後の 1.07 秒へシークし、一時停止中なら再生を始める。
        const result = await player.seek(1.07);
        if (!playing) {
          await player.play();
        }
        await sleep(200);

        // Assert: actual は映像の終端 (1.0667 秒) 以降に始まる最初の音声パケット (1.08 秒) で、
        // 再生はそこから続く (0 秒のキーフレームへ戻らない)。
        expect(result.actual).toBeCloseTo(1.08, 6);
        expect(player.currentTime).toBeGreaterThanOrEqual(1.08);
        expect(player.currentTime).toBeLessThan(1.5);
        // Assert: 終わった映像は送らず、音声は 1.08 秒から送る。
        expect(video.packets).toEqual([]);
        expect(audio.packets.length).toBeGreaterThan(3);
        audio.dispose();
        video.dispose();
      } finally {
        player.stop();
      }
    },
  );

  test.each([
    [
      "MP4 (the last frame has a duration)",
      async () =>
        createRemoteMediaPlayer({
          buffer: await createH264Mp4({ seconds: 1, audioSeconds: 3 }),
        }),
      0.97,
    ],
    [
      "WebM (the last frame has no duration)",
      async () => {
        const media = await recordWeriftWebm({ seconds: 3, videoSeconds: 1 });
        const player = await createRemoteMediaPlayer({ path: media.path });
        return Object.assign(player, { cleanupMedia: media.cleanup });
      },
      0.98,
    ],
  ] as const)(
    "video shorter than audio, %s: a seek inside the last video frame keeps the key frame rule and sends the video",
    async (_, open, position) => {
      // Arrange: 映像 1 秒 (キーフレームは 0 秒) / 音声 3 秒のファイルを開く。最後の映像フレームは約 0.9667 秒から表示される。
      const player = (await open()) as Awaited<
        ReturnType<typeof createRemoteMediaPlayer>
      > & { cleanupMedia?: () => Promise<void> };
      try {
        const video = captureTrackRtp(player.video!);

        // Act: 最後の映像フレームの表示中の位置へシークして再生する。
        const result = await player.seek(position);
        await player.play();
        await waitUntil(() => video.packets.length > 0, 1_000);

        // Assert: 映像はまだあるので、前のキーフレーム (0 秒) から映像を送る。
        expect(result.actual).toBe(0);
        const [first] = splitFrames(video.packets.map(({ packet }) => packet));
        expect(first.length).toBeGreaterThan(0);
        video.dispose();
      } finally {
        player.stop();
        await player.cleanupMedia?.();
      }
    },
  );

  test("the last audio packet straddles the end of the video: a seek inside it after the video end starts from that audio packet and sends no video", async () => {
    // Arrange: 映像 32 フレーム (1.0667 秒で終わる、キーフレームは 0 秒だけ) / 音声 1.08 秒の MP4 を開く。
    // 最後の音声パケット (1.06〜1.08 秒) が映像の終端をまたぐ。
    const player = await createRemoteMediaPlayer({
      buffer: await createH264Mp4({
        seconds: 1.06,
        keyframeIntervalFrames: 60,
        audioSeconds: 1.08,
      }),
    });
    try {
      const audio = captureTrackRtp(player.audio!);
      const video = captureTrackRtp(player.video!);

      // Act: 映像の終端より後 (1.07 秒) へシークして最後まで再生する。
      const result = await player.seek(1.07);
      await player.play();
      await waitUntil(() => player.state === "ended", 1_000);

      // Assert: 0 秒のキーフレームへ戻らず、最後の音声パケット (1.06 秒) だけを送り、終わった映像は送らない。
      expect(player.duration).toBeCloseTo(1.08, 6);
      expect(result.actual).toBeCloseTo(1.06, 6);
      expect(audio.packets.length).toBe(1);
      expect(video.packets).toEqual([]);
      audio.dispose();
      video.dispose();
    } finally {
      player.stop();
    }
  });

  test("seeking to a reported actual again reports the same actual (tracks of different lengths and starts)", async () => {
    // Arrange: 映像の終端を音声パケットがまたぐ MP4、映像が短い / 音声が短い / 音声が遅れて始まる WebM。
    const fixtures = [
      await createH264Mp4({
        seconds: 1.06,
        keyframeIntervalFrames: 60,
        audioSeconds: 3,
      }),
      await createH264Mp4({
        seconds: 3,
        audioSeconds: 3,
        videoStartSeconds: 1,
      }),
    ];
    const recordings = [
      await recordWeriftWebm({ seconds: 3, videoSeconds: 1 }),
      await recordWeriftWebm({ seconds: 3, audioSeconds: 1 }),
      await recordWeriftWebm({ seconds: 3, audioStartSeconds: 0.5 }),
    ];
    const players = [
      ...(await Promise.all(
        fixtures.map((buffer) => createRemoteMediaPlayer({ buffer })),
      )),
      ...(await Promise.all(
        recordings.map(({ path }) => createRemoteMediaPlayer({ path })),
      )),
    ];
    try {
      for (const player of players) {
        for (const position of [
          0.3, 0.5, 0.97, 0.99, 1.0, 1.04, 1.07, 1.5, 2.2,
        ]) {
          // Act: シークし、返った actual へもう一度シークする。
          const first = await player.seek(position);
          const again = await player.seek(first.actual);

          // Assert: 同じ開始点が返る (報告した位置を探し直しても別のキーフレームに戻らない)。
          expect(again.actual).toBe(first.actual);
        }
      }
    } finally {
      for (const player of players) {
        player.stop();
      }
      await Promise.all(recordings.map((media) => media.cleanup()));
    }
  });

  test("opens an audio-only file from a buffer whose audio is Opus", async () => {
    // Arrange: 既存の Opus WebM フィクスチャ。
    const player = await createRemoteMediaPlayer({
      buffer: await createOpusWebmBuffer(),
    });
    try {
      // Assert: 音声トラックの codec はファイルの Opus。
      expect(player.audio!.codec!.mimeType.toLowerCase()).toBe(
        useOPUS().mimeType.toLowerCase(),
      );
      expect(player.duration).toBeGreaterThan(0);
    } finally {
      player.stop();
    }
  });

  test("mediaStream: same instance, audio then video, id = streamId, a=msid and remote streams[0].id match, inactive after stop", async () => {
    // Arrange: 録画を開き、mediaStream と一緒に werift の PeerConnection で送る。
    const { player, cleanup } = await createRecordedPlayer();
    const stream = player.mediaStream;
    const peers = await connectPlayer(player);
    try {
      // Act: 相手側が両方の track イベントを受けるまで待つ。
      await waitUntil(() => peers.remoteStreamIds.length === 2);

      // Assert: 同じインスタンスで、audio → video の順、id はトラックの streamId。
      expect(player.mediaStream).toBe(stream);
      expect(stream.getTracks()).toEqual([player.audio, player.video]);
      expect(stream.id).toBe(player.audio!.streamId);
      expect(stream.id).toBe(player.video!.streamId);
      // Assert: offer の a=msid と相手の streams[0].id が mediaStream.id にそろう。
      const msidStreamIds = [
        ...peers.offerSdp.matchAll(/^a=msid:(\S+) /gm),
      ].map(([, id]) => id);
      expect(msidStreamIds).toEqual([stream.id, stream.id]);
      expect(peers.remoteStreamIds).toEqual([stream.id, stream.id]);

      // Act: stop する。
      player.stop();

      // Assert: トラックは残ったまま ended になり、active は false。
      expect(stream.getTracks()).toHaveLength(2);
      expect(player.audio!.readyState).toBe("ended");
      expect(stream.active).toBe(false);
    } finally {
      await peers.close();
      await cleanup();
    }
  });

  test("over a peer connection: seq stays continuous, the first frame after a seek is a key frame, and RTP time follows real time for audio and video across seek and pause", async () => {
    // Arrange: 録画を werift 同士の PeerConnection で送り、受信側で RTP と到着時刻を記録する。
    const { player, cleanup } = await createRecordedPlayer();
    const peers = await connectPlayer(player);
    try {
      await waitUntil(() => !!peers.remote.audio && !!peers.remote.video);
      const audio = captureTrackRtp(peers.remote.audio!);
      const video = captureTrackRtp(peers.remote.video!);

      // Act: 0.6 秒再生 → 2.4 秒へシークして 0.4 秒 → 0.3 秒一時停止 → 再開して 0.4 秒受信する。
      await player.play();
      await sleep(600);
      const seekAt = performance.now();
      const { actual } = await player.seek(2.4);
      await sleep(400);
      player.pause();
      await sleep(300);
      const resumeAt = performance.now();
      await player.play();
      await sleep(400);

      // Assert: 受信した seq は映像・音声とも欠番なく連続する。
      for (const { packets } of [audio, video]) {
        expect(packets.length).toBeGreaterThan(20);
        for (let i = 1; i < packets.length; i++) {
          expect(packets[i].packet.header.sequenceNumber).toBe(
            (packets[i - 1].packet.header.sequenceNumber + 1) & 0xffff,
          );
        }
      }
      // Assert: シーク後に最初に届いた映像フレームはキーフレームで、古い区間のフレームは混ざらない。
      const afterSeek = splitFrames(
        video.packets
          .filter(({ at }) => at > seekAt && at < resumeAt)
          .map(({ packet }) => packet),
      ).map(vp8FrameInfo);
      const firstNew = afterSeek.findIndex(({ index }) => index >= 60);
      expect(afterSeek[firstNew]).toMatchObject({
        key: true,
        index: actual * 30,
      });
      expect(afterSeek.slice(firstNew).every(({ index }) => index >= 60)).toBe(
        true,
      );
      // Assert: 「到着時刻 - RTP 時刻」は区間 (シーク前 / シーク後 / 再開後) をまたいでも
      // 映像・音声それぞれ 40 ms 以上ずれず、A/V の差も保たれる。
      const offset = (
        entries: typeof audio.packets,
        clockRate: number,
        from: number,
        to: number,
      ) => {
        const values = entries
          .filter(({ at }) => at >= from && at < to)
          .map(
            ({ at, packet }) =>
              at - (packet.header.timestamp / clockRate) * 1_000,
          )
          .sort((a, b) => a - b);
        return values[Math.floor(values.length / 2)];
      };
      const windows = [
        [seekAt - 400, seekAt],
        [seekAt + 100, seekAt + 400],
        [resumeAt + 100, resumeAt + 400],
      ];
      const videoOffsets = windows.map(([from, to]) =>
        offset(video.packets, 90_000, from, to),
      );
      const audioOffsets = windows.map(([from, to]) =>
        offset(audio.packets, 48_000, from, to),
      );
      for (const offsets of [videoOffsets, audioOffsets]) {
        for (const value of offsets.slice(1)) {
          expect(Math.abs(value - offsets[0])).toBeLessThan(40);
        }
      }
      const skews = windows.map((_, i) => videoOffsets[i] - audioOffsets[i]);
      for (const skew of skews.slice(1)) {
        expect(Math.abs(skew - skews[0])).toBeLessThan(40);
      }
      audio.dispose();
      video.dispose();
    } finally {
      await peers.close();
      await cleanup();
    }
  });
  test("repeated seeks while playing do not accumulate A/V RTP drift (key frames off the audio packet grid)", async () => {
    // Arrange: キーフレームが 25 フレームごと (音声 20 ms の境界に乗らない) の録画を送る。
    const { player, cleanup } = await createRecordedPlayer({
      seconds: 6,
      keyframeIntervalFrames: 25,
    });
    const peers = await connectPlayer(player);
    try {
      await waitUntil(() => !!peers.remote.audio && !!peers.remote.video);
      const audio = captureTrackRtp(peers.remote.audio!);
      const video = captureTrackRtp(peers.remote.video!);
      const offset = (
        entries: typeof audio.packets,
        clockRate: number,
        from: number,
      ) => {
        const values = entries
          .filter(({ at }) => at >= from)
          .map(
            ({ at, packet }) =>
              at - (packet.header.timestamp / clockRate) * 1_000,
          )
          .sort((a, b) => a - b);
        return values[Math.floor(values.length / 2)];
      };

      // Act: 再生しながら基準を測り、シークを 40 回繰り返してもう一度測る。
      await player.play();
      await sleep(500);
      const baseAudio = offset(audio.packets, 48_000, performance.now() - 400);
      const baseVideo = offset(video.packets, 90_000, performance.now() - 400);
      for (let i = 0; i < 40; i++) {
        await player.seek(0.3 + ((i * 0.37) % 4.5));
        await sleep(60);
      }
      await sleep(300);
      const from = performance.now() - 250;
      const lastAudio = offset(audio.packets, 48_000, from);
      const lastVideo = offset(video.packets, 90_000, from);

      // Assert: 「到着時刻 - RTP 時刻」が 40 回のシークの後も 20 ms 以上動かず、A/V の差も保たれる。
      expect(Math.abs(lastAudio - baseAudio)).toBeLessThan(20);
      expect(Math.abs(lastVideo - baseVideo)).toBeLessThan(20);
      expect(
        Math.abs(lastVideo - lastAudio - (baseVideo - baseAudio)),
      ).toBeLessThan(20);
      audio.dispose();
      video.dispose();
    } finally {
      await peers.close();
      await cleanup();
    }
  });

  test("seek and loop boundaries never overlap the previous audio packet on the receiver's timeline", async () => {
    // Arrange: キーフレームが音声の境界に乗らない 2 秒の録画を loop で開き、werift の受信側につなぐ。
    const { player, cleanup } = await createRecordedPlayer(
      { seconds: 2, keyframeIntervalFrames: 25 },
      { loop: true },
    );
    const peers = await connectPlayer(player);
    try {
      await waitUntil(() => !!peers.remote.audio);
      const audio = captureTrackRtp(peers.remote.audio!);

      // Act: 再生しながらシークを 15 回繰り返し、ループの境界もまたぐ。
      await player.play();
      await sleep(300);
      for (let i = 0; i < 15; i++) {
        await player.seek(0.2 + ((i * 0.37) % 1.6));
        await sleep(45);
      }
      await sleep(2_200);

      // Assert: 受信した音声の連続するパケットは、必ず 1 パケット (20 ms = 960 tick) 以上離れる (重ならない)。
      const timestamps = audio.packets.map(
        ({ packet }) => packet.header.timestamp,
      );
      expect(timestamps.length).toBeGreaterThan(50);
      for (let i = 1; i < timestamps.length; i++) {
        expect((timestamps[i] - timestamps[i - 1]) >>> 0 >= 960).toBe(true);
      }
      audio.dispose();
    } finally {
      await peers.close();
      await cleanup();
    }
  });

  test("a failing runner stops the other tracks too: nothing is sent while paused, and play() after the error keeps one sender per track", async () => {
    // Arrange: 音声+映像を送る player と、映像の送信だけを失敗させるスパイ。
    const { player, cleanup } = await createRecordedPlayer({ seconds: 6 });
    const peers = await connectPlayer(player);
    try {
      await waitUntil(() => !!peers.remote.audio && !!peers.remote.video);
      const audio = captureTrackRtp(peers.remote.audio!);
      const errors: Error[] = [];
      player.onError.subscribe((error) => errors.push(error));
      await player.play();
      await sleep(300);

      // Act: 再生中に映像 runner を失敗させる。
      const spy = vi.spyOn(player.video!, "writeRtp").mockImplementation(() => {
        throw new Error("video runner failure");
      });
      await waitUntil(() => errors.length > 0);
      await sleep(100);
      const countAfterError = audio.packets.length;
      await sleep(400);

      // Assert: エラーは通知され paused になり、音声の runner も止まって RTP は増えない。
      expect(errors[0].message).toBe("video runner failure");
      expect(player.state).toBe("paused");
      expect(audio.packets.length).toBe(countAfterError);

      // Act: 失敗を直して再開する。
      spy.mockRestore();
      await player.play();
      await sleep(400);

      // Assert: 音声の seq は欠番も重複もなく連続する (送り手は 1 つ)。
      expect(audio.packets.length).toBeGreaterThan(countAfterError + 10);
      for (let i = 1; i < audio.packets.length; i++) {
        expect(audio.packets[i].packet.header.sequenceNumber).toBe(
          (audio.packets[i - 1].packet.header.sequenceNumber + 1) & 0xffff,
        );
      }
      audio.dispose();
    } finally {
      await peers.close();
      await cleanup();
    }
  });
});
