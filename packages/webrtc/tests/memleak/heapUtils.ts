/**
 * ヒープ計測・スナップショット取得・GC 強制・サンプリングの共通ユーティリティ。
 * memleak 試験の Arrange 用ヘルパは本ファイルに集約する。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { memoryUsage } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import {
  getHeapSpaceStatistics,
  getHeapStatistics,
  type HeapSpaceInfo,
  setFlagsFromString,
  writeHeapSnapshot,
} from "node:v8";
import { runInNewContext } from "node:vm";

/** 1 サイクル終了時のメモリサンプル */
export type MemorySample = {
  cycle: number;
  wallMs: number;
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
  heapSizeLimit: number;
  totalHeapSize: number;
  usedHeapSize: number;
  activeTimerHandles: number;
  /**
   * Used size of the V8 heap spaces outside `CODE_HEAP_SPACES` (what the heap
   * retains as objects). Undefined when none of `CODE_HEAP_SPACES` is among
   * the spaces V8 reports, so a verdict on it cannot be made
   * (`detectLeak` / `detectTailGrowth` throw).
   */
  retainedHeapUsed?: number;
  /** Used size of `CODE_HEAP_SPACES` (compiled code and its metadata); undefined as `retainedHeapUsed`. */
  codeHeapUsed?: number;
  snapshotPath?: string;
};

/** A heap metric of `MemorySample` a verdict can judge. */
export type HeapMetric = "heapUsed" | "retainedHeapUsed" | "codeHeapUsed";

/**
 * The V8 heap spaces that hold compiled code and its metadata (machine code
 * of Sparkplug / Maglev / TurboFan, bytecode and the trusted objects that
 * describe it). Their size grows while V8 tiers up the functions a long run
 * keeps calling, and shrinks only when V8 flushes code, so it is judged apart
 * from the objects the heap retains (`splitHeapSpaces`).
 */
export const CODE_HEAP_SPACES: readonly string[] = [
  "code_space",
  "code_large_object_space",
  "trusted_space",
  "trusted_large_object_space",
];

/**
 * Used bytes of `spaces` split into `CODE_HEAP_SPACES` (`codeHeapUsed`) and
 * the rest (`retainedHeapUsed`). Undefined when none of `CODE_HEAP_SPACES` is
 * among `spaces` (another V8 named them differently): the split would count
 * code as retained heap, so it is not made.
 */
export function splitHeapSpaces(
  spaces: readonly Pick<HeapSpaceInfo, "space_name" | "space_used_size">[],
): { retainedHeapUsed: number; codeHeapUsed: number } | undefined {
  let retainedHeapUsed = 0;
  let codeHeapUsed = 0;
  let found = false;
  for (const { space_name, space_used_size } of spaces) {
    if (CODE_HEAP_SPACES.includes(space_name)) {
      found = true;
      codeHeapUsed += space_used_size;
    } else {
      retainedHeapUsed += space_used_size;
    }
  }
  return found ? { retainedHeapUsed, codeHeapUsed } : undefined;
}

/** The values of `metric` of `samples`; throws when one has none (the verdict cannot be made). */
function metricValues(samples: MemorySample[], metric: HeapMetric) {
  return samples.map((s) => {
    const value = s[metric];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(
        `cannot judge ${metric}: the sample of cycle ${s.cycle} has none (none of the V8 heap spaces ${CODE_HEAP_SPACES.join(", ")} was found)`,
      );
    }
    return value;
  });
}

export type LeakVerdict = {
  leaked: boolean;
  reason?: string;
  slopeBytesPerCycle: number;
  rSquared: number;
  baselineMedian: number;
  finalMedian: number;
  marginBytes: number;
  thresholdSlope: number;
  samplesUsed: number;
};

