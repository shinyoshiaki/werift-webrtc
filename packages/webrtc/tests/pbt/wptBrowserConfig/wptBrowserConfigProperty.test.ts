import { describe, expect, test } from "vitest";
import { propertySeeds, seededRandom } from "../../../../pbt/src";
import { defaultCodecs } from "../../../src/media/codec";
import { withBrowserCompatibleConfig } from "../../../tools/wpt-runner/browserConfig";
import { drawWptBrowserConfigInput } from "./generator";

/**
 * WPT `withBrowserCompatibleConfig()` for any input a seed draws: a
 * non-object passes through for the constructor to reject; an object or
 * undefined gets the browser compatibility defaults (compatibility
 * standard, empty STUN servers) while given keys are kept; when the input
 * gives no video codecs the WPT video config is VP8 then H264 with fresh
 * codec objects on every call, and a given audio / video array keeps its
 * identity.
 *
 * CI runs `WERIFT_WPT_BROWSER_CONFIG_SEEDS` (default 12) seeds from
 * `WERIFT_WPT_BROWSER_CONFIG_SEED` (default 1),
 * `WERIFT_WPT_BROWSER_CONFIG_STEPS` (default 30) configs each. Pure, so no
 * retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_WPT_BROWSER_CONFIG",
  { seeds: 12, steps: 30 },
);

const exercised = {
  passedThrough: 0,
  defaultVideo: 0,
  givenVideo: 0,
  defaultAudio: 0,
  givenAudio: 0,
};

describe("WPT browser config property", () => {
  test.each(cases)(
    title(
      "WPT 設定は非オブジェクトをそのまま返し、オブジェクトには既定値を補い、video は既定 VP8→H264・指定時は保持する",
    ),
    ({ seed }) => {
      const rng = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange
        const input = drawWptBrowserConfigInput(rng);
        const given = input.kind === "object" ? (input.value as object) : null;

        // Act
        const merged = withBrowserCompatibleConfig(input.value);
        const again = withBrowserCompatibleConfig(input.value);

        // Assert: 非オブジェクトはコンストラクタの検証用にそのまま返す。
        if (input.kind === "primitive") {
          expect(merged).toBe(input.value);
          expect(again).toBe(input.value);
          exercised.passedThrough++;
          continue;
        }
        const config = merged as {
          compatibility?: string;
          iceServers?: unknown[];
          iceUseDefaultStunServer?: boolean;
          bundlePolicy?: unknown;
          customKey?: unknown;
          codecs: {
            audio: { mimeType: string }[];
            video: { mimeType: string }[];
          };
        };
        // Assert: 互換設定の既定キーを補い、指定したキーは保持する。
        expect(config.compatibility).toBe("standard");
        expect(config.iceServers).toEqual([]);
        expect(config.iceUseDefaultStunServer).toBe(false);
        if (given && "bundlePolicy" in given) {
          expect(config.bundlePolicy).toBe(input.givenBundlePolicy);
        }
        if (input.hasExtraKey && given && "customKey" in given) {
          expect(config.customKey).toBe(
            (given as { customKey: unknown }).customKey,
          );
        }
        // Assert: video は指定があれば同一配列、なければ VP8→H264 を毎回新しく作る。
        if (input.givenVideo) {
          expect(config.codecs.video).toBe(input.givenVideo);
          exercised.givenVideo++;
        } else {
          expect(config.codecs.video.map((c) => c.mimeType)).toEqual([
            "video/VP8",
            "video/H264",
          ]);
          expect((again as typeof config).codecs.video[0]).not.toBe(
            config.codecs.video[0],
          );
          exercised.defaultVideo++;
        }
        // Assert: audio は指定があれば同一配列。codecs 自体を補うときは既定 audio、
        // video だけ指定した場合は audio を追加しない。
        if (input.givenAudio) {
          expect(config.codecs.audio).toBe(input.givenAudio);
          exercised.givenAudio++;
        } else if (!input.givenVideo) {
          expect(
            config.codecs.audio.map((c) => c.mimeType.toLowerCase()),
          ).toEqual(defaultCodecs().audio.map((c) => c.mimeType.toLowerCase()));
          exercised.defaultAudio++;
        } else {
          expect(config.codecs.audio).toBeUndefined();
        }
      }
    },
  );

  test.skipIf(seedSelected)(
    "seeds exercised pass-through, default and given audio / video",
    () => {
      // Assert
      for (const count of Object.values(exercised)) {
        expect(count).toBeGreaterThan(0);
      }
    },
  );
});
