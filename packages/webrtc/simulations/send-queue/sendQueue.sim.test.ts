/**
 * GCC 送信キューのシミュレーション（CI 対象外）。
 *
 * 狭帯域・容量の急減・大きいキーフレームで、エンコーダが推定値
 * (`onAvailableBitrate`) に従う場合と、送信キューの滞留も見た目標値
 * (`onTargetBitrate`) に従う場合を、同じシードで比べる。実時間で動くので、負荷の
 * 低いホストで測る（結果の行にイベントループの遅れが出る。大きければ測り直す）。
 *
 * `SEND_QUEUE_SIM_SEEDS` はシード数（既定 12）。結果の表は標準出力に出る
 * （成功した試行の分も見るには `--reporter=default`）。
 */
import { monitorEventLoopDelay } from "node:perf_hooks";
import { describe, expect, test } from "vitest";
import {
  GccBandwidthEstimator,
  type RTCRtpSender,
  RtpHeader,
  RtpPacket,
} from "../../src";
import { createTwccPeerPair, sleep } from "../helpers/peerHarness";
import { startFrameSource, summarizeRtp } from "../helpers/rtpRecorder";

const seedCount = Number(process.env.SEND_QUEUE_SIM_SEEDS ?? 12);
const SEEDS_AT_ONCE = 4;
/** 推定が落ち着くまで計測しない時間と、計測する時間。 */
const WARMUP_MS = 2000;
const MEASURE_MS = 8000;
/** エンコーダが出せる最低のビットレート。 */
const ENCODER_MIN_BPS = 100_000;

type Line = {
  name: string;
  capacityBps: number;
  /** 計測を始めるときの容量。 */
  dropsToBps?: number;
  maxQueueBytes: number;
  /** エンコーダの上限。`fixed` なら推定にも目標にも従わない。 */
  sendBps: number;
  fixed?: boolean;
  keyFrame?: { everyMs: number; bytes: number };
  startBitrateBps: number;
};

const narrow = {
  capacityBps: 300_000,
  maxQueueBytes: 12_000,
  sendBps: 330_000,
  startBitrateBps: 300_000,
};
const lines: Line[] = [
  {
    name: "300 kbps・10 kB キーフレーム",
    ...narrow,
    keyFrame: { everyMs: 2000, bytes: 10_000 },
  },
  {
    name: "300 kbps・30 kB キーフレーム",
    ...narrow,
    keyFrame: { everyMs: 2000, bytes: 30_000 },
  },
  {
    name: "300 kbps・30 kB キーフレーム (4 秒ごと)",
    ...narrow,
    keyFrame: { everyMs: 4000, bytes: 30_000 },
  },
  { name: "300 kbps に固定 330 kbps", ...narrow, fixed: true },
  {
    name: "1.5 Mbps → 400 kbps に急減",
    capacityBps: 1_500_000,
    dropsToBps: 400_000,
    maxQueueBytes: 40_000,
    sendBps: 1_200_000,
    startBitrateBps: 1_200_000,
  },
  {
    name: "余裕あり 4 Mbps に 1 Mbps・60 kB キーフレーム",
    capacityBps: 4_000_000,
    maxQueueBytes: 100_000,
    sendBps: 1_000_000,
    keyFrame: { everyMs: 2000, bytes: 60_000 },
    startBitrateBps: 2_000_000,
  },
];

type Follow = "推定値" | "目標値";
const follows: Record<
  Follow,
  (sender: RTCRtpSender, estimator: GccBandwidthEstimator) => number
> = {
  推定値: (_, estimator) => estimator.availableBitrate,
  目標値: (sender) => sender.targetBitrate,
};

const mean = (values: number[]) =>
  values.reduce((sum, v) => sum + v, 0) / values.length;