export type MemleakEnv = {
  iterations: number;
  snapshotInterval: number;
  warmup: number;
  targetHours: number;
  slopeThresholdBytes: number;
  marginRatio: number;
  analyzeMode: "on-fail" | "always" | "never";
  artifactsDir: string;
  mediaFrames?: number;
  dcMessages?: number;
  connCycles?: number;
  /** renegotiation シナリオの周期数 */
  renegotiationCycles?: number;
  /** 合成リーク検証用: サイクルごとに保持する Buffer サイズ (bytes) */
  injectLeakBytes: number;
};

export function readMemleakEnv(
  overrides: Partial<MemleakEnv> = {},
): MemleakEnv {
  const num = (key: string, fallback: number) => {
    const raw = process.env[key];
    if (raw == null || raw === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  };

  const analyzeRaw = (process.env.MEMLEAK_ANALYZE ?? "on-fail").toLowerCase();
  const analyzeMode: MemleakEnv["analyzeMode"] =
    analyzeRaw === "always" ||
    analyzeRaw === "never" ||
    analyzeRaw === "on-fail"
      ? analyzeRaw
      : "on-fail";

  const artifactsDir =
    process.env.MEMLEAK_ARTIFACTS_DIR ??
    join(process.cwd(), "artifacts", "memleak");

  const base: MemleakEnv = {
    iterations: Math.max(1, Math.floor(num("MEMLEAK_ITERATIONS", 50))),
    snapshotInterval: Math.max(
      1,
      Math.floor(num("MEMLEAK_SNAPSHOT_INTERVAL", 10)),
    ),
    warmup: Math.max(0, Math.floor(num("MEMLEAK_WARMUP", 10))),
    targetHours: Math.max(0, num("MEMLEAK_TARGET_HOURS", 1)),
    // 既定は GC ゆらぎを踏まえて余裕を持たせる（64KiB は短サイクルで誤検知しやすい）
    slopeThresholdBytes: num("MEMLEAK_SLOPE_THRESHOLD", 256 * 1024),
    marginRatio: num("MEMLEAK_MARGIN_RATIO", 0.3),
    analyzeMode,
    artifactsDir,
    injectLeakBytes: Math.max(
      0,
      Math.floor(num("MEMLEAK_INJECT_LEAK_BYTES", 0)),
    ),
  };

  if (process.env.MEMLEAK_MEDIA_FRAMES) {
    base.mediaFrames = Math.max(0, Math.floor(num("MEMLEAK_MEDIA_FRAMES", 0)));
  }
  if (process.env.MEMLEAK_DC_MESSAGES) {
    base.dcMessages = Math.max(0, Math.floor(num("MEMLEAK_DC_MESSAGES", 0)));
  }
  if (process.env.MEMLEAK_RENEGOTIATION_CYCLES) {
    base.renegotiationCycles = Math.max(
      1,
      Math.floor(num("MEMLEAK_RENEGOTIATION_CYCLES", 1)),
    );
  }
  if (process.env.MEMLEAK_CONN_CYCLES) {
    base.connCycles = Math.max(1, Math.floor(num("MEMLEAK_CONN_CYCLES", 1)));
  }

  return { ...base, ...overrides };
}

let cachedGc: (() => void) | undefined;

/**
 * V8 の `gc()`。`--expose-gc` なら `globalThis.gc`、なければ実行時にフラグを立てて
 * 取り出す (既定の vitest 設定は `execArgv` を渡さない。leak property と共有)。
 */
export function gcFunction() {
  if (cachedGc) return cachedGc;
  const exposed = (globalThis as typeof globalThis & { gc?: () => void }).gc;
  if (typeof exposed === "function") {
    cachedGc = exposed;
  } else {
    setFlagsFromString("--expose-gc");
    cachedGc = runInNewContext("gc") as () => void;
  }
  return cachedGc;
}

/** 強制 GC + 非同期クリーンアップの 1 巡待ち */
export async function forceGcAndSettle(settleMs = 20): Promise<void> {
  const gc = gcFunction();
  gc();
  // 2 回目で最終化待ちオブジェクトも回収しやすくする
  gc();
  await delay(settleMs);
  // イベントループ上の microtask / nextTick を消化
  await new Promise<void>((r) => setImmediate(r));
}

export function countActiveTimerHandles(): number {
  const handles = (
    process as NodeJS.Process & {
      _getActiveHandles?: () => unknown[];
    }
  )._getActiveHandles?.();
  if (!handles) return -1;
  return handles.filter((handle) => {
    const name = (handle as { constructor?: { name?: string } })?.constructor
      ?.name;
    return name === "Timeout" || name === "Immediate";
  }).length;
}

export function sampleMemory(cycle: number, wallMs: number): MemorySample {
  const mu = memoryUsage();
  const hs = getHeapStatistics();
  return {
    cycle,
    wallMs,
    rss: mu.rss,
    heapTotal: mu.heapTotal,
    heapUsed: mu.heapUsed,
    external: mu.external,
    arrayBuffers: mu.arrayBuffers,
    heapSizeLimit: hs.heap_size_limit,
    totalHeapSize: hs.total_heap_size,
    usedHeapSize: hs.used_heap_size,
    activeTimerHandles: countActiveTimerHandles(),
    ...splitHeapSpaces(getHeapSpaceStatistics()),
  };
}

export function ensureArtifactsDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function takeHeapSnapshot(
  artifactsDir: string,
  scenarioId: string,
  cycle: number,
  tag = "cycle",
): string {
  ensureArtifactsDir(artifactsDir);
  const fileName = `${scenarioId}-${tag}-${String(cycle).padStart(4, "0")}.heapsnapshot`;
  const path = join(artifactsDir, fileName);
  return writeHeapSnapshot(path);
}

export function shouldTakeSnapshot(
  cycle: number,
  iterations: number,
  interval: number,
  force: boolean,
): boolean {
  if (force) return true;
  if (cycle === 0 || cycle === iterations - 1) return true;
  return (cycle + 1) % interval === 0;
}

/** 単純線形回帰: y ≈ a + b*x の傾き b と決定係数 R² を返す */
export function linearRegression(
  xs: number[],
  ys: number[],
): { slope: number; intercept: number; rSquared: number } {
  const n = xs.length;
  if (n < 2) return { slope: 0, intercept: ys[0] ?? 0, rSquared: 0 };
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
    sumXY += xs[i] * ys[i];
    sumXX += xs[i] * xs[i];
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) {
    return { slope: 0, intercept: sumY / n, rSquared: 0 };
  }
  const slope = (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;

  const meanY = sumY / n;
  let ssTot = 0;
  let ssRes = 0;
  for (let i = 0; i < n; i++) {
    const fitted = intercept + slope * xs[i];
    ssTot += (ys[i] - meanY) ** 2;
    ssRes += (ys[i] - fitted) ** 2;
  }
  const rSquared = ssTot === 0 ? 0 : 1 - ssRes / ssTot;
  return { slope, intercept, rSquared };
}

/** 単純線形回帰の傾きのみ（ユニットテスト互換） */
export function linearRegressionSlope(xs: number[], ys: number[]): number {
  return linearRegression(xs, ys).slope;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return sorted[mid];
}

/** 移動中央値（窓幅 window、両端は利用可能データのみ） */
export function movingMedian(values: number[], window = 5): number[] {
  const half = Math.floor(window / 2);
  return values.map((_, i) => {
    const start = Math.max(0, i - half);
    const end = Math.min(values.length, i + half + 1);
    return median(values.slice(start, end));
  });
}

/**
 * ウォームアップ後の heapUsed (`options.metric` で別の指標を指定できる) のトレンドからリークを判定する。
 * - 線形回帰の傾きが thresholdSlope を超え、かつ R² が十分高い（一貫した増加）
 * - または最終中央値が ベースライン中央値 * (1 + marginRatio) を超える
 *
 * 短サイクルでの GC ゆらぎによる誤検知を抑えるため、傾き判定には
 * 最小サンプル数と R² 閾値を要求する。
 */
export function detectLeak(
  samples: MemorySample[],
  options: {
    warmup: number;
    slopeThresholdBytes: number;
    marginRatio: number;
    minSamplesForSlope?: number;
    minRSquared?: number;
    /** 判定する指標 (既定: heapUsed)。値のないサンプルがあれば判定できないので throw する。 */
    metric?: HeapMetric;
  },
): LeakVerdict {
  const minSamplesForSlope = options.minSamplesForSlope ?? 8;
  const minRSquared = options.minRSquared ?? 0.6;

  const afterWarmup = samples.filter((s) => s.cycle >= options.warmup);
  if (afterWarmup.length < 3) {
    return {
      leaked: false,
      reason: "insufficient samples after warmup",
      slopeBytesPerCycle: 0,
      rSquared: 0,
      baselineMedian: 0,
      finalMedian: 0,
      marginBytes: 0,
      thresholdSlope: options.slopeThresholdBytes,
      samplesUsed: afterWarmup.length,
    };
  }

  const smoothed = movingMedian(
    metricValues(afterWarmup, options.metric ?? "heapUsed"),
    5,
  );
  const xs = afterWarmup.map((s) => s.cycle);
  const { slope, rSquared } = linearRegression(xs, smoothed);

  // ベースラインと最終を重ならない窓で取り、短系列で同一中央値になる誤判定を避ける
  const windowSize = Math.min(5, Math.max(1, Math.floor(smoothed.length / 2)));
  const baselineWindow = smoothed.slice(0, windowSize);
  const finalWindow = smoothed.slice(smoothed.length - windowSize);
  const baselineMedian = median(baselineWindow);
  const finalMedian = median(finalWindow);
  const marginBytes = baselineMedian * options.marginRatio;

  const slopeLeak =
    afterWarmup.length >= minSamplesForSlope &&
    rSquared >= minRSquared &&
    slope > options.slopeThresholdBytes;
  const marginLeak = finalMedian > baselineMedian + marginBytes;

  let reason: string | undefined;
  if (slopeLeak && marginLeak) {
    reason = `slope ${formatBytes(slope)}/cycle (R²=${rSquared.toFixed(2)}) exceeds ${formatBytes(options.slopeThresholdBytes)}/cycle and final median ${formatBytes(finalMedian)} exceeds baseline ${formatBytes(baselineMedian)} + margin ${formatBytes(marginBytes)}`;
  } else if (slopeLeak) {
    reason = `slope ${formatBytes(slope)}/cycle (R²=${rSquared.toFixed(2)}) exceeds ${formatBytes(options.slopeThresholdBytes)}/cycle`;
  } else if (marginLeak) {
    reason = `final median ${formatBytes(finalMedian)} exceeds baseline ${formatBytes(baselineMedian)} + margin ${formatBytes(marginBytes)}`;
  }

  return {
    leaked: slopeLeak || marginLeak,
    reason,
    slopeBytesPerCycle: slope,
    rSquared,
    baselineMedian,
    finalMedian,
    marginBytes,
    thresholdSlope: options.slopeThresholdBytes,
    samplesUsed: afterWarmup.length,
  };
}

export type TailGrowthVerdict = {
  grew: boolean;
  reason?: string;
  slopeBytesPerCycle: number;
  thresholdSlope: number;
  samplesUsed: number;
};

/**
 * `metric` の後半 1/3 のサンプルの傾きが閾値を超えるかを判定する (leak property P3 の
 * (b) codeHeapUsed と (c) heapUsed)。V8 の最適化コンパイルの立ち上がりは周期を重ねるほど
 * 小さくなり後半には落ち着くが、毎周期のリーク (保持するオブジェクトでも、`new Function`・
 * 動的な正規表現のように新しく作るコードでも) は後半も同じ速さで増え続ける。
 * 平滑化は detectLeak と同じ移動中央値 (窓 5)。R² は要求しない (傾きだけで判定する)。
 * 後半のサンプルが `minSamples` (既定 8) 未満のとき、または値のないサンプルがあるときは
 * 判定できないので throw する。
 */
export function detectTailGrowth(
  samples: MemorySample[],
  options: {
    metric: HeapMetric;
    slopeThresholdBytes: number;
    minSamples?: number;
  },
): TailGrowthVerdict {
  const minSamples = options.minSamples ?? 8;
  const tail = samples.slice(samples.length - Math.floor(samples.length / 3));
  if (tail.length < minSamples) {
    throw new Error(
      `cannot judge ${options.metric}: ${tail.length} samples in the last third of ${samples.length}, at least ${minSamples} needed`,
    );
  }
  const smoothed = movingMedian(metricValues(tail, options.metric), 5);
  const { slope } = linearRegression(
    tail.map((s) => s.cycle),
    smoothed,
  );
  const grew = slope > options.slopeThresholdBytes;
  return {
    grew,
    reason: grew
      ? `grew ${formatBytes(slope)}/cycle over the last ${tail.length} cycles, more than ${formatBytes(options.slopeThresholdBytes)}/cycle`
      : undefined,
    slopeBytesPerCycle: slope,
    thresholdSlope: options.slopeThresholdBytes,
    samplesUsed: tail.length,
  };
}

export function formatBytes(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  if (abs >= 1024) return `${(n / 1024).toFixed(2)} KiB`;
  return `${n.toFixed(0)} B`;
}

export function formatDuration(seconds: number): string {
  if (seconds >= 3600) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return `${h}h ${m}m ${s}s`;
  }
  if (seconds >= 60) {
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}m ${s}s`;
  }
  return `${seconds.toFixed(2)}s`;
}

/**
 * 合成リーク保持用（検証シナリオ専用）。
 * Node Buffer は external/arrayBuffers 側に載り heapUsed に出にくいため、
 * 名前付きクラスのインスタンスを V8 ヒープ上に保持して heapUsed を増やす。
 * スナップショット解析でもコンストラクタ名で追跡できるようにする。
 *
 * 同一内容の巨大文字列は V8 が共有（intern）し heapUsed が増えないため、
 * プレフィックス付きのユニークな断片を複数保持する。
 */
export class MemleakSyntheticChunk {
  readonly pieces: string[];
  constructor(seq: number, byteSize: number) {
    const pieceChars = 256;
    const count = Math.max(1, Math.ceil(byteSize / (pieceChars * 2)));
    this.pieces = Array.from({ length: count }, (_, i) => {
      const prefix = `L${seq}_${i}_`;
      return prefix + "x".repeat(Math.max(0, pieceChars - prefix.length));
    });
  }
}

const injectedLeakHold: MemleakSyntheticChunk[] = [];

export function injectSyntheticLeak(bytes: number): void {
  if (bytes <= 0) return;
  injectedLeakHold.push(
    new MemleakSyntheticChunk(injectedLeakHold.length, bytes),
  );
}

export function clearSyntheticLeak(): void {
  injectedLeakHold.length = 0;
}

export function hasGcExposed(): boolean {
  return (
    typeof (globalThis as typeof globalThis & { gc?: () => void }).gc ===
    "function"
  );
}

/**
 * 判定の単体テスト用 (Arrange): `count` 個のサンプル列で、cycle `i` の各指標を
 * `metrics` の関数で与える (与えない指標は持たない。heapUsed の既定は残りの和)。
 */
export function syntheticSamples(
  count: number,
  metrics: Partial<Record<HeapMetric, (cycle: number) => number>>,
): MemorySample[] {
  return [...Array(count).keys()].map((cycle) => {
    const retainedHeapUsed = metrics.retainedHeapUsed?.(cycle);
    const codeHeapUsed = metrics.codeHeapUsed?.(cycle);
    return {
      cycle,
      heapUsed:
        metrics.heapUsed?.(cycle) ??
        (retainedHeapUsed ?? 0) + (codeHeapUsed ?? 0),
      ...(retainedHeapUsed === undefined ? {} : { retainedHeapUsed }),
      ...(codeHeapUsed === undefined ? {} : { codeHeapUsed }),
    } as MemorySample;
  });
}
