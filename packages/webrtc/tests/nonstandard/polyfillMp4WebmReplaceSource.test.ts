import { readFile } from "fs/promises";
import { Readable } from "stream";
import { Vp8RtpPayload } from "../../src";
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
  createOpusWebmBuffer,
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
      received.dispose();
    } finally {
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

  test("abort, overlapping calls and stop: cancelled calls reject with AbortError, the last call wins, stop rejects with InvalidStateError", async () => {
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

      // Act / Assert: stop 後は InvalidStateError。
      register.stop();
      expectDomException(
        await register.replaceSource({ path: a.path }).catch((e) => e),
        "InvalidStateError",
      );
      local.dispose();
    } finally {
      cleanup();
    }

    async function readB() {
      return readFile(b.path);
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
