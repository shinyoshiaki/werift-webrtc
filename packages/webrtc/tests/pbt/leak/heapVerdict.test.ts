import { getHeapSpaceStatistics } from "node:v8";
import { describe, expect, test } from "vitest";
import {
  CODE_HEAP_SPACES,
  detectLeak,
  detectTailGrowth,
  sampleMemory,
  splitHeapSpaces,
  syntheticSamples,
} from "../../memleak/heapUtils";

/**
 * The verdicts of the leak property's P3 (negotiationLeakProperty.test.ts)
 * on synthetic samples: the split of the V8 heap spaces into retained heap
 * and code, verdict (a) on `retainedHeapUsed` with `detectLeak`, and
 * verdicts (b) on `codeHeapUsed` and (c) on `heapUsed` over the last third
 * of the cycles with `detectTailGrowth`, at the thresholds P3 uses.
 */
const KiB = 1024;
const MiB = 1024 * KiB;
/** The options of P3's verdict (a) for 200 cycles. */
const P3 = {
  warmup: 20,
  slopeThresholdBytes: 16 * KiB,
  marginRatio: 0.3,
} as const;

describe("P3 heap verdicts", () => {
  test("this V8 reports a code space, and a sample splits the heap", () => {
    // Act: この process の heap 領域名を取り、1 回分のサンプルを取る。
    const names = getHeapSpaceStatistics().map((s) => s.space_name);
    const sample = sampleMemory(0, 0);

    // Assert: 定数の領域名のどれかがあり、サンプルはコード領域とそれ以外に分かれる。
    expect(names.some((name) => CODE_HEAP_SPACES.includes(name))).toBe(true);
    expect(sample.codeHeapUsed).toBeGreaterThan(0);
    expect(sample.retainedHeapUsed).toBeGreaterThan(0);
  });

  test("the split counts every code space as code and the rest as retained", () => {
    // Act: コード領域 2 つとそれ以外 2 つの使用量を分ける。
    const split = splitHeapSpaces([
      { space_name: "old_space", space_used_size: 1000 },
      { space_name: "code_space", space_used_size: 30 },
      { space_name: "trusted_space", space_used_size: 20 },
      { space_name: "large_object_space", space_used_size: 500 },
    ]);

    // Assert: コード領域の和と、残りの和になる。
    expect(split).toEqual({ codeHeapUsed: 50, retainedHeapUsed: 1500 });
  });

  test("without any code space the samples cannot be judged and the verdicts throw", () => {
    // Arrange: 領域名が想定と違う V8 では分けられず、値のないサンプル列になる。
    const split = splitHeapSpaces([
      { space_name: "old_space", space_used_size: 1000 },
      { space_name: "machine_code_space", space_used_size: 30 },
    ]);
    const samples = syntheticSamples(200, { heapUsed: () => MiB });

    // Act / Assert: 分けた値を返さない。
    expect(split).toBeUndefined();
    // Act / Assert: (a) と (b) は合格とせず、判定できないとして throw する。
    expect(() =>
      detectLeak(samples, { ...P3, metric: "retainedHeapUsed" }),
    ).toThrow(/cannot judge retainedHeapUsed.*code_space/);
    expect(() =>
      detectTailGrowth(samples, {
        metric: "codeHeapUsed",
        slopeThresholdBytes: 16 * KiB,
      }),
    ).toThrow(/cannot judge codeHeapUsed/);
  });

  test("a sample missing in the middle also fails the verdict", () => {
    // Arrange: 1 つだけ値のないサンプルが混ざる。
    const samples = syntheticSamples(200, {
      retainedHeapUsed: () => MiB,
      codeHeapUsed: () => MiB,
    });
    delete samples[150].retainedHeapUsed;
    delete samples[180].codeHeapUsed;

    // Act / Assert: 値のないサンプルを飛ばさず throw する。
    expect(() =>
      detectLeak(samples, { ...P3, metric: "retainedHeapUsed" }),
    ).toThrow(/cycle 150/);
    expect(() =>
      detectTailGrowth(samples, {
        metric: "codeHeapUsed",
        slopeThresholdBytes: 16 * KiB,
      }),
    ).toThrow(/cycle 180/);
  });

  test("(a) fails on retained growth that heapUsed would fail, and ignores code growth", () => {
    // Arrange: 20 KiB/cycle で増える retained heap と、立ち上がりのコード領域。
    const warmingCode = (i: number) =>
      4 * MiB + 6 * MiB * (1 - Math.exp(-i / 60));
    const leaking = syntheticSamples(200, {
      retainedHeapUsed: (i) => 8 * MiB + i * 20 * KiB,
      codeHeapUsed: warmingCode,
    });
    const steady = syntheticSamples(200, {
      retainedHeapUsed: (i) => 8 * MiB + i * 4 * KiB,
      codeHeapUsed: warmingCode,
    });

    // Act: 同じ閾値で (a) と、heap 全体の判定をする。
    const leak = detectLeak(leaking, { ...P3, metric: "retainedHeapUsed" });
    const wholeLeak = detectLeak(leaking, P3);
    const ok = detectLeak(steady, { ...P3, metric: "retainedHeapUsed" });
    const wholeOk = detectLeak(steady, P3);

    // Assert: retained heap が増え続けると (a) も heap 全体の判定と同じく失敗する。
    expect(leak.leaked).toBe(true);
    expect(wholeLeak.leaked).toBe(true);
    // Assert: retained heap が閾値内なら、コード領域の立ち上がりで heap 全体が超えても (a) は合格する。
    expect(ok.leaked).toBe(false);
    expect(wholeOk.leaked).toBe(true);
  });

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
  ])("(b) on $name", ({ code, grew }) => {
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

  test("(b) cannot judge too few cycles", () => {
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
  ])("(a), (b) and (c) on $name", ({ retained, code, verdicts }) => {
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
});
