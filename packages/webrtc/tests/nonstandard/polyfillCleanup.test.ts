import { MediaStreamTrack } from "../../src/media/track";
import { createCallbackRegister } from "../../src/polyfill";
import {
  createVideoCallbackRegister,
  installTestPolyfill,
} from "./polyfillTestUtils";

describe("nonstandard/polyfill cleanup", () => {
  test("uninstall stops every source even if one onended throws", async () => {
    // Arrange: audio と video が別 source で、register.stop を数える。
    const stops: string[] = [];
    const audio = createCallbackRegister({
      mimeType: "audio/opus",
      kinds: ["audio"],
      async createTracks() {
        return [new MediaStreamTrack({ kind: "audio" })];
      },
      stop: () => {
        stops.push("audio");
      },
    });
    const video = createVideoCallbackRegister({
      stop: () => {
        stops.push("video");
      },
    });
    const uninstall = installTestPolyfill([audio, video]);
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: true,
    });
    const first = stream.getAudioTracks()[0] as MediaStreamTrack;
    const second = stream.getVideoTracks()[0] as MediaStreamTrack;
    first.onended = () => {
      throw new Error("onended failed");
    };

    // Act: uninstall する。
    const act = () => uninstall();

    // Assert: onended の例外は DOM と同じく記録だけされて uninstall には伝わらず、
    // 両方の track が ended になり、全 register が停止される。
    expect(act).not.toThrow();
    expect(first.readyState).toBe("ended");
    expect(second.readyState).toBe("ended");
    expect(stops.sort()).toEqual(["audio", "video"]);
  });

  test("a track the application stops is no longer held for cleanup", async () => {
    // Arrange: polyfill の getUserMedia で audio track を 1 本得る
    const audio = createCallbackRegister({
      mimeType: "audio/opus",
      kinds: ["audio"],
      async createTracks() {
        return [new MediaStreamTrack({ kind: "audio" })];
      },
    });
    const uninstall = installTestPolyfill([audio]);
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const track = stream.getAudioTracks()[0] as MediaStreamTrack;
    const held = () =>
      (
        navigator.mediaDevices as unknown as {
          activeStops: Map<unknown, unknown>;
        }
      ).activeStops;
    expect(held().has(track)).toBe(true);

    // Act: アプリケーションが track を止める
    track.stop();

    // Assert: track は ended になり、cleanup で止める対象から外れる
    expect(track.readyState).toBe("ended");
    expect(held().has(track)).toBe(false);
    uninstall();
  });
});
