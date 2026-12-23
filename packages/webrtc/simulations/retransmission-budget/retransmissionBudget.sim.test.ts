/**
 * NACK 再送の予算シミュレーション（CI 対象外）。
 *
 * 通常回線（ランダム損失 / バースト損失）と狭帯域で、再送の設定を
 * GCC / lightweight の両方で比べる。実時間で動くので、負荷の低いホストで測る
 * （結果の行にイベントループの遅れが出る。大きければ測り直す）。
 *
 * `RETRANSMISSION_SIM_SEEDS` はシード数（既定は通常回線 24、狭帯域 8）。結果の表は標準出力に出る
 * （成功した試行の分も見るには `--reporter=default`）。
 */
import { monitorEventLoopDelay } from "node:perf_hooks";
import { describe, expect, test } from "vitest";
import {
  type BandwidthEstimator,
  GccBandwidthEstimator,
  LightweightBandwidthEstimator,
  RtpHeader,
  RtpPacket,
} from "../../src";
import { largestBurst } from "../../tests/media/retransmissionBudgetTestUtils";
import type { BottleneckLoss } from "../helpers/bottleneckLink";
import {
  createTwccPeerPair,
  type RetransmissionOptions,
  sleep,
} from "../helpers/peerHarness";
import { startFrameSource, summarizeRtp } from "../helpers/rtpRecorder";

/**
 * 通常回線は回復率を 1 ポイントの幅で比べる。欠落は 1 シードに約 10〜20 個なので、
 * 少ないシードでは再送自体の損失 1〜2 個で合否が変わる。
 */
const seedCount = (line: Line) =>
  Number(process.env.RETRANSMISSION_SIM_SEEDS ?? (line.narrow ? 8 : 24));
/** 同時に走らせるシード数。多いとタイマーが遅れ、GCC が遅延を輻輳とみなす。 */
const SEEDS_AT_ONCE = 2;
/** 推定が落ち着くまで計測しない時間と、計測する時間。 */
const WARMUP_MS = 2000;
const MEASURE_MS = 8000;
/** 「期限内」の回復: 最初の送信からこの時間内に再送が届く。 */
const DEADLINE_MS = 500;
const budget = {
  bitrateRatio: 0.2,
  maxBitrateBps: 300_000,
  maxPacketAgeMs: DEADLINE_MS,
};
/**
 * 合否を見る設定。werift の受信側は約 50 ms で NACK をやめるので、RTT 80 ms で
 * 間隔を RTT 1 倍にすると再送は 1 回きりになり、その再送が失われると回復しない。
 */
const JUDGED = "予算+RTT 0.5+期限";

const settings: Record<string, RetransmissionOptions> = {
  未指定: {},
  固定間隔: { retransmissionHistory: { minRetransmitIntervalMs: 50 } },
  "RTT 間隔 (1 倍)": { retransmissionHistory: { minRetransmitIntervalRtt: 1 } },
  "RTT 間隔 (0.5 倍)": {
    retransmissionHistory: { minRetransmitIntervalRtt: 0.5 },
  },
  "予算+期限 (間隔なし)": { retransmissionBudget: budget },
  "予算+RTT 1+期限": {
    retransmissionHistory: { minRetransmitIntervalRtt: 1 },
    retransmissionBudget: budget,
  },
  [JUDGED]: {
    retransmissionHistory: { minRetransmitIntervalRtt: 0.5 },
    retransmissionBudget: budget,
  },
};

type Line = {
  name: string;
  narrow: boolean;
  /** 送信元が推定に追従する (下限 120 kbps、`sendBps` を超えない)。既定は固定レート。 */
  followsEstimate?: boolean;
  capacityBps: number;
  maxQueueBytes: number;
  sendBps: number;
  startBitrateBps: number;
  loss: Omit<BottleneckLoss, "seed">;
};

