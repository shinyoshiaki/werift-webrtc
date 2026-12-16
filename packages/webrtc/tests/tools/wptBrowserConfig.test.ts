import { expect, test } from "vitest";

import { RTCPeerConnection, useVP8 } from "../../src";
import {
  BROWSER_COMPATIBLE_PEER_CONFIG,
  withBrowserCompatibleConfig,
} from "../../tools/wpt-runner/browserConfig";

const compatibilityOptions = [
  "certificateScope",
  "mLineReuse",
  "transceiverPairing",
  "keyFrameRequestRouting",
  "dtlsHandshakeValidation",
  "dataChannelBinaryType",
] as const;

test("the WPT configuration sets every compatibility option to standard", async () => {
  // Act: WPT の既定設定 (テストが何も指定しない場合) で作成する
  const pc = new RTCPeerConnection(
    withBrowserCompatibleConfig(undefined) as never,
  );

  try {
    // Assert: 互換性オプションはすべて standard、STUN サーバーはブラウザと同じく空
    const config = pc.getConfiguration();
    for (const option of compatibilityOptions) {
      expect(config[option]).toBe("standard");
    }
    expect(BROWSER_COMPATIBLE_PEER_CONFIG.compatibility).toBe("standard");
    expect(config.iceServers).toEqual([]);
    expect(config.iceUseDefaultStunServer).toBe(false);
    // Assert: dataChannelBinaryType も standard で、DataChannel の binaryType は W3C 既定の arraybuffer
    expect(pc.createDataChannel("wpt").binaryType).toBe("arraybuffer");
  } finally {
    await pc.close();
  }
});

test("a value the WPT test gives is kept, an undefined one is filled", () => {
  // Act: テストが一部のキーを指定した場合
  const merged = withBrowserCompatibleConfig({
    iceServers: [{ urls: "stun:example.test" }],
    mLineReuse: undefined,
    bundlePolicy: "max-bundle",
  }) as Record<string, unknown>;

  // Assert: 指定値はそのまま、互換設定のキーは埋め、個別の互換性オプションは
  // compatibility: "standard" が構築時に standard にする (undefined のまま渡す)
  expect(merged.iceServers).toEqual([{ urls: "stun:example.test" }]);
  expect(merged.bundlePolicy).toBe("max-bundle");
  expect(merged.mLineReuse).toBeUndefined();
  expect(merged.compatibility).toBe("standard");
  expect(merged.iceUseDefaultStunServer).toBe(false);
});

test("a non-object configuration is passed through for the constructor to reject", () => {
  // Act / Assert: 変換エラーを試すテストの入力は書き換えない
  expect(withBrowserCompatibleConfig("not a dictionary")).toBe(
    "not a dictionary",
  );
  expect(withBrowserCompatibleConfig(null)).toMatchObject({
    compatibility: "standard",
  });
});

test("WPT の既定 video codec は VP8, H264 の順で、テストが video codec を指定すればそのまま使う", () => {
  // Act: video codec を指定しない構成と、指定する構成を変換する
  const defaults = withBrowserCompatibleConfig(undefined) as {
    codecs: { audio: { mimeType: string }[]; video: { mimeType: string }[] };
  };
  const again = withBrowserCompatibleConfig(undefined) as typeof defaults;
  const video = [useVP8()];
  const given = withBrowserCompatibleConfig({
    codecs: { video },
  }) as typeof defaults;

  // Assert: 既定は VP8 → H264 (audio は werift 既定) で、呼び出しごとに新しい codec オブジェクト
  expect(defaults.codecs.video.map((codec) => codec.mimeType)).toEqual([
    "video/VP8",
    "video/H264",
  ]);
  expect(defaults.codecs.audio.length).toBeGreaterThan(0);
  expect(again.codecs.video[0]).not.toBe(defaults.codecs.video[0]);
  // Assert: テストが指定した video codec は変えない
  expect(given.codecs.video).toBe(video);
});
