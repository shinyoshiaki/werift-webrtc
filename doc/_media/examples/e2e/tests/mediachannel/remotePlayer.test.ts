import { afterAll, expect } from "vitest";

import { catalogById } from "../helpers/catalog.js";
import { closeSharedBrowser } from "../helpers/openPage.js";
import { fixtureMp4, fixtureWebm } from "../helpers/paths.js";
import {
  inspectFixtureMedia,
  readRemotePlayer,
  readVideoFramesDecoded,
  seekWithSeekbar,
} from "../helpers/remotePlayer.js";
import { withExample } from "../helpers/runExample.js";
import { waitPeerConnected, waitUntil } from "../helpers/waitPeer.js";

afterAll(async () => {
  await closeSharedBrowser();
});

const cases = [
  { entry: catalogById("remote-player"), media: fixtureWebm },
  { entry: catalogById("remote-player-mp4"), media: fixtureMp4 },
];

test.for(cases)("$entry.id", async ({ entry, media }, ctx) => {
  const fixture = await inspectFixtureMedia(media);
  await withExample(
    entry,
    async (session) => {
      const page = session.page;
      if (!page) throw new Error("page required");
      const logs = () => session.processes[0]?.logs ?? "";

      // Act: 接続して DataChannel の metadata を待つ
      await waitPeerConnected(page, 25_000, logs);

      // Assert: trickle しない server の offer には candidate が入っている
      const offerSdp = await page.evaluate(
        () =>
          (window as unknown as { rtc: { remoteDescription: { sdp: string } } })
            .rtc.remoteDescription.sdp,
      );
      expect(offerSdp).toMatch(/^a=candidate:/m);
      await waitUntil(
        async () => (await readRemotePlayer(page)).metadata != undefined,
        25_000,
        "metadata did not arrive over the DataChannel",
      );
      const { metadata } = await readRemotePlayer(page);

      // Assert: 総再生時間がファイルの長さと一致し、音声・映像の両方がある
      expect(metadata!.duration).toBeCloseTo(fixture.duration, 2);
      expect(metadata).toMatchObject({ hasAudio: true, hasVideo: true });

      // Assert: 映像を受信して <video> のデコードが進む
      await waitUntil(
        async () => (await readVideoFramesDecoded(page)) > 0,
        25_000,
        "video framesDecoded stayed 0",
      );

      // Act: 一時停止してから、シークバーで 1.1 秒へシークする
      await page.locator("#toggle").click();
      await waitUntil(
        async () => (await readRemotePlayer(page)).state === "paused",
        10_000,
        "player did not pause",
      );
      const requested = 1.1;
      await seekWithSeekbar(page, requested);
      await waitUntil(
        async () => (await readRemotePlayer(page)).seeked.length > 0,
        10_000,
        "seeked did not arrive",
      );
      const [seeked] = (await readRemotePlayer(page)).seeked;

      // Assert: 着地点は要求位置以前で最も近い、ファイルのキーフレーム時刻
      const expectedKeyframe = fixture.keyframes
        .filter((time) => time <= requested + 1e-6)
        .at(-1);
      expect(seeked.requested).toBeCloseTo(requested, 6);
      expect(seeked.actual).toBeLessThanOrEqual(seeked.requested);
      expect(seeked.actual).toBeCloseTo(expectedKeyframe!, 3);
      expect(seeked.actual).toBeGreaterThan(0);

      // Act: 再生を再開する
      const framesBefore = await readVideoFramesDecoded(page);
      const positionsBefore = (await readRemotePlayer(page)).positions.length;
      await page.locator("#toggle").click();

      // Assert: シーク後もデコードが進み、再生位置は actual から進む
      await waitUntil(
        async () => (await readVideoFramesDecoded(page)) > framesBefore,
        10_000,
        "framesDecoded did not increase after the seek",
      );
      await waitUntil(
        async () =>
          (await readRemotePlayer(page)).positions
            .slice(positionsBefore)
            .some(({ position }) => position > seeked.actual),
        10_000,
        "position did not advance from the seek position",
      );
      expect((await readRemotePlayer(page)).errors).toEqual([]);
    },
    ctx,
  );
});
