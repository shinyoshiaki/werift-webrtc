import { readFile } from "fs/promises";
import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  createRemoteMediaPlayer,
  type RemoteMediaPlayer,
} from "../../../src/nonstandard";
import {
  createH264Mp4,
  createRecordingRangeSource,
  inspectMedia,
  type RangeReturn,
  recordWeriftWebm,
} from "../../nonstandard/remoteMediaPlayerTestUtils";
import { waitUntil } from "../../nonstandard/userMediaTestUtils";
import { randomSeekFixture, type SeekFixture } from "./generator";

/**
 * `RemoteMediaPlayer.seek` for any file shape and position a seed draws
 * (`generator.ts`: aligned tracks, audio or video shorter, late audio or
 * video, an audio packet straddling the end of the video; key frames every
 * 10 to 45 frames). The reported `actual` is in `[0, duration]`, follows the
 * documented rule (the last key frame at or before the position; the audio
 * packet there when there is no video for it while the audio goes on), and
 * seeking to `actual` again reports it again (except a last audio packet that
 * began inside the video's last frame). The oracle reads the file's packets
 * itself (`inspectMedia`). The same file opened as a `source` (range reads,
 * `read` returning the type the seed draws) reports the same `duration` and
 * `actual` as a `buffer` for every position, and every stream `read`
 * returned is closed by `stop()` at the latest.
 *
 * CI runs `WERIFT_REMOTE_PLAYER_SEEK_SEEDS` (default 12) seeds from
 * `WERIFT_REMOTE_PLAYER_SEEK_SEED` (default 1),
 * `WERIFT_REMOTE_PLAYER_SEEK_STEPS` (default 12) positions each.
 * Deterministic (lookups only, no playback), so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_REMOTE_PLAYER_SEEK",
  { seeds: 12, steps: 12 },
);

const TOLERANCE = 1e-6;
const RANGE_RETURNS: RangeReturn[] = [
  "uint8array",
  "buffer",
  "web",
  "readable",
  "foreign readable",
];
type Packet = { timestamp: number; duration: number; key: boolean };
const endOf = (packets: Packet[], i: number) => {
  const { timestamp, duration } = packets[i];
  if (duration > 0) return timestamp + duration;
  if (i + 1 < packets.length) return packets[i + 1].timestamp;
  return i > 0 ? 2 * timestamp - packets[i - 1].timestamp : timestamp;
};

/** `actual` the documented rule gives for `position`, and whether `seek(actual)` must repeat it. */
async function expectedSeek(file: { path: string } | { buffer: Buffer }) {
  const { videoPackets: v, audioPackets: a } = await inspectMedia(
    "path" in file ? file.path : file.buffer,
  );
  const videoStart = v[0].timestamp;
  const videoEnd = endOf(v, v.length - 1);
  const keyframes = v
    .filter(({ key }) => key)
    .map(({ timestamp }) => timestamp);
  return (position: number) => {
    const target = position + TOLERANCE;
    const covering = a.findLastIndex(
      ({ timestamp }, i) =>
        timestamp <= target && endOf(a, i) + TOLERANCE >= target,
    );
    const goesOn = (i: number) => endOf(a, i) > target || i + 1 < a.length;
    if (covering >= 0 && target < videoStart && goesOn(covering)) {
      return { actual: a[covering].timestamp, idempotent: true, audio: true };
    }
    if (covering >= 0 && target >= videoEnd) {
      const startsAfterVideo = a[covering].timestamp + TOLERANCE >= videoEnd;
      const lead =
        startsAfterVideo || covering + 1 >= a.length ? covering : covering + 1;
      if (goesOn(lead)) {
        const idempotent = a[lead].timestamp + TOLERANCE >= videoEnd;
        return { actual: a[lead].timestamp, idempotent, audio: true };
      }
    }
    const key =
      keyframes.findLast((timestamp) => timestamp <= target) ?? keyframes[0];
    return { actual: key, idempotent: true, audio: false };
  };
}

async function checkSeeks(
  player: RemoteMediaPlayer,
  positions: number[],
  file: SeekFixture["input"],
) {
  const expected = await expectedSeek(file);
  let audioLed = 0;
  for (const position of positions) {
    // Act: シークし、返った actual へもう一度シークする。
    const first = await player.seek(position);
    const again = await player.seek(first.actual);

    // Assert: actual は [0, duration] にあり、規則どおりの開始点で、報告した位置を探し直しても同じになる。
    const rule = expected(first.requested);
    expect(first.actual).toBeGreaterThanOrEqual(0);
    expect(first.actual).toBeLessThanOrEqual(player.duration + TOLERANCE);
    expect(first.actual).toBeCloseTo(rule.actual, 6);
    if (rule.idempotent) {
      expect(again.actual).toBe(first.actual);
    }
    if (rule.audio) audioLed += 1;
  }
  return audioLed;
}

