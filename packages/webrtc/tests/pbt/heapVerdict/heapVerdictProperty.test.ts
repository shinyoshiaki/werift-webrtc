import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  detectLeak,
  detectTailGrowth,
  syntheticSamples,
} from "../../memleak/heapUtils";

/**
 * The verdicts of the leak property's P3 (`negotiationLeakProperty.test.ts`)
 * on synthetic sample series a seed draws (cycle count, bases, linear
 * slopes, and code that grows linearly, warms up like V8's optimizing
 * compilers, or stays flat), at the thresholds P3 uses (16 KiB/cycle):
 * - H1: verdict (b) (`detectTailGrowth` on `codeHeapUsed`) fails exactly when
 *   linear code grows faster than the threshold over the last third, with
 *   the reason naming the slope and the threshold, judged on
 *   `floor(cycles / 3)` samples.
 * - H2: verdict (c) (`detectTailGrowth` on `heapUsed`) fails exactly when the
 *   retained and code slopes together exceed the threshold, so a leak split
 *   between both is caught although (a) and (b) each pass.
 * - H3: verdict (a) (`detectLeak` on `retainedHeapUsed`) does not depend on
 *   the code: the same retained series gives the same verdict whatever the
 *   code does.
 * - H4: fewer than 24 cycles (under 8 in the last third) cannot be judged:
 *   (b) throws instead of passing.
 * The series have 150–300 cycles (P3 runs 200) and slopes at least 1 KiB/cycle
 * away from the threshold: the 5-sample moving median flattens both ends of
 * the last third, so `detectTailGrowth` reads a linear slope low on short
 * series (17 KiB/cycle reads 13.2 at 24 cycles, 15.8 at 45, 16.93 at 200),
 * which this property found; P3's 200 cycles keep that under 0.5 %. H4
 * draws its own short series. The former example rows stay as `fixed:`
 * cases.
 *
 * CI runs `WERIFT_HEAP_VERDICT_SEEDS` (default 300) seeds from
 * `WERIFT_HEAP_VERDICT_SEED` (default 1). Pure, so no retry.
 */
const { cases, title, seedSelected } = propertySeeds("WERIFT_HEAP_VERDICT", {
  seeds: 300,
});

const KiB = 1024;
const MiB = 1024 * KiB;
const THRESHOLD = 16 * KiB;
/** The options of P3's verdict (a) for 200 cycles. */
const P3 = {
  warmup: 20,
  slopeThresholdBytes: THRESHOLD,
  marginRatio: 0.3,
} as const;

/** A slope in bytes/cycle in [0, 40] KiB/cycle, at least 1 KiB/cycle away from `THRESHOLD - offset`. */
function drawSlope(rng: ReturnType<typeof seededRandom>, offset = 0) {
  for (;;) {
    const slope = rng.between(0, 40) * KiB;
    if (Math.abs(slope + offset - THRESHOLD) >= KiB) return slope;
  }
}

/** A code series: linear, a JIT warm-up, or flat. */
function drawCode(rng: ReturnType<typeof seededRandom>) {
  const base = rng.between(1, 8) * MiB;
  return rng.pick([
    () => {
      const slope = rng.between(0, 40) * KiB;
      return (i: number) => base + i * slope;
    },
    () => {
      const rate = rng.between(5, 40) * KiB;
      const tau = rng.between(20, 80);
      return (i: number) => base + rate * tau * (1 - Math.exp(-i / tau));
    },
    () => () => base,
  ])();
}

const exercised = { grewB: 0, passedB: 0, splitLeak: 0 };

