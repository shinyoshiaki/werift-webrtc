import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { createRemoteMediaPlayer } from "../../src/nonstandard";
import { FILE_CACHE_BYTES } from "../../src/nonstandard/userMedia/playbackEngine";
import {
  captureTrackRtp,
  createCountingStream,
  createH264Mp4,
  createRecordingRangeSource,
  createVp8Webm,
  h264FrameInfo,
  paddedMp4,
  sleep,
  splitFrames,
  trackArrayBuffers,
  writeVirtualFile,
} from "./remoteMediaPlayerTestUtils";
import { arrangeMp4WebmRegister, waitUntil } from "./userMediaTestUtils";

/**
 * Acceptance test of ticket 7cfeeb33: file playback no longer reads the whole
 * file into memory. A remote `stream` starts after its header, long before
 * the stream ends; a remote `source` (GCS / S3 / HTTP Range) seeks without
 * downloading the file; the polyfill `stream` / `path` of a 128 MiB file play
 * and loop with GC'd `arrayBuffers` far below the file size.
 */
const MiB = 2 ** 20;

describe("acceptance: file playback memory does not grow with the file", () => {
  test("1章・4.4 (remote stream): ヘッダーを読んだ時点で作成が終わり、ストリームの終わりを待たずに先頭のキーフレームから送り始める", async () => {
    // Arrange: 6 秒の faststart MP4 を 1 KiB ずつ渡す一度しか読めないストリームにする。
    const media = await createH264Mp4({
      seconds: 6,
      audioSeconds: 6,
      fastStart: "in-memory",
      fillerBytes: 4096,
    });
    const { stream, state } = createCountingStream(media, { chunkSize: 1024 });

    // Act: stream 入力で作成する。
    const player = await createRemoteMediaPlayer({ stream });
    const atCreation = state.pulled;
    const video = captureTrackRtp(player.video!);
    try {
      // Assert: 作成の時点で読んだのはファイルのごく一部 (全体を読んでから始めない)。
      expect(atCreation).toBeLessThan(media.length / 10);

      // Act: 再生し、映像が送られるまで待つ。
      await player.play();
      await waitUntil(
        () => splitFrames(video.packets.map((p) => p.packet)).length >= 10,
      );

      // Assert: 先頭のキーフレームから送り、その時点でストリームはまだ半分も読まれていない。
      const [first] = splitFrames(video.packets.map((p) => p.packet)).map(
        h264FrameInfo,
      );
      expect(first).toMatchObject({ key: true, index: 0 });
      expect(state.pulled).toBeLessThan(media.length / 2);
    } finally {
      video.dispose();
      player.stop();
    }
  }, 20_000);

  test("1章・4.3 (remote source): 範囲読み込みの入力で中ほどへシークすると、ファイルの半分未満しか読まずに buffer 入力と同じ位置へ着地する", async () => {
    // Arrange: 20 秒の WebM (Cues あり) を、範囲読み込みを記録する source と buffer で用意する。
    const media = await createVp8Webm({ seconds: 20, fillerBytes: 4096 });
    const range = createRecordingRangeSource(media);
    const reference = await createRemoteMediaPlayer({ buffer: media });

    // Act: source 入力で作成し、両方を中ほどへシークする。
    const player = await createRemoteMediaPlayer({ source: range.source });
    try {
      const [actual, expected] = await Promise.all([
        player.seek(player.duration / 2),
        reference.seek(reference.duration / 2),
      ]);

      // Assert: 長さとシーク結果 ({ requested, actual }) は buffer 入力と同じ。
      expect(player.duration).toBe(reference.duration);
      expect(actual).toEqual(expected);
      // Assert: 作成とシークで読んだのはファイルの半分未満 (全体をダウンロードしない)。
      expect(range.bytesRead()).toBeLessThan(media.length / 2);
    } finally {
      player.stop();
      reference.stop();
    }
  }, 30_000);

  test.each(["stream", "path"] as const)(
    "1章・4.5・4.6 (polyfill %s): 128 MiB のファイルを getUserMedia で再生・ループしても、GC 後の arrayBuffers はファイルの大きさまで増えない",
    async (input) => {
      // Arrange: 1 秒の MP4 の後ろに空き領域を足した 128 MiB のファイルを、この入力の形にする。
      const media = await createH264Mp4({
        seconds: 1,
        audioSeconds: 1,
        fastStart: "in-memory",
      });
      const file = paddedMp4(media, 128 * MiB - media.length - 16);
      const dir = await mkdtemp(join(tmpdir(), "werift-acceptance-"));
      const path = join(dir, "media.mp4");
      if (input === "path") {
        await writeVirtualFile(file, path);
      }
      const memory = await trackArrayBuffers();
      const { acquire, cleanup } = arrangeMp4WebmRegister(
        input === "stream"
          ? { stream: createCountingStream(file).stream, loop: true }
          : { path, loop: true },
      );
      try {
        // Act: getUserMedia で取得し、1 回ループするまで再生する。
        const { video } = await acquire({ video: true });
        const capture = captureTrackRtp(video!);
        await memory.sample();
        await sleep(1_300);
        await memory.sample();
        capture.dispose();

        // Assert: 映像が送られている。
        expect(capture.packets.length).toBeGreaterThan(10);
        // Assert: arrayBuffers の増加はキャッシュの上限 × 2 + 16 MiB 未満 (128 MiB ではない)。
        expect(memory.peak()).toBeLessThan(FILE_CACHE_BYTES * 2 + 16 * MiB);
      } finally {
        cleanup();
        await rm(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
