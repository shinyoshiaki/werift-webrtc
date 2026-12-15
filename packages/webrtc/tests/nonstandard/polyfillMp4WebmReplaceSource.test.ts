import { readFile } from "fs/promises";
import { Input } from "mediabunny";
import { Readable } from "stream";
import { useOPUS, useVP8, Vp8RtpPayload } from "../../src";
import { createFileMediaPlayer } from "../../src/nonstandard/userMedia";
import {
  openPlaybackSession,
  PlaybackEngine,
  PlaybackTimeline,
} from "../../src/nonstandard/userMedia/playbackEngine";
import { createMp4WebmRegister, installPolyfill } from "../../src/polyfill";
import {
  createHangingNodeStream,
  expectDomException,
  expectOverconstrainedError,
} from "./polyfillTestUtils";
import {
  captureTrackRtp,
  connectTracks,
  createH264Mp4,
  h264FrameInfo,
  type RecordedMedia,
  recordWeriftWebm,
  sleep,
  splitFrames,
  vp8FrameInfo,
} from "./remoteMediaPlayerTestUtils";
import {
  arrangeMp4WebmRegister,
  createAvMp4Buffer,
  createAvWebmBuffer,
  createOpusWebmBuffer,
  holdNextInputOpen,
  waitUntil,
} from "./userMediaTestUtils";