describe("P3 heap verdict property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "(b)(c) は後半 1/3 の傾きだけで判定し、(a) はコード領域に左右されない",
    ),
    ({ seed }) => {
      // Arrange: seed が選ぶ cycle 数、基準値、保持とコードの傾き
      const rng = seededRandom(seed);
      const cycles = rng.int(150, 301);
      const retainedBase = rng.between(4, 16) * MiB;
      const codeBase = rng.between(1, 8) * MiB;
      const codeSlope = drawSlope(rng);
      const retainedSlope = drawSlope(rng, codeSlope);
      const samples = syntheticSamples(cycles, {
        retainedHeapUsed: (i) => retainedBase + i * retainedSlope,
        codeHeapUsed: (i) => codeBase + i * codeSlope,
      });

      // Act: (b) と (c) を判定する
      const b = detectTailGrowth(samples, {
        metric: "codeHeapUsed",
        slopeThresholdBytes: THRESHOLD,
      });
      const c = detectTailGrowth(samples, {
        metric: "heapUsed",
        slopeThresholdBytes: THRESHOLD,
      });

      // Assert H1: (b) はコードの傾きが閾値を超えるときだけ失敗し、理由に傾きと閾値が出る
      expect(b.grew).toBe(codeSlope > THRESHOLD);
      expect(b.samplesUsed).toBe(Math.floor(cycles / 3));
      if (b.grew) {
        exercised.grewB++;
        expect(b.reason).toMatch(
          new RegExp(
            `^grew \\d+\\.\\d\\d KiB/cycle over the last ${b.samplesUsed} cycles, more than 16\\.00 KiB/cycle$`,
          ),
        );
      } else {
        exercised.passedB++;
        expect(b.reason).toBeUndefined();
      }
      // Assert H2: (c) は保持とコードの傾きの和が閾値を超えるときだけ失敗する
      expect(c.grew).toBe(retainedSlope + codeSlope > THRESHOLD);
      if (c.grew && retainedSlope <= THRESHOLD && codeSlope <= THRESHOLD) {
        exercised.splitLeak++;
      }

      // Act / Assert H3: 同じ保持の列なら、どんなコードの列でも (a) の判定は同じ
      {
        const retained = (i: number) => retainedBase + i * retainedSlope;
        const withCode = syntheticSamples(cycles, {
          retainedHeapUsed: retained,
          codeHeapUsed: drawCode(rng),
        });
        const flat = syntheticSamples(cycles, {
          retainedHeapUsed: retained,
          codeHeapUsed: () => codeBase,
        });
        const options = { ...P3, metric: "retainedHeapUsed" } as const;
        expect(detectLeak(withCode, options).leaked).toBe(
          detectLeak(flat, options).leaked,
        );
      }

      // Act / Assert H4: 24 cycle 未満は判定できず throw する
      const short = syntheticSamples(rng.int(1, 24), {
        retainedHeapUsed: () => retainedBase,
        codeHeapUsed: () => codeBase,
      });
      expect(() =>
        detectTailGrowth(short, {
          metric: "codeHeapUsed",
          slopeThresholdBytes: THRESHOLD,
        }),
      ).toThrow(/at least 8 needed/);
    },
  );

  test.each([
    // 後半も同じ速さで増え続けるコード (周期ごとの new Function など)。
    {
      name: "steady code growth",
      code: (i: number) => 4 * MiB + i * 20 * KiB,
      grew: true,
    },
    // 前半だけ速く後半に落ち着く最適化コンパイルの立ち上がり (前半 25、後半 8 KiB/cycle ほど)。
    {
      name: "a JIT warm-up",
      code: (i: number) => 4 * MiB + 30 * KiB * 60 * (1 - Math.exp(-i / 60)),
      grew: false,
    },
    // 一定のコード領域。
    { name: "flat code", code: () => 4 * MiB, grew: false },
  ])("fixed: (b) on $name", ({ code, grew }) => {
    // Arrange: コード領域だけを与えたサンプル列。
    const samples = syntheticSamples(200, {
      retainedHeapUsed: () => 8 * MiB,
      codeHeapUsed: code,
    });

    // Act: 後半 1/3 の傾きで判定する。
    const verdict = detectTailGrowth(samples, {
      metric: "codeHeapUsed",
      slopeThresholdBytes: 16 * KiB,
    });

    // Assert: 後半も閾値を超えて増え続けるときだけ失敗し、理由に傾きと閾値が出る。
    expect(verdict.grew).toBe(grew);
    expect(verdict.samplesUsed).toBe(66);
    if (grew) {
      expect(verdict.reason).toMatch(
        /^grew (?:19|20)\.\d\d KiB\/cycle over the last 66 cycles, more than 16\.00 KiB\/cycle$/,
      );
    } else {
      expect(verdict.reason).toBeUndefined();
    }
  });

  test("fixed: (b) cannot judge too few cycles", () => {
    // Arrange: 後半 1/3 が 8 サンプルに満たないサンプル列。
    const samples = syntheticSamples(20, {
      retainedHeapUsed: () => MiB,
      codeHeapUsed: () => MiB,
    });

    // Act / Assert: 判定できないので合格とせず throw する。
    expect(() =>
      detectTailGrowth(samples, {
        metric: "codeHeapUsed",
        slopeThresholdBytes: 16 * KiB,
      }),
    ).toThrow(/at least 8 needed/);
  });

  test.each([
    // 保持 10 KiB/cycle とコード 10 KiB/cycle に分かれたリーク: (a) と (b) は閾値内でも和は超える。
    {
      name: "a leak split between retained heap and code",
      retained: (i: number) => 8 * MiB + i * 10 * KiB,
      code: (i: number) => 4 * MiB + i * 10 * KiB,
      verdicts: { a: false, b: false, c: true },
    },
    // P3 で測った形: 保持は 4 KiB/cycle、コードは立ち上がりで前半だけ速く増える。
    {
      name: "a JIT warm-up over a steady retained heap",
      retained: (i: number) => 8 * MiB + i * 4 * KiB,
      code: (i: number) => 4 * MiB + 30 * KiB * 60 * (1 - Math.exp(-i / 60)),
      verdicts: { a: false, b: false, c: false },
    },
  ])("fixed: (a), (b) and (c) on $name", ({ retained, code, verdicts }) => {
    // Arrange: 保持とコードを与え、heapUsed はその和になるサンプル列。
    const samples = syntheticSamples(200, {
      retainedHeapUsed: retained,
      codeHeapUsed: code,
    });

    // Act: P3 と同じ 3 つの判定をする。
    const a = detectLeak(samples, { ...P3, metric: "retainedHeapUsed" });
    const tail = (metric: "codeHeapUsed" | "heapUsed") =>
      detectTailGrowth(samples, { metric, slopeThresholdBytes: 16 * KiB });

    // Assert: 分かれたリークは heap 全体の後半 (c) で見つかり、立ち上がりだけならどれも合格する。
    expect({
      a: a.leaked,
      b: tail("codeHeapUsed").grew,
      c: tail("heapUsed").grew,
    }).toEqual(verdicts);
  });

  test.skipIf(seedSelected)(
    "seeds drew failing and passing (b) and a split leak",
    () => {
      // Assert: (b) の失敗と合格、(a)(b) は合格で (c) だけ失敗する分かれたリークを調べた
      expect(exercised.grewB).toBeGreaterThan(0);
      expect(exercised.passedB).toBeGreaterThan(0);
      expect(exercised.splitLeak).toBeGreaterThan(0);
    },
  );
});