const lines: Line[] = [
  {
    name: "通常・ランダム損失 1%",
    narrow: false,
    capacityBps: 4_000_000,
    maxQueueBytes: 100_000,
    sendBps: 1_000_000,
    startBitrateBps: 2_000_000,
    loss: { randomRate: 0.01 },
  },
  {
    name: "通常・バースト損失 (5 個)",
    narrow: false,
    capacityBps: 4_000_000,
    maxQueueBytes: 100_000,
    sendBps: 1_000_000,
    startBitrateBps: 2_000_000,
    loss: { burst: { startRate: 0.004, length: 5 } },
  },
  {
    // メディアだけでペーサーが埋まり続ける。再送の設定では遅延を減らせない条件
    name: "狭帯域 300 kbps に固定 330 kbps",
    narrow: true,
    capacityBps: 300_000,
    maxQueueBytes: 12_000,
    sendBps: 330_000,
    startBitrateBps: 300_000,
    loss: { randomRate: 0.01 },
  },
  {
    // メディアは容量内に収まり、再送が加わると容量を超える条件
    name: "狭帯域 300 kbps で推定に追従",
    narrow: true,
    followsEstimate: true,
    capacityBps: 300_000,
    maxQueueBytes: 12_000,
    sendBps: 330_000,
    startBitrateBps: 300_000,
    loss: { randomRate: 0.02 },
  },
];

const estimators: Record<string, (startBps: number) => BandwidthEstimator> = {
  GCC: (startBps) => new GccBandwidthEstimator(startBps),
  lightweight: () => new LightweightBandwidthEstimator(),
};

const mean = (values: number[]) =>
  values.reduce((sum, v) => sum + v, 0) / values.length;

async function measure(
  line: Line,
  estimator: BandwidthEstimator,
  options: RetransmissionOptions,
  seed: number,
) {
  const pair = await createTwccPeerPair(estimator, {
    capacityBps: line.capacityBps,
    baseDelayMs: 40,
    maxQueueBytes: line.maxQueueBytes,
    loss: { ...line.loss, seed },
    ...options,
  });
  // 上限 (bps) の履歴。書き込みごとの「上限の積分」に使う
  const limits: { atMs: number; bps: number }[] = [];
  const sampleLimit = () =>
    limits.push({
      atMs: performance.now(),
      bps: pair.sender.getRetransmissionBudgetStats().limitBps ?? Infinity,
    });
  sampleLimit();
  pair.sender.onAvailableBitrate.subscribe(sampleLimit);
  const source = startFrameSource(
    pair.track,
    () => {
      const estimate = estimator.availableBitrate;
      return line.followsEstimate && estimate > 0
        ? Math.min(line.sendBps, Math.max(120_000, estimate))
        : line.sendBps;
    },
    {
      createPacket: ({ payload, ...header }) =>
        new RtpPacket(new RtpHeader({ ...header, payloadType: 96 }), payload),
    },
  );
  try {
    await sleep(WARMUP_MS);
    const from = performance.now();
    const firstIndex = source.writtenAtMs.length;
    await sleep(MEASURE_MS);
    const to = performance.now();
    source.stop();
    // 計測区間の最後に失われた分の再送と配送を待つ
    await sleep(1500);

    const rtx = pair.records.filter((r) => r.kind === "rtx");
    let allowed = 0;
    const segments = limits.map((sample, i) => {
      if (i > 0) {
        allowed +=
          ((sample.atMs - limits[i - 1].atMs) / 8000) * limits[i - 1].bps;
      }
      return { ...sample, allowed };
    });
    const limitBytesUntil = (atMs: number) => {
      const s = segments.findLast((segment) => segment.atMs <= atMs)!;
      return s.allowed + ((atMs - s.atMs) / 8000) * s.bps;
    };
    return {
      ...summarizeRtp(pair.records, source, {
        fromMs: from,
        toMs: to,
        firstIndex,
        deadlineMs: DEADLINE_MS,
      }),
      overflow: pair.link.stats("a2b").dropped,
      /** 予算が断った再送と、期限切れの再送。 */
      refused: pair.sender.getRetransmissionBudgetStats().droppedPackets,
      expired: pair.sender.getRetransmissionBudgetStats().expiredPackets,
      /** 任意の期間の再送が上限の積分を超えた最大量 (バースト)。 */
      burst: Number.isFinite(limits[0].bps)
        ? largestBurst(
            rtx.map((r) => ({ atMs: r.writtenAtMs, bytes: r.bytes })),
            limitBytesUntil,
          )
        : undefined,
      maxCapacity: Math.max(1100, ...limits.map(({ bps }) => bps / 16)),
    };
  } finally {
    source.stop();
    await pair.close();
  }
}

