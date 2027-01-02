import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { seededRandom } from "../../../pbt/src";
import { LightweightBandwidthEstimator } from "../../src";
import {
  randomBurstPath,
  randomBurstReturnPath,
  randomRateChangePath,
} from "../pbt/bwe/generator";
import {
  disturbFeedback,
  estimateOverPath,
  LARGE_FRAME_LOSSES,
  largeFramePath,
  type PathFeedback,
  receiveFromLegacyReceiver,
  receiveOverPath,
  START_MS,
  type TwccPath,
} from "./twccReorderSimulation";

/**
 * Comparison of the lightweight estimator with the one of another revision
 * (develop) on the same sent packets and the same wire feedback. Opt-in:
 *
 *   git worktree add --detach /tmp/werift-develop develop
 *   ln -s "$PWD/../../node_modules" /tmp/werift-develop/node_modules
 *   WERIFT_DEVELOP_ROOT=/tmp/werift-develop \
 *     npx vitest run tests/media/lightweightDevelopComparison.test.ts
 *
 * `WERIFT_BWE_COMPARE_SEEDS` (default 100) is the number of seeds per group,
 * `WERIFT_BWE_COMPARE_OUT` a file for the results as Markdown.
 */
const root = process.env.WERIFT_DEVELOP_ROOT;
const seeds = Number(process.env.WERIFT_BWE_COMPARE_SEEDS ?? 100);

type Estimator = typeof LightweightBandwidthEstimator;
type Run = {
  path: TwccPath;
  feedbacks: PathFeedback[];
  /** Real rate while sending, by time from the start of the stream. */
  realBps: (offsetMs: number) => number;
  /** When the source sends again after a pause, or changes its rate. */
  resumesMs: number[];
};

/** Act: replay a run and rate what the estimator holds while sending. */
function measure(Estimator: Estimator, runs: Run[]) {
  const ratios: { ratio: number; ms: number }[] = [];
  const settleMs: number[] = [];
  let updates = 0;
  let silent = 0;
  let congested = 0;
  let maxScore = 1;
  let invalid = 0;
  for (const { path, feedbacks, realBps, resumesMs } of runs) {
    const events: { offsetMs: number; bps: number }[] = [];
    let runUpdates = 0;
    /** 同じ値の公開は通知されないので、代入を数える */
    class Counted extends Estimator {
      override get availableBitrate() {
        return super.availableBitrate;
      }
      override set availableBitrate(bps: number) {
        runUpdates++;
        super.availableBitrate = bps;
      }
    }
    const { samples } = estimateOverPath(path, feedbacks, (clock) => {
      const estimator = new Counted({ clock });
      estimator.onAvailableBitrate.subscribe((bps) => {
        events.push({ offsetMs: clock() - START_MS, bps });
        if (!(Number.isFinite(bps) && bps > 0)) invalid++;
      });
      return estimator;
    });
    updates += runUpdates;
    if (runUpdates === 0) silent++;
    const score = Math.max(...samples.map((s) => s.score!));
    maxScore = Math.max(maxScore, score);
    if (score > 1) congested++;
    const offsets = path.sendOffsetsMs!;
    let event = -1;
    // 送信中の時間だけを、送信間隔 (500ms まで) の重みで数える
    for (let i = 1; i < offsets.length; i++) {
      const [from, to] = [offsets[i - 1]!, offsets[i]!];
      while (events[event + 1] && events[event + 1]!.offsetMs <= from) event++;
      if (event < 0 || to - from > 500 || to === from) continue;
      ratios.push({ ratio: events[event]!.bps / realBps(from), ms: to - from });
    }
    for (const resumeMs of resumesMs) {
      const settled = events.findIndex(
        ({ offsetMs, bps }) =>
          offsetMs > resumeMs &&
          bps > realBps(resumeMs) * 0.7 &&
          bps < realBps(resumeMs) * 1.5,
      );
      settleMs.push(
        settled < 0 ? Infinity : events[settled]!.offsetMs - resumeMs,
      );
    }
  }
  ratios.sort((a, b) => a.ratio - b.ratio);
  const totalMs = ratios.reduce((sum, r) => sum + r.ms, 0);
  const share = (hit: (ratio: number) => boolean) =>
    ratios.filter((r) => hit(r.ratio)).reduce((sum, r) => sum + r.ms, 0) /
    totalMs;
  let half = totalMs / 2;
  const median = ratios.find((r) => (half -= r.ms) <= 0)!.ratio;
  settleMs.sort((a, b) => a - b);
  return {
    min: ratios[0]!.ratio,
    median,
    max: ratios.at(-1)!.ratio,
    below: share((r) => r < 0.5),
    above: share((r) => r > 2),
    updates,
    silent,
    settle: settleMs[Math.floor(settleMs.length / 2)],
    settleMax: settleMs.at(-1),
    congested,
    maxScore,
    invalid,
  };
}