async function measure(line: Line, follow: Follow, seed: number) {
  const estimator = new GccBandwidthEstimator(line.startBitrateBps);
  const pair = await createTwccPeerPair(estimator, {
    capacityBps: line.capacityBps,
    baseDelayMs: 40,
    maxQueueBytes: line.maxQueueBytes,
    loss: { seed, randomRate: 0.01 },
  });
  const source = startFrameSource(
    pair.track,
    () =>
      line.fixed
        ? line.sendBps
        : Math.min(
            line.sendBps,
            Math.max(ENCODER_MIN_BPS, follows[follow](pair.sender, estimator)),
          ),
    {
      createPacket: ({ payload, ...header }) =>
        new RtpPacket(new RtpHeader({ ...header, payloadType: 96 }), payload),
      keyFrame: line.keyFrame,
    },
  );
  const estimates: number[] = [];
  try {
    await sleep(WARMUP_MS);
    if (line.dropsToBps) pair.link.setCapacity(line.dropsToBps);
    const from = performance.now();
    const firstIndex = source.writtenAtMs.length;
    while (performance.now() - from < MEASURE_MS) {
      await sleep(50);
      estimates.push(estimator.availableBitrate / 1000);
    }
    const to = performance.now();
    source.stop();
    const sourceKbps =
      ((source.writtenAtMs.length - firstIndex) * 8000) / (to - from);
    // 待っている分と、最後に失われた分の再送の配送を待つ
    await sleep(2500);
    return {
      seed,
      sourceKbps,
      estimateKbps: mean(estimates),
      ...summarizeRtp(pair.records, source, {
        fromMs: from,
        toMs: to,
        firstIndex,
        deadlineMs: 500,
      }),
      overflow: pair.link.stats("a2b").dropped,
    };
  } finally {
    source.stop();
    await pair.close();
  }
}

type Result = Awaited<ReturnType<typeof measure>>;

describe("simulations/send-queue", () => {
  test.each(lines)(
    "$name",
    async (line) => {
      // Arrange / Act: 2 つの従い方を同じシードで同時に走らせる (負荷をそろえる)
      const names = (Object.keys(follows) as Follow[]).slice(
        0,
        line.fixed ? 1 : 2,
      );
      const results = names.map((): Result[] => []);
      const seeds = Array.from({ length: seedCount }, (_, i) => i + 1);
      const lag = monitorEventLoopDelay({ resolution: 5 });
      lag.enable();
      for (let i = 0; i < seeds.length; i += SEEDS_AT_ONCE) {
        await Promise.all(
          names.flatMap((name, n) =>
            seeds.slice(i, i + SEEDS_AT_ONCE).map(async (seed) => {
              results[n].push(await measure(line, name, seed));
            }),
          ),
        );
      }
      lag.disable();
      const percent = (v: number) => `${(v * 100).toFixed(1)}%`;
      console.log(
        [
          `[${line.name} / seeds 1..${seedCount} / イベントループの遅れ p99 ${(lag.percentile(99) / 1e6).toFixed(0)} ms]`,
          "| 従う値 | 生成 kbps | 推定 kbps | 送出遅延 p50/p95/最大 ms | 欠落 | 溢れ | 未送出 media | 復号可 200ms 内 | 500ms 内 | 1000ms 内 |",
          "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
          ...names.map((name, n) => {
            const avg = (key: keyof Result) =>
              mean(results[n].map((r) => r[key]));
            return `| ${line.fixed ? "固定" : name} | ${avg("sourceKbps").toFixed(0)} | ${avg("estimateKbps").toFixed(0)} | ${avg("delayP50").toFixed(0)} / ${avg("delayP95").toFixed(0)} / ${avg("delayMax").toFixed(0)} | ${avg("lost").toFixed(1)} | ${avg("overflow").toFixed(1)} | ${avg("mediaNotSent").toFixed(1)} | ${percent(avg("framesIn200Ms"))} | ${percent(avg("framesInTime"))} | ${percent(avg("framesIn1000Ms"))} |`;
          }),
        ].join("\n"),
      );

      // Assert: どの条件でも、送信側ではメディアを 1 個も捨てない
      for (const { mediaNotSent } of results.flat()) {
        expect(mediaNotSent).toBe(0);
      }
      // Assert: 平均の待ちの上限 (2 秒) を大きく超えて待つパケットはない
      for (const { delayMax } of results.flat()) {
        expect(delayMax).toBeLessThan(2500);
      }
    },
    Math.ceil(seedCount / SEEDS_AT_ONCE) * 20_000,
  );
});
