import { readFile } from "node:fs/promises";

import { BufferSource, EncodedPacketSink, Input, MP4, WEBM } from "mediabunny";
import type { Page } from "playwright";

import { fixtureWebm } from "./paths.js";

/** State the remote_player page keeps in `window.remotePlayer`. */
export type RemotePlayerPageState = {
  metadata?: {
    duration: number;
    hasAudio: boolean;
    hasVideo: boolean;
  };
  state?: string;
  position: number;
  seeked: { requested: number; actual: number }[];
  positions: { position: number; state: string }[];
  errors: string[];
};

/** Duration and video key frame times (seconds from the media start) of the fixture webm. */
export async function inspectFixtureMedia(path = fixtureWebm) {
  const input = new Input({
    source: new BufferSource(await readFile(path)),
    formats: [MP4, WEBM],
  });
  try {
    const tracks = await input.getTracks();
    const start = await input.getFirstTimestamp(tracks);
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error(`no video track in ${path}`);
    const keyframes: number[] = [];
    const sink = new EncodedPacketSink(video);
    for await (const packet of sink.packets(undefined, undefined, {
      verifyKeyPackets: true,
    })) {
      if (packet.type === "key") keyframes.push(packet.timestamp - start);
    }
    return {
      duration: (await input.computeDuration(tracks)) - start,
      keyframes,
    };
  } finally {
    input.dispose();
  }
}

export async function readRemotePlayer(page: Page) {
  return page.evaluate(() =>
    JSON.parse(
      JSON.stringify(
        (window as unknown as { remotePlayer: unknown }).remotePlayer,
      ),
    ),
  ) as Promise<RemotePlayerPageState>;
}

export async function readVideoFramesDecoded(page: Page) {
  return page.evaluate(async () => {
    const pc = (window as unknown as { rtc?: RTCPeerConnection }).rtc;
    if (!pc) return 0;
    let frames = 0;
    (await pc.getStats()).forEach((report) => {
      if (report.type === "inbound-rtp" && report.kind === "video") {
        frames += report.framesDecoded ?? 0;
      }
    });
    return frames;
  });
}

/** Moves the page's seek bar like a user (input, then change). */
export async function seekWithSeekbar(page: Page, position: number) {
  await page.locator("#seekbar").evaluate((element, value) => {
    const input = element as HTMLInputElement;
    input.value = String(value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, position);
}
