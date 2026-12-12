import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import {
  exceedsH264Level,
  isCodecCompatible,
  isSameH264Profile,
} from "../../../src/media/codecCompatibility";
import { RTCRtpCodecParameters } from "../../../src/media/parameters";

/**
 * H264 `profile-level-id` comparison of a file played as a fixed source
 * (ticket 7cfeeb33): two values name the same profile, whatever their levels
 * and however the constraint flags spell it, exactly when libwebrtc's
 * `ParseProfileLevelId` bit patterns (written here as strings with `x`
 * wildcards, an oracle apart from the mask table of `src`) give one profile;
 * a value no pattern matches is compared as written (case-insensitively).
 * `isCodecCompatible` of two H264 codecs is that comparison plus an equal
 * `packetization-mode`. `exceedsH264Level` is true exactly when the source's
 * level comes later in RFC 6184's level order (1, 1b, 1.1, ... 6.2), whichever
 * of the two encodings of level 1b (`level_idc` 9, or 11 with
 * `constraint_set3_flag` in Baseline / Main / Extended) a value uses; a
 * malformed value never exceeds.
 *
 * CI runs `WERIFT_H264_PROFILE_LEVEL_SEEDS` (default 20) seeds from
 * `WERIFT_H264_PROFILE_LEVEL_SEED` (default 1),
 * `WERIFT_H264_PROFILE_LEVEL_STEPS` (default 200) pairs each. Pure, so no
 * retry. The fixed rows are the literal cases of the example tests this
 * property replaced.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_H264_PROFILE_LEVEL",
  { seeds: 20, steps: 200 },
);

/** libwebrtc `kProfilePatterns` (+ the High 10 / 4:2:2 / 4:4:4 werift also tells apart). */
const PROFILE_PATTERNS: readonly [number, string, string][] = [
  [0x42, "x1xx0000", "constrained-baseline"],
  [0x4d, "1xxx0000", "constrained-baseline"],
  [0x58, "11xx0000", "constrained-baseline"],
  [0x42, "x0xx0000", "baseline"],
  [0x58, "10xx0000", "baseline"],
  [0x4d, "0x0x0000", "main"],
  [0x64, "00000000", "high"],
  [0x64, "00001100", "constrained-high"],
  [0x6e, "00000000", "high-10"],
  [0x7a, "00000000", "high-422"],
  [0xf4, "00000000", "high-444"],
];

const hex = (byte: number) => byte.toString(16).padStart(2, "0");
const bits = (byte: number) => byte.toString(2).padStart(8, "0");
const matches = (pattern: string, byte: number) =>
  [...bits(byte)].every((bit, i) => pattern[i] === "x" || pattern[i] === bit);

/** The oracle's profile of a value, or the value itself when no pattern matches. */
function profileOf(value: string) {
  const lower = value.toLowerCase();
  if (!/^[0-9a-f]{6}$/.test(lower)) return `raw:${lower}`;
  const idc = Number.parseInt(lower.slice(0, 2), 16);
  const iop = Number.parseInt(lower.slice(2, 4), 16);
  const match = PROFILE_PATTERNS.find(
    ([profileIdc, pattern]) => profileIdc === idc && matches(pattern, iop),
  );
  return match?.[2] ?? `raw:${lower}`;
}

/** A `profile_iop` byte that fits `pattern` (its `x` bits drawn). */
const spell = (rng: SeededRandom, pattern: string) =>
  Number.parseInt(
    [...pattern]
      .map((bit) => (bit === "x" ? rng.pick(["0", "1"]) : bit))
      .join(""),
    2,
  );

const PROFILE_IDCS = [...new Set(PROFILE_PATTERNS.map(([idc]) => idc))];

/**
 * A profile-level-id with `profile_idc` `idc` (default: a known one, or
 * sometimes any byte) and a `profile_iop` that spells one of its patterns,
 * is one bit away from such a spelling, or is any byte; sometimes upper
 * case.
 */
function drawProfileLevelId(rng: SeededRandom, idc?: number) {
  const profileIdc =
    idc ?? (rng.chance(0.9) ? rng.pick(PROFILE_IDCS) : rng.int(0, 256));
  const patterns = PROFILE_PATTERNS.filter(([i]) => i === profileIdc);
  // A pattern's spelling, the same with one bit flipped (next to the pattern,
  // in no profile or in a neighboring one), or any byte.
  const draw = patterns.length > 0 ? rng.int(0, 3) : 2;
  const spelled = draw < 2 ? spell(rng, rng.pick(patterns)[1]) : 0;
  const iop =
    draw === 0
      ? spelled
      : draw === 1
        ? spelled ^ (1 << rng.int(0, 8))
        : rng.int(0, 256);
  const value = hex(profileIdc) + hex(iop) + hex(rng.int(0, 256));
  return rng.chance(0.2) ? value.toUpperCase() : value;
}

const h264 = (profileLevelId: string, mode: number) =>
  new RTCRtpCodecParameters({
    mimeType: "video/H264",
    clockRate: 90000,
    payloadType: 96,
    parameters: `profile-level-id=${profileLevelId};packetization-mode=${mode}`,
  });

/** RFC 6184 levels in order; `idc` of the plain encoding (1b has two). */
const LEVELS = [
  "1",
  "1b",
  "1.1",
  "1.2",
  "1.3",
  "2",
  "2.1",
  "2.2",
  "3",
  "3.1",
  "3.2",
  "4",
  "4.1",
  "4.2",
  "5",
  "5.1",
  "5.2",
  "6",
  "6.1",
  "6.2",
] as const;
const BASELINE_FAMILY = [0x42, 0x4d, 0x58];