describe("werift/polyfill createMp4WebmRegister().replaceSource", () => {
  const recordings: RecordedMedia[] = [];
  const record = async (options: Parameters<typeof recordWeriftWebm>[0]) => {
    const media = await recordWeriftWebm(options);
    recordings.push(media);
    return media;
  };
  afterAll(async () => {
    await Promise.all(recordings.map((media) => media.cleanup()));
  });

  test("before any track: switches lazily without opening the source, and kinds / mimeType follow the new source", async () => {
    // Arrange: 映像付き WebM の register を install する。
    const a = await record({ tag: 1, seconds: 1 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
    });
    try {
      // Act: 存在しない path へ差し替える (開かないので成功する)。
      await register.replaceSource({ path: "/definitely/missing/clip.mp4" });
      const mimeTypeAfterPath = register.mimeType;
      // Act: 音声だけの binary へ差し替え、音声を取得する。
      await register.replaceSource({ binary: await createOpusWebmBuffer() });
      const kindsAfterBinary = [...register.kinds];
      const { audio } = await acquire({ audio: true });

      // Assert: ファイルを開かずに差し替わり、mimeType / kinds は新しいソースのもの。
      expect(mimeTypeAfterPath).toBe("video/mp4");
      expect(kindsAfterBinary).toEqual(["audio"]);
      expect(register.mimeType).toBe("audio/webm");
      expect(audio).toBeDefined();
      await expect(
        navigator.mediaDevices.getUserMedia({ video: true }),
      ).rejects.toMatchObject({ name: "NotFoundError" });
    } finally {
      cleanup();
    }
  });

  test("uninstall then install again: the same register serves getUserMedia again (stop is not terminal)", async () => {
    // Arrange: 録画 A の register を install して映像を取得する。
    const a = await record({ tag: 1, seconds: 1 });
    const register = createMp4WebmRegister({ path: a.path, loop: true });
    const first = installPolyfill({ mediaRegister: [register] });
    const tracks: MediaStreamTrack[] = [];
    try {
      const before = await navigator.mediaDevices.getUserMedia({ video: true });
      tracks.push(...(before.getTracks() as MediaStreamTrack[]));

      // Act: uninstall (register.stop()) してから同じ register をもう一度 install し、映像を取得する。
      first();
      const second = installPolyfill({ mediaRegister: [register] });
      try {
        const after = await navigator.mediaDevices.getUserMedia({
          video: true,
        });
        const [video] = after.getTracks() as MediaStreamTrack[];
        tracks.push(video);
        const local = captureTrackRtp(video);
        await waitUntil(() => local.packets.length > 0);
        local.dispose();

        // Assert: 1 回目のトラックは uninstall で終わり、2 回目の取得は live で RTP が流れる。
        expect(tracks[0].readyState).toBe("ended");
        expect(video.readyState).toBe("live");
      } finally {
        second();
      }
    } finally {
      for (const track of tracks) {
        track.stop();
      }
    }
  });

  test("stop() while a request waits for the player: the request rejects with AbortError and no player is started after the stop", async () => {
    // Arrange: 終わらない stream の register。
    const stream = createHangingNodeStream();
    const { register, cleanup } = arrangeMp4WebmRegister({ stream });
    try {
      // Act: 読み込み中の要求を出してから stop する。
      const pending = register
        .createTracks({ kind: "video", deviceId: "", constraints: {} })
        .catch((error) => error);
      await sleep(30);
      register.stop();
      const outcome = await pending;

      // Assert: 待っていた要求は AbortError で終わる。
      expectDomException(outcome, "AbortError");
    } finally {
      register.stop();
      cleanup();
    }
  });

  test("a player setup started before stop() that fails after it does not forget the setup a later request started", async () => {
    // Arrange: 録画 A の register。最初の open (要求 A の player) を止めておき、解放したら失敗させる。
    const a = await record({ tag: 1, seconds: 1 });
    const { register, cleanup } = arrangeMp4WebmRegister({ path: a.path });
    const request = { kind: "video" as const, deviceId: "", constraints: {} };
    let opens = 0;
    let fail!: () => void;
    const failed = new Promise<void>((resolve) => {
      fail = resolve;
    });
    const original = Input.prototype.canRead;
    const canRead = vi
      .spyOn(Input.prototype, "canRead")
      .mockImplementation(async function (this: Input) {
        opens += 1;
        if (opens === 1) {
          await failed;
          throw new Error("setup failed after stop");
        }
        return original.call(this);
      });
    const tracks: MediaStreamTrack[] = [];
    try {
      // Act: 要求 A の準備中に stop し、要求 B を出してから A の準備を失敗させ、その後に要求 C を出す。
      const first = register.createTracks(request).catch((error) => error);
      await waitUntil(() => opens === 1);
      register.stop();
      const second = register.createTracks(request);
      await waitUntil(() => opens === 2);
      fail();
      expectDomException(await first, "AbortError");
      const third = register.createTracks(request);
      tracks.push(...(await second), ...(await third));

      // Assert: A の失敗は B の準備を消さず、C は B の player を共有する (open は A と B の 2 回だけ)。
      expect(opens).toBe(2);
      expect(tracks.map(({ readyState }) => readyState)).toEqual([
        "live",
        "live",
      ]);
    } finally {
      canRead.mockRestore();
      for (const track of tracks) {
        track.stop();
      }
      register.stop();
      cleanup();
    }
  });

  test("a register whose prepare failed is selectable again after replaceSource fixes it", async () => {
    // Arrange: 存在しない path の register。
    const a = await record({ tag: 1, seconds: 1 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: "/definitely/missing/clip.webm",
    });
    try {
      // Act: 一度 getUserMedia に失敗してから、正しいソースへ差し替えて取り直す。
      const failure = await acquire({ video: true }).catch((error) => error);
      await register.replaceSource({ path: a.path });
      const { video } = await acquire({ video: true });

      // Assert: 1 回目は NotReadableError、差し替え後は選ばれてトラックが取れる。
      expectDomException(failure, "NotReadableError");
      expect(video?.readyState).toBe("live");
    } finally {
      cleanup();
    }
  });

  test("live VP8 → VP8: the track keeps running, output seq / timestamp / PictureID continue and the first new frame is a key frame", async () => {
    // Arrange: 録画 A を取得したトラックで werift の PeerConnection に送る。
    const a = await record({ tag: 1 });
    const b = await record({ tag: 2 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
    });
    const { video } = await acquire({ video: true });
    const peers = await connectTracks([video!]);
    const local = captureTrackRtp(video!);
    try {
      await waitUntil(() => !!peers.remote.video);
      const received = captureTrackRtp(peers.remote.video!);
      await sleep(300);

      // Act: 再生中に録画 B へ差し替えて、さらに受信する。
      const replacedAt = performance.now();
      await register.replaceSource({ path: b.path });
      await sleep(300);

      // Assert: トラックは止まらず、送出 seq は連続し、timestamp は戻らない。
      expect(video!.readyState).toBe("live");
      const packets = received.packets.map(({ packet }) => packet);
      for (let i = 1; i < packets.length; i++) {
        expect(packets[i].header.sequenceNumber).toBe(
          (packets[i - 1].header.sequenceNumber + 1) & 0xffff,
        );
        expect(
          (packets[i].header.timestamp - packets[i - 1].header.timestamp) | 0,
        ).toBeGreaterThanOrEqual(0);
      }
      // Assert: B の最初のフレームはキーフレーム (B の先頭)、以降は B だけ。
      const frames = splitFrames(packets);
      const infos = frames.map(vp8FrameInfo);
      const firstB = infos.findIndex(({ tag }) => tag === 2);
      expect(firstB).toBeGreaterThan(0);
      expect(infos[firstB]).toEqual({ key: true, tag: 2, index: 0 });
      expect(infos.slice(firstB).every(({ tag }) => tag === 2)).toBe(true);
      expect(
        received.packets.find(({ packet }) => packet === frames[firstB][0])!.at,
      ).toBeGreaterThan(replacedAt);
      // Assert: VP8 PictureID は差し替えをまたいで +1 ずつ続く。
      const pictureIds = frames.map(
        ([first]) => Vp8RtpPayload.deSerialize(first.payload).pictureId!,
      );
      for (let i = 1; i < pictureIds.length; i++) {
        expect(pictureIds[i]).toBe((pictureIds[i - 1] + 1) & 0x7fff);
      }
      // Assert: restart タイムラインは options なしで通知する (最後に送ったパケット + 1 の従来の経路)。
      expect(local.sourceChanges).toHaveLength(1);
      expect(local.sourceChanges[0].timestampStep).toBeUndefined();
      received.dispose();
    } finally {
      local.dispose();
      await peers.close();
      cleanup();
    }
  });

  test("live H264 → H264 (MP4): the first new frame is an IDR preceded by SPS / PPS", async () => {
    // Arrange: H264 MP4 A のトラックを取得して再生する。
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      binary: await createH264Mp4({ tag: 1 }),
    });
    const { video } = await acquire({ video: true });
    const local = captureTrackRtp(video!);
    try {
      await waitUntil(() => local.packets.length > 0);

      // Act: 同じ codec の MP4 B へ差し替える。
      await register.replaceSource({ binary: await createH264Mp4({ tag: 2 }) });
      await waitUntil(() => splitFrames(local.sinceChange(1)).length >= 2);

      // Assert: 差し替え後の最初のフレームは B の IDR で、SPS / PPS が前に付く。
      const [first, second] = splitFrames(local.sinceChange(1)).map(
        h264FrameInfo,
      );
      expect(first).toMatchObject({ key: true, tag: 2, index: 0 });
      expect(first.nalTypes.slice(0, 3)).toEqual([7, 8, 5]);
      expect(second).toMatchObject({ tag: 2, index: 1 });
      local.dispose();
    } finally {
      cleanup();
    }
  });

  test("rejects a codec mismatch, a missing kind and an unreadable source, and keeps playing the current source", async () => {
    // Arrange: VP8 の録画 A を取得して再生する。
    const a = await record({ tag: 1 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
    });
    const { video } = await acquire({ video: true });
    const local = captureTrackRtp(video!);
    try {
      await waitUntil(() => local.packets.length > 0);

      // Act: H264 / 音声だけ / 壊れたデータへの差し替えを試す。
      const mismatch = await register
        .replaceSource({ binary: await createH264Mp4() })
        .catch((error) => error);
      const missingKind = await register
        .replaceSource({ binary: await createOpusWebmBuffer() })
        .catch((error) => error);
      const unreadable = await register
        .replaceSource({ binary: Buffer.from("not a media file") })
        .catch((error) => error);
      const before = local.packets.length;
      await sleep(200);

      // Assert: それぞれ決めたエラーで reject され、A の再生 (tag 1) が続く。
      expectOverconstrainedError(mismatch, "mimeType");
      expectDomException(missingKind, "NotFoundError");
      expectDomException(unreadable, "NotReadableError");
      expect(local.sourceChanges).toHaveLength(0);
      const after = local.packets.slice(before).map(({ packet }) => packet);
      expect(after.length).toBeGreaterThan(0);
      expect(splitFrames(after).every((f) => vp8FrameInfo(f).tag === 1)).toBe(
        true,
      );
      local.dispose();
    } finally {
      cleanup();
    }
  });

  test("abort, overlapping calls and stop: cancelled calls reject with AbortError, the last call wins, and replaceSource after stop switches lazily", async () => {
    // Arrange: 録画 A を取得して再生する。
    const a = await record({ tag: 1 });
    const b = await record({ tag: 2 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
    });
    const { video } = await acquire({ video: true });
    const local = captureTrackRtp(video!);
    try {
      await waitUntil(() => local.packets.length > 0);

      // Act: 終わらない stream を signal 付きで渡して abort する。
      const controller = new AbortController();
      const aborted = register
        .replaceSource({ stream: createHangingNodeStream() }, controller)
        .catch((error) => error);
      controller.abort();
      // Act: 終わらない stream の後に録画 B を続けて渡す。
      const superseded = register
        .replaceSource({ stream: createHangingNodeStream() })
        .catch((error) => error);
      await register.replaceSource({ stream: Readable.from([await readB()]) });
      await waitUntil(() => splitFrames(local.sinceChange(1)).length > 0);

      // Assert: abort と追い越された呼び出しは AbortError、最後の stream ソース (B) が再生される。
      expectDomException(await aborted, "AbortError");
      expectDomException(await superseded, "AbortError");
      expect(local.sourceChanges).toHaveLength(1);
      expect(vp8FrameInfo(splitFrames(local.sinceChange(1))[0])).toEqual({
        key: true,
        tag: 2,
        index: 0,
      });

      // Act: stop した後に差し替える。
      register.stop();
      await register.replaceSource({ path: a.path });

      // Assert: stop は終端ではなく、live なトラックがないので遅延で差し替わる (kinds は A のもの)。
      expect(video!.readyState).toBe("ended");
      expect(register.kinds).toEqual(["audio", "video"]);
      local.dispose();
    } finally {
      cleanup();
    }

    async function readB() {
      return readFile(b.path);
    }
  });

  test("lazy replace overlapping requests that were waiting before it: an old request's abort does not cancel the new source, and the old request waiting on the old stream rejects with AbortError", async () => {
    // Arrange: 終わらない stream の register と、置き換え先の録画。
    const b = await record({ tag: 2, seconds: 1 });
    const { register, cleanup } = arrangeMp4WebmRegister({
      stream: createHangingNodeStream(),
    });
    const request = (kind: "audio" | "video", signal?: AbortSignal) => ({
      kind,
      deviceId: "",
      constraints: {},
      signal,
    });
    const tracks: MediaStreamTrack[] = [];
    try {
      // Act: 古いソースの読み込みを待つ要求 A (signal 付き) を出してから遅延差し替えする。
      const oldAbort = new AbortController();
      const oldRequest = register
        .createTracks(request("video", oldAbort.signal))
        .catch((error) => error);
      await sleep(50);
      await register.replaceSource({ path: b.path });
      // Act: 新しいソースの要求 B を出し、古い要求の signal を abort する。
      const next = register.createTracks(request("video"));
      oldAbort.abort();
      const [nextTracks, oldOutcome] = await Promise.all([next, oldRequest]);
      tracks.push(...nextTracks);
      const local = captureTrackRtp(nextTracks[0]);
      await waitUntil(() => local.packets.length > 0);
      local.dispose();

      // Assert: 古い要求の abort で新しいソースの要求 B は reject されず、RTP が流れる。
      expect(nextTracks[0].readyState).toBe("live");
      expect(local.packets.length).toBeGreaterThan(0);
      // Assert: 古い stream を待っていた要求は、遅延差し替えが古い読み込みを止めるので AbortError で reject される。
      expectDomException(oldOutcome, "AbortError");
    } finally {
      for (const track of tracks) {
        track.stop();
      }
      register.stop();
      cleanup();
    }
  });

  test("lazy replace while a request waits for the old source: the waiter rejects with AbortError instead of getting a silent track of the stopped old player", async () => {
    // Arrange: 録画 A を後から流せる stream で持つ register と、置き換え先の録画 B。
    const a = await record({ tag: 1, seconds: 1 });
    const b = await record({ tag: 2, seconds: 1 });
    const oldStream = createHangingNodeStream();
    const { register, cleanup } = arrangeMp4WebmRegister({ stream: oldStream });
    const request = (kind: "audio" | "video") => ({
      kind,
      deviceId: "",
      constraints: {},
    });
    const tracks: MediaStreamTrack[] = [];
    try {
      // Act: 古いソースを待つ audio 要求を出し、遅延差し替え後に video 要求を先に完了させる。
      const oldAudio = register
        .createTracks(request("audio"))
        .catch((error) => error);
      await sleep(50);
      await register.replaceSource({ path: b.path });
      tracks.push(...(await register.createTracks(request("video"))));
      // Act: その後で古いソースの読み込みを完了させる。
      oldStream.end(await readFile(a.path));
      const outcome = await oldAudio;

      // Assert: 古い要求は、遅延差し替えが古い読み込みを止めるので AbortError で reject される (停止済み player の無音 track にならない)。
      expectDomException(outcome, "AbortError");
      // Assert: 新しいソースの video 要求は live で RTP が流れる。
      const local = captureTrackRtp(tracks[0]);
      await waitUntil(() => local.packets.length > 0);
      local.dispose();
      expect(tracks[0].readyState).toBe("live");
    } finally {
      for (const track of tracks) {
        track.stop();
      }
      register.stop();
      cleanup();
    }
  });

  test("live replace to a source with fewer kinds: kinds drop the kind the new source lacks", async () => {
    // Arrange: 音声+映像の録画から音声だけを取得して再生中にする。
    const a = await record({ tag: 1, seconds: 1 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
    });
    try {
      const { audio } = await acquire({ audio: true });
      const kindsBefore = [...register.kinds];

      // Act: 音声だけの binary へ live 差し替えし、映像を取得しようとする。
      await register.replaceSource({ binary: await createOpusWebmBuffer() });
      const video = await acquire({ video: true }).catch((error) => error);

      // Assert: kinds から映像が消え、映像の取得は RTP の来ないトラックではなく NotFoundError になる。
      expect(kindsBefore).toEqual(["audio", "video"]);
      expect(register.kinds).toEqual(["audio"]);
      expect(register.mimeType).toBe("audio/webm");
      expect(audio?.readyState).toBe("live");
      expectDomException(video, "NotFoundError");
    } finally {
      cleanup();
    }
  });

  test("live replace to a source with more kinds: the kind only the new source has is ignored and the live track keeps playing the new source", async () => {
    // Arrange: 映像だけの録画 A の register から映像を取得して再生中にする。
    const a = await record({ tag: 1, seconds: 1, audio: false });
    const b = await record({ tag: 2, seconds: 1 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
      loop: true,
    });
    try {
      const { video } = await acquire({ video: true });
      const local = captureTrackRtp(video!);
      await waitUntil(() => local.packets.length > 0);

      // Act: 音声と映像のある録画 B へ差し替える。
      await register.replaceSource({ path: b.path });
      await waitUntil(() => splitFrames(local.sinceChange(1)).length > 0);

      // Assert: kinds は映像のまま (B にだけある音声は使わない) で、映像は B を送る。
      expect([...register.kinds]).toEqual(["video"]);
      expect(vp8FrameInfo(splitFrames(local.sinceChange(1))[0]).tag).toBe(2);
      local.dispose();
    } finally {
      cleanup();
    }
  });

  test("engine: a switch committed while a run reopens the old source keeps the new source", async () => {
    // Arrange: 再生し終えた (セッションを解放した) 録画 A の engine と、差し替え先の録画 B。
    const a = await record({ tag: 1, seconds: 1, audio: false });
    const b = await record({ tag: 2, seconds: 1, audio: false });
    const session = await openPlaybackSession({ path: a.path }, "stream");
    for (const { track } of session.playbackTracks) {
      track.codec = useVP8();
    }
    const engine = new PlaybackEngine({
      source: { path: a.path },
      session,
      streamId: "stream",
      loop: false,
      timeline: PlaybackTimeline.restart,
      keepSessionOnEnd: false,
    });
    const video = captureTrackRtp(engine.video!);
    let hold: ReturnType<typeof holdNextInputOpen> | undefined;
    try {
      const first = engine.launch(undefined);
      first.startupPending = false;
      await first.settled;
      expect(engine.session).toBeUndefined();

      // Act: 次の run が A を開き直している間に B への差し替えを確定させ、その後で A を開き終える。
      hold = holdNextInputOpen();
      engine.launch(undefined).startupPending = false;
      await hold.reached;
      await engine.replaceSource({ path: b.path }, { restart: () => true });
      hold.release();
      await waitUntil(() => splitFrames(video.sinceChange(1)).length > 0);

      // Assert: 開き終えた A は確定した B を上書きせず、B の映像を送る。
      expect(vp8FrameInfo(splitFrames(video.sinceChange(1))[0]).tag).toBe(2);
      expect(engine.session?.input.disposed).toBe(false);
    } finally {
      hold?.release();
      hold?.restore();
      video.dispose();
      engine.stop();
    }
  });

  test("engine: replaceSource keeps the old Input open until the switch and releases it once the old run has ended", async () => {
    // Arrange: loop で再生中の engine と、その現在のセッション。
    const source = { buffer: await createAvWebmBuffer() };
    const oldSession = await openPlaybackSession(source, "stream");
    for (const { track } of oldSession.playbackTracks) {
      track.codec = track.kind === "audio" ? useOPUS() : useVP8();
    }
    const engine = new PlaybackEngine({
      source,
      session: oldSession,
      streamId: "stream",
      loop: true,
      timeline: PlaybackTimeline.restart,
      keepSessionOnEnd: true,
    });
    const audio = captureTrackRtp(engine.audio!);
    try {
      engine.launch(undefined).startupPending = false;
      await waitUntil(() => audio.packets.length > 0);

      // Act: 新しいソースへ差し替え、確定の時点と、新しい run が送り始めた後で旧 Input を調べる。
      let disposedAtCommit: boolean | undefined;
      await engine.replaceSource(
        { buffer: await createAvWebmBuffer() },
        {
          restart: () => true,
          onCommit: () => {
            disposedAtCommit = oldSession.input.disposed;
          },
        },
      );
      await waitUntil(() => audio.sourceChanges.length === 1);

      // Assert: 確定の時点では旧 Input は開いたままで、旧 run が終わった後に解放される。
      expect(disposedAtCommit).toBe(false);
      await waitUntil(() => oldSession.input.disposed);
      expect(engine.session).not.toBe(oldSession);
    } finally {
      audio.dispose();
      engine.stop();
    }
  });

  test("only audio is live and the new source's video codec differs: the audio keeps playing and the video kind leaves the register", async () => {
    // Arrange: VP8+Opus の録画から音声だけを取得して再生中にする。
    const a = await record({ tag: 1, seconds: 2 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
      loop: true,
    });
    try {
      const { audio } = await acquire({ audio: true });
      const local = captureTrackRtp(audio!);
      await waitUntil(() => local.packets.length > 0);

      // Act: 映像が H264 の MP4 (音声は Opus) へ差し替え、続けて映像を取得しようとする。
      await register.replaceSource({ binary: await createAvMp4Buffer() });
      await waitUntil(() => local.sourceChanges.length === 1);
      const before = local.packets.length;
      await sleep(300);
      const video = await acquire({ video: true }).catch((error) => error);

      // Assert: 差し替えは成功し、音声の RTP は止まらず、映像は NotFoundError。
      expect(local.packets.length).toBeGreaterThan(before + 5);
      expect(audio?.readyState).toBe("live");
      expect(register.kinds).toEqual(["audio"]);
      expectDomException(video, "NotFoundError");
      local.dispose();
    } finally {
      cleanup();
    }
  });

  test("engine: a kind that stopped while the new source opened is not bound, so its codec mismatch cannot stop the remaining track", async () => {
    // Arrange: VP8+Opus を送るプレイヤー (音声・映像とも live 扱い)。
    const player = await createFileMediaPlayer({
      buffer: await createAvWebmBuffer(),
      loop: true,
    });
    player.audio!.codec = useOPUS();
    player.video!.codec = useVP8();
    const audio = captureTrackRtp(player.audio!);
    void player.start();
    const hold = holdNextInputOpen();
    try {
      await waitUntil(() => audio.packets.length > 0);

      // Act: H264 の MP4 へ差し替え、新しいソースを開いている間に映像を live でなくする。
      let live: ("audio" | "video")[] = ["audio", "video"];
      const validated: string[][] = [];
      const replaced = player.replaceSource(
        { buffer: await createAvMp4Buffer() },
        {
          restart: () => true,
          kinds: () => live,
          validate: (tracks) => {
            validated.push(tracks.map(({ track }) => track.kind));
          },
        },
      );
      await hold.reached;
      live = ["audio"];
      hold.release();
      await replaced;
      await waitUntil(() => audio.sourceChanges.length === 1);
      const before = audio.packets.length;
      await sleep(300);

      // Assert: 検証は確定時に 1 回だけで、映像 (codec 違い) は結び付かない。
      expect(validated).toEqual([["audio"]]);
      // Assert: 音声の RTP は止まらない (映像 runner の codec 不一致で巻き添えにならない)。
      expect(audio.packets.length).toBeGreaterThan(before + 5);
      audio.dispose();
    } finally {
      hold.release();
      hold.restore();
      player.stop();
    }
  });

  test("engine: a run aborted while it still waited for the previous run does not dispose the current session (no reopen)", async () => {
    // Arrange: loop で再生中の engine (keepSessionOnEnd: false) と、その現在のセッション。
    const source = { buffer: await createAvWebmBuffer() };
    const session = await openPlaybackSession(source, "stream");
    for (const { track } of session.playbackTracks) {
      track.codec = track.kind === "audio" ? useOPUS() : useVP8();
    }
    const engine = new PlaybackEngine({
      source,
      session,
      streamId: "stream",
      loop: true,
      timeline: PlaybackTimeline.restart,
      keepSessionOnEnd: false,
    });
    const audio = captureTrackRtp(engine.audio!);
    try {
      engine.launch(undefined).startupPending = false;
      await waitUntil(() => audio.packets.length > 0);

      // Act: B が A の終了を待っている間に C で B を中断し、C の再生開始を待つ。
      const b = engine.launch(undefined);
      b.startupPending = false;
      const c = engine.launch(undefined);
      c.startupPending = false;
      await b.settled;
      await c.started;

      // Assert: 一度もセッションを得ていない B は現在のセッションを破棄せず、C は同じセッションを使う (開き直さない)。
      expect(engine.session).toBe(session);
      expect(session.input.disposed).toBe(false);
      const before = audio.packets.length;
      await waitUntil(() => audio.packets.length > before);
    } finally {
      audio.dispose();
      engine.stop();
    }
  });

  test("engine: stop() while a run still waits for the previous run releases the current session once both runs end", async () => {
    // Arrange: loop で再生中の engine (keepSessionOnEnd: false)。
    const source = { buffer: await createAvWebmBuffer() };
    const session = await openPlaybackSession(source, "stream");
    for (const { track } of session.playbackTracks) {
      track.codec = track.kind === "audio" ? useOPUS() : useVP8();
    }
    const engine = new PlaybackEngine({
      source,
      session,
      streamId: "stream",
      loop: true,
      timeline: PlaybackTimeline.restart,
      keepSessionOnEnd: false,
    });
    const audio = captureTrackRtp(engine.audio!);
    try {
      engine.launch(undefined).startupPending = false;
      await waitUntil(() => audio.packets.length > 0);

      // Act: B が A の終了を待っている間に stop() し、B の終了を待つ。
      const b = engine.launch(undefined);
      b.startupPending = false;
      engine.stop();
      await b.settled;

      // Assert: 現在のセッションは解放され、engine はセッションを持たない。
      expect(session.input.disposed).toBe(true);
      expect(engine.session).toBeUndefined();
    } finally {
      audio.dispose();
      engine.stop();
    }
  });

  test("the last track stops while the new source is read and another getUserMedia creates a new player: the new track is switched, not silenced", async () => {
    // Arrange: 録画 A (path) の track X を取得して再生中にし、録画 B を後から流せる stream を用意する。
    const a = await record({ tag: 1, seconds: 2 });
    const b = await record({ tag: 2, seconds: 2 });
    const { register, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
      loop: true,
    });
    const request = {
      kind: "video" as const,
      deviceId: "",
      constraints: {},
    };
    const tracks: MediaStreamTrack[] = [];
    try {
      const [first] = await register.createTracks(request);
      tracks.push(first);
      const stream = createHangingNodeStream();

      // Act: stream の読み込み中に X を止め、別の取得 (新しい player) で track Y を作ってから stream を終える。
      const replaced = register.replaceSource({ stream });
      await sleep(50);
      first.stop();
      const [second] = await register.createTracks(request);
      tracks.push(second);
      const local = captureTrackRtp(second);
      stream.end(await readFile(b.path));
      await replaced;
      await waitUntil(() => splitFrames(local.sinceChange(1)).length > 0);

      // Assert: Y は live のまま B の映像を送る (停止済みの player に取り残されない)。
      expect(second.readyState).toBe("live");
      expect(vp8FrameInfo(splitFrames(local.sinceChange(1))[0])).toMatchObject({
        key: true,
        tag: 2,
      });
      local.dispose();
    } finally {
      for (const track of tracks) {
        track.stop();
      }
      register.stop();
      cleanup();
    }
  });

  test("engine: a kind that became live while the new source opened is bound too", async () => {
    // Arrange: VP8+Opus を送るプレイヤー。差し替え開始時は映像だけが live 扱い。
    const player = await createFileMediaPlayer({
      buffer: await createAvWebmBuffer(),
      loop: true,
    });
    player.audio!.codec = useOPUS();
    player.video!.codec = useVP8();
    const audio = captureTrackRtp(player.audio!);
    void player.start();
    const hold = holdNextInputOpen();
    try {
      await waitUntil(() => audio.packets.length > 0);

      // Act: 新しいソースを開いている間に音声も live になった状態で差し替える。
      let live: ("audio" | "video")[] = ["video"];
      const validated: string[][] = [];
      const replaced = player.replaceSource(
        { buffer: await createAvWebmBuffer() },
        {
          restart: () => true,
          kinds: () => live,
          validate: (tracks) => {
            validated.push(tracks.map(({ track }) => track.kind).sort());
          },
        },
      );
      await hold.reached;
      live = ["audio", "video"];
      hold.release();
      await replaced;
      await waitUntil(() => audio.sourceChanges.length === 1);
      const before = audio.packets.length;
      await waitUntil(() => audio.packets.length > before);

      // Assert: 確定時の検証には音声と映像の両方が並び、音声の RTP が新しいソースで続く。
      expect(validated).toEqual([["audio", "video"]]);
      audio.dispose();
    } finally {
      hold.release();
      hold.restore();
      player.stop();
    }
  });

  test("a kind that became live while the new source opened and whose codec differs: rejects with OverconstrainedError and both live tracks keep playing the current source", async () => {
    // Arrange: VP8+Opus の register から音声だけを取得して再生中にする。
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      binary: await createAvWebmBuffer(),
      loop: true,
    });
    let hold: ReturnType<typeof holdNextInputOpen> | undefined;
    try {
      const { audio } = await acquire({ audio: true });
      const mp4 = await createAvMp4Buffer();
      hold = holdNextInputOpen();

      // Act: H264+Opus の MP4 へ差し替え、新しいソースを開いている間に映像 (VP8) も取得する。
      const replaced = register
        .replaceSource({ binary: mp4 })
        .catch((error) => error);
      await hold.reached;
      const { video } = await acquire({ video: true });
      hold.release();
      const error = await replaced;
      const audioRtp = captureTrackRtp(audio!);
      const videoRtp = captureTrackRtp(video!);
      await waitUntil(
        () => audioRtp.packets.length > 0 && videoRtp.packets.length > 0,
        1_000,
      );

      // Assert: 確定時の検証で映像の codec 違いを拒否し、音声・映像とも今のソースの RTP が続く (止めてから失敗しない)。
      expectOverconstrainedError(error, "mimeType");
      expect(audioRtp.sourceChanges).toHaveLength(0);
      expect(videoRtp.sourceChanges).toHaveLength(0);
      expect(register.kinds).toEqual(
        expect.arrayContaining(["audio", "video"]),
      );
      audioRtp.dispose();
      videoRtp.dispose();
    } finally {
      hold?.release();
      hold?.restore();
      cleanup();
    }
  });

  test("a new source without any live kind rejects with NotFoundError and keeps playing", async () => {
    // Arrange: 映像だけの録画の映像を取得して再生中にする。
    const a = await record({ tag: 1, seconds: 2, audio: false });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
    });
    try {
      const { video } = await acquire({ video: true });
      const local = captureTrackRtp(video!);
      await waitUntil(() => local.packets.length > 0);

      // Act: 音声だけのソースへ差し替える。
      const error = await register
        .replaceSource({ binary: await createOpusWebmBuffer() })
        .catch((e) => e);
      const before = local.packets.length;
      await sleep(200);

      // Assert: NotFoundError で、元の再生が続く。
      expectDomException(error, "NotFoundError");
      expect(local.packets.length).toBeGreaterThan(before);
      local.dispose();
    } finally {
      cleanup();
    }
  });

  test("loop: false: a source that already ended starts again with the new source while tracks are live", async () => {
    // Arrange: 1 秒の録画 A を loop なしで再生し、終端まで待つ。
    const a = await record({ tag: 1, seconds: 1, keyframeIntervalFrames: 10 });
    const b = await record({ tag: 2, seconds: 1, keyframeIntervalFrames: 10 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
    });
    const { video } = await acquire({ video: true });
    const local = captureTrackRtp(video!);
    try {
      await sleep(1_300);
      const afterEnd = local.packets.length;
      await sleep(100);
      const silentAfterEnd = local.packets.length === afterEnd;

      // Act: 終わった後に B へ差し替える。
      await register.replaceSource({ path: b.path });
      await waitUntil(() => splitFrames(local.sinceChange(1)).length > 0);

      // Assert: 終端後は止まっていたが、差し替えで B の先頭から送出が再開する。
      expect(silentAfterEnd).toBe(true);
      expect(video!.readyState).toBe("live");
      expect(vp8FrameInfo(splitFrames(local.sinceChange(1))[0])).toMatchObject({
        key: true,
        tag: 2,
        index: 0,
      });
      local.dispose();
    } finally {
      cleanup();
    }
  });

  test("restart timeline loop with audio shorter than video (mp4/webm register): every lap restarts the audio, and RTP neither stops nor resends", async () => {
    // Arrange: 映像 2 秒 / 音声 1 秒で録った録画の register から音声と映像を取得し、werift の受信側につなぐ。
    const a = await record({ tag: 1, seconds: 2, audioSeconds: 1 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
      loop: true,
    });
    const { audio, video } = await acquire({ audio: true, video: true });
    const peers = await connectTracks([audio!, video!]);
    try {
      await waitUntil(() => !!peers.remote.audio && !!peers.remote.video);
      const remoteAudio = captureTrackRtp(peers.remote.audio!);
      const remoteVideo = captureTrackRtp(peers.remote.video!);

      // Act: 3 周目に入るまで受信する (1 周は約 1.5 秒)。
      await sleep(3_600);

      // Assert: 音声は各周の先頭から再開する (無音区間をはさんで 3 回のまとまりで届く)。
      const audioAt = remoteAudio.packets.map(({ at }) => at);
      const bursts =
        1 + audioAt.slice(1).filter((at, i) => at - audioAt[i] > 300).length;
      expect(bursts).toBeGreaterThanOrEqual(3);
      // Assert: 音声・映像とも seq は 1 ずつ続き、timestamp は戻らない (止まらず、送り直さない)。
      for (const capture of [remoteAudio, remoteVideo]) {
        const headers = capture.packets.map(({ packet }) => packet.header);
        expect(headers.length).toBeGreaterThan(50);
        for (let i = 1; i < headers.length; i++) {
          expect(headers[i].sequenceNumber).toBe(
            (headers[i - 1].sequenceNumber + 1) & 0xffff,
          );
          expect(
            (headers[i].timestamp - headers[i - 1].timestamp) | 0,
          ).toBeGreaterThan(0);
        }
      }
      // Assert: 周ごとの音声パケット数は録画の 1 秒ぶん (約 50) で、余分な再送はない。
      const perBurst: number[] = [0];
      for (let i = 0; i < audioAt.length; i++) {
        if (i > 0 && audioAt[i] - audioAt[i - 1] > 300) {
          perBurst.push(0);
        }
        perBurst[perBurst.length - 1] += 1;
      }
      for (const count of perBurst.slice(1, -1)) {
        expect(count).toBe(50);
      }
      remoteAudio.dispose();
      remoteVideo.dispose();
    } finally {
      await peers.close();
      cleanup();
    }
  });

  test("loop: true keeps looping the new source", async () => {
    // Arrange: loop: true の register で録画 A を再生する。
    const a = await record({ tag: 1, seconds: 1, keyframeIntervalFrames: 10 });
    const b = await record({ tag: 2, seconds: 1, keyframeIntervalFrames: 10 });
    const { register, acquire, cleanup } = arrangeMp4WebmRegister({
      path: a.path,
      loop: true,
    });
    const { video } = await acquire({ video: true });
    const local = captureTrackRtp(video!);
    try {
      await waitUntil(() => local.packets.length > 0);

      // Act: B へ差し替え、B の終端をまたぐ。
      await register.replaceSource({ path: b.path });
      await waitUntil(() => local.sourceChanges.length >= 2, 3_000);
      await waitUntil(() => splitFrames(local.sinceChange(2)).length > 0);

      // Assert: 2 回目の境界 (B の loop) の後も B の先頭から続く。
      expect(vp8FrameInfo(splitFrames(local.sinceChange(2))[0])).toMatchObject({
        key: true,
        tag: 2,
        index: 0,
      });
      local.dispose();
    } finally {
      cleanup();
    }
  });
});