const exercised = { audioLed: 0, keyFrameLed: 0 };

describe("remote player seek property", propertyOptions(30_000), () => {
  test.each(cases)(
    title(
      "actual は範囲内で規則どおりの開始点になり、actual へのシークは同じ actual を返す",
    ),
    async ({ seed }) => {
      // Arrange: seed が選んだ形のファイルを開く。
      const rng = seededRandom(seed);
      const fixture = await randomSeekFixture(rng);
      const player = await createRemoteMediaPlayer(fixture.input);
      try {
        const { videoPackets, audioPackets } = await inspectMedia(
          "path" in fixture.input ? fixture.input.path : fixture.input.buffer,
        );
        const boundaries = [
          videoPackets[0].timestamp,
          videoPackets.at(-1)!.timestamp,
          audioPackets[0].timestamp,
          audioPackets.at(-1)!.timestamp,
        ];
        const positions = [
          0,
          player.duration,
          ...boundaries.flatMap((at) =>
            [-0.005, 0.005, 0.015, 0.025, 0.035].map((d) =>
              Math.min(player.duration, Math.max(0, at + d)),
            ),
          ),
          ...Array.from({ length: steps }, () =>
            rng.between(0, player.duration),
          ),
        ];

        // Act / Assert: 各位置へのシークを確かめる (checkSeeks)。
        const audioLed = await checkSeeks(player, positions, fixture.input);
        exercised.audioLed += audioLed;
        exercised.keyFrameLed += positions.length - audioLed;

        // Act: 同じファイルを buffer 入力と source 入力で開き、同じ位置へシークする。
        const bytes =
          "path" in fixture.input
            ? await readFile(fixture.input.path)
            : fixture.input.buffer;
        // read が返す型も seed が選ぶ (Uint8Array / Buffer / ReadableStream / Readable / 他の stream モジュールの Readable)。
        const range = createRecordingRangeSource(bytes, {
          returns: rng.pick(RANGE_RETURNS),
        });
        const [bufferPlayer, sourcePlayer] = await Promise.all([
          createRemoteMediaPlayer({ buffer: bytes }),
          createRemoteMediaPlayer({ source: range.source }),
        ]);
        try {
          // Assert: source 入力の duration と actual は buffer 入力と一致する。
          expect(sourcePlayer.duration).toBe(bufferPlayer.duration);
          for (const position of positions) {
            const [fromBuffer, fromSource] = await Promise.all([
              bufferPlayer.seek(position),
              sourcePlayer.seek(position),
            ]);
            expect(fromSource).toEqual(fromBuffer);
          }
        } finally {
          bufferPlayer.stop();
          sourcePlayer.stop();
        }
        // Assert: read が返したストリームは、遅くとも stop() で閉じる (GC を待たない)。
        await waitUntil(() =>
          range.streams.every((stream) => stream.destroyed),
        );
      } finally {
        player.stop();
        await fixture.cleanup();
      }
    },
  );

  test.skipIf(seedSelected)(
    "seeds exercised both the key frame rule and the audio lead",
    () => {
      // Assert: キーフレームから始まるシークと、音声から始まるシークの両方を調べた。
      expect(exercised.keyFrameLed).toBeGreaterThan(0);
      expect(exercised.audioLed).toBeGreaterThan(0);
    },
  );
});

describe("remote player seek fixed cases", () => {
  test("seeking to a reported actual again reports the same actual (tracks of different lengths and starts)", async () => {
    // Arrange: 映像の終端を音声パケットがまたぐ MP4、映像が遅れて始まる MP4、映像が短い / 音声が短い / 音声が遅れて始まる WebM。
    const recordings = [
      await recordWeriftWebm({ seconds: 3, videoSeconds: 1 }),
      await recordWeriftWebm({ seconds: 3, audioSeconds: 1 }),
      await recordWeriftWebm({ seconds: 3, audioStartSeconds: 0.5 }),
    ];
    const inputs: SeekFixture["input"][] = [
      {
        buffer: await createH264Mp4({
          seconds: 1.06,
          keyframeIntervalFrames: 60,
          audioSeconds: 3,
        }),
      },
      {
        buffer: await createH264Mp4({
          seconds: 3,
          audioSeconds: 3,
          videoStartSeconds: 1,
        }),
      },
      ...recordings.map(({ path }) => ({ path })),
    ];
    try {
      for (const input of inputs) {
        const player = await createRemoteMediaPlayer(input);
        try {
          // Act / Assert: 境界の前後の位置で確かめる (checkSeeks)。
          await checkSeeks(
            player,
            [0.3, 0.5, 0.97, 0.99, 1.0, 1.04, 1.07, 1.5, 2.2],
            input,
          );
        } finally {
          player.stop();
        }
      }
    } finally {
      await Promise.all(recordings.map((media) => media.cleanup()));
    }
  });
});