/** A profile-level-id at `LEVELS[index]`, in a random profile and a random encoding of 1b. */
function encodeLevel(rng: SeededRandom, index: number) {
  const idc = rng.pick([...BASELINE_FAMILY, 0x64, 0x6e, 0x7a, 0xf4]);
  const baselineFamily = BASELINE_FAMILY.includes(idc);
  let iop = rng.int(0, 256) & 0xec; // reserved bits 0, constraint_set3 (0x10) decided below
  let levelIdc: number;
  if (LEVELS[index] === "1b") {
    if (baselineFamily && rng.chance(0.5)) {
      levelIdc = 11;
      iop |= 0x10;
    } else {
      levelIdc = 9;
    }
  } else {
    levelIdc = Math.round(Number(LEVELS[index]) * 10);
    // constraint_set3 with level_idc 11 means 1b in the Baseline family only.
    if (!(baselineFamily && levelIdc === 11) && rng.chance(0.5)) iop |= 0x10;
  }
  return {
    value: hex(idc) + hex(iop) + hex(levelIdc),
    oneB: LEVELS[index] === "1b" ? levelIdc : undefined,
  };
}

const exercised = {
  sameAcrossSpellings: 0,
  differentProfiles: 0,
  oneBAs9: 0,
  oneBAs11: 0,
  exceeds: 0,
  notExceeds: 0,
};

describe("H264 profile-level-id property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "profile は libwebrtc のビットパターンどおりに比べ、level は RFC 6184 の順で比べる",
    ),
    ({ seed }) => {
      const rng = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange: 2 つの profile-level-id を引く。
        const left = drawProfileLevelId(rng);
        // 半分は同じ profile_idc (別の綴りや、隣の profile・どれでもない値と比べる)。
        const right = drawProfileLevelId(
          rng,
          rng.chance(0.5) ? Number.parseInt(left.slice(0, 2), 16) : undefined,
        );
        const [leftMode, rightMode] = [rng.int(0, 2), rng.int(0, 2)];

        // Act: profile と codec の互換性を比べる。
        const same = isSameH264Profile(left, right);
        const compatible = isCodecCompatible(
          h264(left, leftMode),
          h264(right, rightMode),
        );

        // Assert: oracle の profile が同じときだけ同じ profile、codec は packetization-mode も同じときだけ互換。
        const expected = profileOf(left) === profileOf(right);
        expect(same, `${left} / ${right}`).toBe(expected);
        expect(compatible, `${left}:${leftMode} / ${right}:${rightMode}`).toBe(
          expected && leftMode === rightMode,
        );
        if (expected && left.toLowerCase() !== right.toLowerCase())
          exercised.sameAcrossSpellings++;
        if (!expected) exercised.differentProfiles++;

        // Arrange: RFC 6184 の順の 2 つの level を、ランダムな profile と 1b の符号化で作る。
        const [i, j] = [rng.int(0, LEVELS.length), rng.int(0, LEVELS.length)];
        const source = encodeLevel(rng, i);
        const negotiated = encodeLevel(rng, j);

        // Act / Assert: source の level が後ろにあるときだけ超える。
        expect(
          exceedsH264Level(source.value, negotiated.value),
          `${source.value} > ${negotiated.value}`,
        ).toBe(i > j);
        if (source.oneB === 9) exercised.oneBAs9++;
        if (source.oneB === 11) exercised.oneBAs11++;
        if (i > j) exercised.exceeds++;
        else exercised.notExceeds++;
      }
    },
  );

  test.skipIf(seedSelected)(
    "seeds exercised every spelling and level branch",
    () => {
      // Assert: 別の綴りの同じ profile・別の profile・1b の 2 つの符号化・超える / 超えないの両方を調べた。
      for (const count of Object.values(exercised))
        expect(count).toBeGreaterThan(0);
    },
  );
});

describe("H264 profile-level-id fixed cases", () => {
  test.each([
    // Constrained Baseline は 42c0 / 42e0 / 4d80 / 58c0 のどれでも、level が違っても互換。
    ["42c00d", "42e01f", true],
    ["4d8028", "42e01f", true],
    ["58c01f", "42e00a", true],
    // Baseline と Constrained Baseline、Main と High、High と Constrained High は別 profile。
    ["42001f", "42e01f", false],
    ["4d001f", "64001f", false],
    ["640028", "640c1f", false],
    // どの profile にも当たらない値は書かれたとおりに (大文字小文字は区別せず) 比べる。
    ["ff001f", "ff0028", false],
    ["ff001f", "FF001F", true],
  ] as const)("isCodecCompatible(%s, %s) is %s", (left, right, expected) => {
    // Act / Assert: packetization-mode が同じ H264 の互換性は profile だけで決まる。
    expect(isCodecCompatible(h264(left, 1), h264(right, 1))).toBe(expected);
  });

  test.each([
    // source の level が negotiated より高いときだけ true。
    ["42e028", "42e01f", true],
    ["42c00d", "42e01f", false],
    ["42e01f", "42e01f", false],
    // level 1b (Baseline 系の level_idc 11 + constraint_set3、または level_idc 9) は 1.0 と 1.1 の間。
    ["42f00b", "42e00a", true],
    ["42f00b", "42e00b", false],
    ["640009", "64000a", true],
    ["640009", "64000b", false],
    // High の level_idc 11 は constraint_set3 があっても 1.1。
    ["64100b", "64000a", true],
    // 読めない値は超えない扱い。
    ["zz", "42e01f", false],
  ] as const)(
    "exceedsH264Level(%s, %s) is %s",
    (source, negotiated, expected) => {
      // Act / Assert: level の順で比べた結果になる。
      expect(exceedsH264Level(source, negotiated)).toBe(expected);
    },
  );
});