/** Arrange: frames sent at once every `1000 / fps` ms, one lost feedback. */
function lostReportRun(fps: number, perFrame: number, lost: number): Run {
  const path = largeFramePath(fps, perFrame);
  return {
    path,
    feedbacks: disturbFeedback(receiveOverPath(path), (n) => ({
      lost: n === lost,
    })),
    realBps: () => fps * perFrame * 8_000,
    resumesMs: [],
  };
}

/** Arrange: a generated video stream, received by this or a legacy receiver. */
function burstRun(seed: number, pauses: boolean, legacy: boolean): Run {
  const rng = seededRandom(seed);
  const path = randomBurstPath(rng, {
    maxLateRate: 0.05,
    maxLossRate: 0.05,
    pauses,
  });
  const offsets = path.sendOffsetsMs!;
  const received = legacy
    ? receiveFromLegacyReceiver(path)
    : receiveOverPath(path);
  const bps = (path.packets[0]!.sizeBytes * 8_000) / path.intervalMs;
  return {
    path,
    feedbacks: disturbFeedback(received, randomBurstReturnPath(rng)),
    realBps: () => bps,
    resumesMs: offsets.filter((ms, i) => i > 0 && ms - offsets[i - 1]! > 500),
  };
}

/** Arrange: evenly spaced packets with a share of the feedback lost. */
function steadyRun(seed: number, pps: number, lossRate: number): Run {
  const rng = seededRandom(seed);
  const sendOffsetsMs = Array.from({ length: pps * 20 }, (_, i) =>
    Math.floor((i * 1_000) / pps),
  );
  const path: TwccPath = {
    firstSeq: 1,
    intervalMs: 1_000 / pps,
    sendOffsetsMs,
    linkBps: 50_000_000,
    baseDelayMs: 20,
    flushPhaseMs: rng.between(0, 100),
    packets: sendOffsetsMs.map(() => ({ sizeBytes: 1_000 })),
  };
  return {
    path,
    feedbacks: disturbFeedback(receiveOverPath(path), () => ({
      lost: rng.chance(lossRate),
    })),
    realBps: () => pps * 8_000,
    resumesMs: [],
  };
}

/** Arrange: a stream that changes its rate, also after a pause. */
function rateChangeRun(seed: number, pauseMs: number): Run {
  const rng = seededRandom(seed);
  const change = randomRateChangePath(rng, pauseMs);
  return {
    path: change.path,
    feedbacks: disturbFeedback(
      receiveOverPath(change.path),
      randomBurstReturnPath(rng),
    ),
    realBps: (ms) =>
      ms < change.changeAtMs ? change.beforeBps : change.afterBps,
    resumesMs: [change.changeAtMs],
  };
}

/** Arrange: large frames with a share of the feedback lost over 6 seconds. */
function largeFrameRun(
  seed: number,
  fps: number,
  perFrame: number,
  lossRate: number,
): Run {
  const rng = seededRandom(seed);
  const path = largeFramePath(fps, perFrame);
  return {
    path,
    feedbacks: disturbFeedback(receiveOverPath(path), () => ({
      lost: rng.chance(lossRate),
    })),
    realBps: () => fps * perFrame * 8_000,
    resumesMs: [],
  };
}