type Result = Awaited<ReturnType<typeof measure>>;

describe("simulations/retransmission-budget", () => {
  for (const line of lines) {
    test.each(Object.keys(estimators))(
      `${line.name}・%s`,
      async (kind) => {
        // Arrange / Act: 全設定を同じシードで同時に走らせる (設定ごとの負荷をそろえる)
        const seeds = Array.from({ length: seedCount(line) }, (_, i) => i + 1);
        const results = new Map<string, Result[]>(
          Object.keys(settings).map((name) => [name, []]),
        );
        const lag = monitorEventLoopDelay({ resolution: 5 });
        lag.enable();
        for (let i = 0; i < seeds.length; i += SEEDS_AT_ONCE) {
          const batch = Object.entries(settings).flatMap(([name, options]) =>
            seeds.slice(i, i + SEEDS_AT_ONCE).map(async (seed) => {
              const estimator = estimators[kind](line.startBitrateBps);
              results
                .get(name)!
                .push(await measure(line, estimator, options, seed));
            }),
          );
          await Promise.all(batch);
        }
        lag.disable();

        const of = (name: string, key: keyof Result) =>
          results.get(name)!.map((r) => r[key] as number);
        /** 全シードの欠落を合わせた回復率。 */
        const rate = (name: string, key: "recovered" | "recoveredInTime") => {
          const lost = of(name, "lost").reduce((sum, v) => sum + v, 0);
          return of(name, key).reduce((sum, v) => sum + v, 0) / lost;
        };
        const percent = (v: number) => `${(v * 100).toFixed(1)}%`;
        console.log(
          [
            `[${line.name} / ${kind} / seeds 1..${seeds.length} / イベントループの遅れ p99 ${(lag.percentile(99) / 1e6).toFixed(0)} ms]`,
            "| 設定 | 再送 kB | 再送の割合 | 送出遅延 p50/p95 ms | 欠落 | 回復 500ms 内 | 回復 全体 | 未送出 media | 溢れ | 予算で破棄 | 期限切れ |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
            ...Object.keys(settings).map((name) => {
              const avg = (key: keyof Result) => mean(of(name, key));
              const inTime = percent(rate(name, "recoveredInTime"));
              const total = percent(rate(name, "recovered"));
              return `| ${name} | ${(avg("rtxBytes") / 1000).toFixed(1)} | ${percent(avg("rtxShare"))} | ${avg("delayP50").toFixed(0)} / ${avg("delayP95").toFixed(0)} | ${avg("lost").toFixed(1)} | ${inTime} | ${total} | ${avg("mediaNotSent").toFixed(1)} | ${avg("overflow").toFixed(1)} | ${avg("refused").toFixed(1)} | ${avg("expired").toFixed(1)} |`;
            }),
          ].join("\n"),
        );

        // Assert: 予算ありのどの試行・どの期間でも、再送は「上限 × 期間 + 容量」に収まる
        for (const { burst, maxCapacity } of [...results.values()].flat()) {
          if (burst === undefined) continue;
          expect(burst).toBeLessThanOrEqual(maxCapacity * 1.05);
        }
        if (!line.narrow) {
          // Assert: 通常回線では、予算ありの回復率が未指定の試行間のばらつき (下限 1 ポイント) を超えて下がらない
          const base = results
            .get("未指定")!
            .map((r) => r.recovered / Math.max(1, r.lost));
          const spread = Math.max(...base) - Math.min(...base);
          expect(rate(JUDGED, "recovered")).toBeGreaterThanOrEqual(
            rate("未指定", "recovered") - Math.max(spread, 0.01),
          );
        } else if (kind === "GCC" && line.followsEstimate) {
          // Assert: 狭帯域 + GCC で再送が容量を圧迫する条件では、新規メディアの p95 送出遅延が未指定より短い
          expect(mean(of(JUDGED, "delayP95"))).toBeLessThan(
            mean(of("未指定", "delayP95")),
          );
        }
      },
      Math.ceil(seedCount(line) / SEEDS_AT_ONCE) * 20_000,
    );
  }
});
