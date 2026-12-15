import { createRemoteMediaPlayer } from "../../src/nonstandard";
import {
  captureTrackRtp,
  connectTracks,
  recordWeriftWebm,
  splitFrames,
  vp8FrameInfo,
} from "../nonstandard/remoteMediaPlayerTestUtils";
import {
  arrangeMp4WebmRegister,
  interruptAtNextSwitch,
} from "../nonstandard/userMediaTestUtils";

/**
 * Acceptance test of ticket b08eac31: a WebM recorded by werift is sent as
 * MediaStreamTracks, and a seek the peer sends over a DataChannel restarts
 * playback from the preceding key frame with continuous RTP (2.1 / 2.2); a
 * polyfill mp4/webm register switches files under live tracks (2.3), and an
 * abort at the switch never leaves them silent (2.6). Real werift peer
 * connections on loopback, files recorded by werift's MediaRecorder.
 */
type Capture = ReturnType<typeof captureTrackRtp>;
const frames = (capture: Capture) =>
  splitFrames(capture.packets.map(({ packet }) => packet)).map(vp8FrameInfo);
const expectContinuousRtp = (capture: Capture) => {
  const headers = capture.packets.map(({ packet }) => packet.header);
  headers.slice(1).forEach((header, i) => {
    expect(header.sequenceNumber).toBe(
      (headers[i].sequenceNumber + 1) & 0xffff,
    );
    expect((header.timestamp - headers[i].timestamp) | 0).toBeGreaterThan(0);
  });
};

describe("acceptance: a werift recording played to a peer that seeks over a DataChannel", () => {
  test("1章・2.1・2.2: DataChannel のシーク指示で、直前のキーフレームから RTP を途切れさせずに再生し直す", async () => {
    // Arrange: キーフレームが 1 秒ごとの 4 秒の録画をプレイヤーで開き、DataChannel つきで相手につなぐ。
    const media = await recordWeriftWebm({ seconds: 4 });
    const player = await createRemoteMediaPlayer({ path: media.path });
    const peers = await connectTracks(
      player.mediaStream.getTracks(),
      player.mediaStream,
      { controlChannel: true },
    );
    try {
      const control = peers.control!.sender;
      control.onMessage.subscribe(async (data) => {
        const { position } = JSON.parse(String(data));
        const result = await player.seek(position);
        control.send(JSON.stringify({ ...result, duration: player.duration }));
      });
      const remoteControl = await peers.control!.receiver;
      const replies: { actual: number; duration: number }[] = [];
      remoteControl.onMessage.subscribe((data) =>
        replies.push(JSON.parse(String(data))),
      );
      await vi.waitFor(() => expect(peers.remote.video).toBeDefined());
      const video = captureTrackRtp(peers.remote.video!);

      // Act: 3 秒から再生する。
      await player.seek(3);
      await player.play();

      // Assert: 相手には 3 秒 (90 フレーム目) 以降の映像が届いている。
      await vi.waitFor(() => expect(frames(video).length).toBeGreaterThan(5));
      expect(frames(video)[0].index).toBeGreaterThanOrEqual(90);

      // Act: 相手が DataChannel で 1.5 秒へのシークを指示する。
      remoteControl.send(JSON.stringify({ position: 1.5 }));
      await vi.waitFor(() => expect(replies).toHaveLength(1), {
        timeout: 3_000,
      });
      await vi.waitFor(() =>
        expect(frames(video).some(({ index }) => index === 30)).toBe(true),
      );

      // Assert: 返答は直前のキーフレーム (1 秒) と総再生時間で、相手には 1 秒のキーフレームから届く。
      expect(replies[0].actual).toBe(1);
      expect(replies[0].duration).toBeCloseTo(player.duration, 6);
      expect(frames(video).find(({ index }) => index === 30)!.key).toBe(true);
      // Assert: シークをまたいでも seq は 1 ずつ続き、RTP timestamp は戻らない。
      expectContinuousRtp(video);
      video.dispose();
    } finally {
      await peers.close();
      player.stop();
      await media.cleanup();
    }
  });

  test.each([
    { mode: "no abort", abortAtSwitch: false },
    { mode: "abort at the switch", abortAtSwitch: true },
  ])(
    "($mode) 2.3・2.6: getUserMedia のトラックを止めずに別の録画へ差し替え、切り替えの瞬間の abort でも無音にならない",
    async ({ abortAtSwitch }) => {
      // Arrange: 録画 A (tag 1) の register から取得した映像を相手に送る。
      const a = await recordWeriftWebm({ seconds: 1, tag: 1 });
      const b = await recordWeriftWebm({ seconds: 1, tag: 2 });
      const { register, acquire, cleanup } = arrangeMp4WebmRegister({
        path: a.path,
        loop: true,
      });
      const { video } = await acquire({ video: true });
      const peers = await connectTracks([video!]);
      const controller = new AbortController();
      const hook = abortAtSwitch
        ? interruptAtNextSwitch(() => controller.abort())
        : undefined;
      try {
        await vi.waitFor(() => expect(peers.remote.video).toBeDefined());
        const remote = captureTrackRtp(peers.remote.video!);
        await vi.waitFor(() =>
          expect(frames(remote).length).toBeGreaterThan(3),
        );

        // Act: 録画 B (tag 2) へ差し替える (abort あり: 切り替えの瞬間に signal を abort する)。
        await register.replaceSource(
          { path: b.path },
          { signal: controller.signal },
        );

        // Assert: 同じトラックのまま、相手には B の最初のキーフレームから届く (確定後の abort は resolve)。
        await vi.waitFor(() =>
          expect(frames(remote).some(({ tag }) => tag === 2)).toBe(true),
        );
        const firstB = frames(remote).find(({ tag }) => tag === 2)!;
        expect(firstB).toMatchObject({ key: true, index: 0 });
        expect(video!.readyState).toBe("live");
        // Assert: 差し替えをまたいでも seq は 1 ずつ続き、RTP timestamp は戻らない。
        expectContinuousRtp(remote);
        remote.dispose();
      } finally {
        hook?.restore();
        await peers.close();
        cleanup();
        await Promise.all([a.cleanup(), b.cleanup()]);
      }
    },
  );
});