const each = (run: (seed: number) => Run) =>
  Array.from({ length: seeds }, (_, i) => run(i + 1));
const GROUPS: [name: string, runs: () => Run[]][] = [
  ["5 fps × 200、報告 380 を損失", () => [lostReportRun(5, 200, 380)]],
  ["10 fps × 100、報告 400 を損失", () => [lostReportRun(10, 100, 400)]],
  ...LARGE_FRAME_LOSSES.map(([fps, perFrame, loss]): [string, () => Run[]] => [
    `${fps} fps × ${perFrame}、feedback 損失 ${loss * 100}%`,
    () => each((s) => largeFrameRun(s, fps, perFrame, loss)).slice(0, 60),
  ]),
  ["映像 (生成)", () => each((s) => burstRun(s, false, false))],
  ["映像・停止あり (生成)", () => each((s) => burstRun(s, true, false))],
  ["映像・旧受信側 (生成)", () => each((s) => burstRun(s, false, true))],
  ["レート変化 (生成)", () => each((s) => rateChangeRun(s, 0))],
  ["2 秒停止してレート変化 (生成)", () => each((s) => rateChangeRun(s, 2_000))],
  ...[50, 200, 1_000].flatMap((pps) =>
    [0.05, 0.2, 0.5].map((loss): [string, () => Run[]] => [
      `等間隔 ${pps} pps、feedback 損失 ${loss * 100}%`,
      () => each((s) => steadyRun(s, pps, loss)).slice(0, 20),
    ]),
  ),
];

describe.skipIf(!root)("lightweight の develop との比較", () => {
  const rows = [
    `seed 1〜${seeds} (等間隔は 1〜20)。比は送信中の実レートに対する保持値、時間は割合、追従は 0.7〜1.5 倍に入るまで。`,
    "",
    "| 条件 | 版 | 最小 | 中央 | 最大 | <0.5 の時間 | >2 の時間 | 公開数 (公開なしの run) | 追従 中央/最大 ms | score>1 の run (最大) |",
    "|---|---|---|---|---|---|---|---|---|---|",
  ];
  test.each(GROUPS)("%s", { timeout: 600_000 }, async (name, createRuns) => {
    // Arrange: 比較する版の推定器と、同じ送信履歴・同じ wire feedback 列
    const develop = (
      await import(
        pathToFileURL(
          join(
            root!,
            "packages/webrtc/src/media/sender/estimators/lightweightBwe.ts",
          ),
        ).href
      )
    ).LightweightBandwidthEstimator as Estimator;
    const runs = createRuns();

    // Act: 両方の推定器に再生する
    const results = {
      develop: measure(develop, runs),
      this: measure(LightweightBandwidthEstimator, runs),
    };
    for (const [version, r] of Object.entries(results)) {
      const percent = (v: number) => `${(v * 100).toFixed(2)}%`;
      const ms = (v?: number) => (v === undefined ? "-" : v.toFixed(0));
      rows.push(
        `| ${name} | ${version} | ${r.min.toFixed(2)} | ${r.median.toFixed(2)} | ${r.max.toFixed(2)} | ${percent(r.below)} | ${percent(r.above)} | ${r.updates} (${r.silent}) | ${ms(r.settle)} / ${ms(r.settleMax)} | ${r.congested} (${r.maxScore}) |`,
      );
    }
    const out = process.env.WERIFT_BWE_COMPARE_OUT;
    if (out) {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, `${rows.join("\n")}\n`);
    }

    // Assert: 通知は有限な正の値で、実レートの半分未満の時間が develop より増えない
    expect(results.this.invalid).toBe(0);
    expect(results.this.below).toBeLessThanOrEqual(
      results.develop.below + 0.01,
    );
  });
});
