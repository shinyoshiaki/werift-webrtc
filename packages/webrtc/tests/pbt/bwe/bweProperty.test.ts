import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  GccBandwidthEstimator,
  LightweightBandwidthEstimator,
  PacketResult,
} from "../../../src";
import { milliTime } from "../../../src/utils";
import { runGccSimulation } from "../../media/gccSimulation";
import {
  disturbFeedback,
  estimateOverPath,
  receiveOverPath,
  receiveWithoutCorrections,
  type TwccPath,
} from "../../media/twccReorderSimulation";
import { syntheticTwccFeedback, twccSentInfo } from "../../media/twccTestUtils";
import {
  randomBitrateUpdates,
  randomConstantRateStream,
  randomGccScenario,
  randomLateProbeScenario,
  randomReorderedPath,
  randomReturnPath,
} from "./generator";

/**
 * Bandwidth-estimator property test: claims that hold for the lightweight and GCC
 * estimators on any input a seed draws (`bwe/generator.ts`). GCC runs in the
 * bottleneck simulation of `tests/media/gccSimulation.ts`. Reordered paths run
 * through a real `ReceiverTWCC` (`tests/media/twccReorderSimulation.ts`), with
 * and without its corrections of late arrivals, also when the return path loses
 * and reorders feedback.
 *
 * CI runs `WERIFT_BWE_SEEDS` (default 24) seeds per property from
 * `WERIFT_BWE_SEED` (default 1); `WERIFT_BWE_STEPS` (default 3) is the number
 * of phases of a GCC scenario. A failing title prints the replay environment.
 */
const { seeds, steps, replay, seedSelected } = propertySeeds("WERIFT_BWE", {
  seeds: 24,
  steps: 3,
});
const cases = seeds.map((seed) => ({ seed }));
const title = (claim: string) =>
  `${claim}: seed $seed (replay: ${replay("$seed")})`;

const pathBps = ({ packets, intervalMs }: TwccPath) =>
  (packets[0]!.sizeBytes * 8 * 1_000) / intervalMs;
const lightweight = (clock: () => number) =>
  new LightweightBandwidthEstimator({ clock });
const mean = (values: number[]) =>
  values.reduce((sum, v) => sum + v, 0) / values.length;

describe("bandwidth estimator property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "gcc: 通知は有限・[min, max] 内・値が変わったときだけで、公開値は最後の通知値",
    ),
    ({ seed }) => {
      // Arrange: 制約と、経路・送信レート・ロス・feedback 途絶がランダムなフェーズ列
      const scenario = randomGccScenario(seededRandom(seed), steps, seed);

      // Act
      const result = runGccSimulation(scenario);

      // Assert: 通知値は有限で、アプリが設定した範囲から出ない
      const values = result.events.map((e) => e.bps);
      expect(values.length).toBeGreaterThan(0);
      for (const bps of values) {
        expect(Number.isFinite(bps)).toBe(true);
        expect(bps).toBeGreaterThanOrEqual(scenario.minBps!);
        expect(bps).toBeLessThanOrEqual(scenario.maxBps!);
      }
      // Assert: 同じ値を続けて通知せず、公開値は最後の通知値と一致する
      for (let i = 1; i < values.length; i++) {
        expect(values[i]).not.toBe(values[i - 1]);
      }
      expect(result.estimator.availableBitrate).toBe(values.at(-1));
    },
  );

  test.each(cases)(
    title(
      "lightweight: 推定値は受信できたパケットの min(送信レート, 受信レート) と一致する",
    ),
    ({ seed }) => {
      // Arrange: ランダムなサイズ・送信間隔・ボトルネック倍率の一定レート列
      const { packets, sizeBytes, intervalMs, stretch } =
        randomConstantRateStream(seededRandom(seed));
      const bwe = new LightweightBandwidthEstimator();
      const t0 = milliTime() - 2_000;
      for (let i = 0; i < packets; i++) {
        bwe.rtpPacketSent(twccSentInfo(i + 1, sizeBytes, t0 + i * intervalMs));
      }
      const results = Array.from(
        { length: packets },
        (_, i) =>
          new PacketResult({
            sequenceNumber: i + 1,
            received: true,
            receivedAtMs: t0 + 20 + i * intervalMs * stretch,
          }),
      );

      // Act
      bwe.receiveTWCC(syntheticTwccFeedback(results));

      // Assert: 累積バイトを、入力した送信・受信時刻の幅で割った低い方（独立に再計算）
      const totalBits = packets * sizeBytes * 8 * 1_000;
      const sendSpanMs = (packets - 1) * intervalMs;
      const recvSpanMs = results.at(-1)!.receivedAtMs - results[0].receivedAtMs;
      const sendBps = Math.trunc(totalBits / sendSpanMs);
      const recvBps = Math.trunc(totalBits / recvSpanMs);
      expect(bwe.availableBitrate).toBe(Math.min(sendBps, recvBps));
    },
  );

  test.each(cases)(
    title(
      "lightweight: onAvailableBitrate は値が変わったときだけ、その値で通知する",
    ),
    ({ seed }) => {
      // Arrange: 少数の値から重複を多く含む更新列
      const updates = randomBitrateUpdates(seededRandom(seed), 50);
      const bwe = new LightweightBandwidthEstimator();
      const fired: number[] = [];
      bwe.onAvailableBitrate.subscribe((v) => fired.push(v));

      // Act
      for (const v of updates) bwe.availableBitrate = v;

      // Assert: 直前の値と違う更新だけが、その値のまま通知される
      const expected = updates.filter(
        (v, i) => v !== (i === 0 ? 0 : updates[i - 1]),
      );
      expect(fired).toEqual(expected);
    },
  );

  test.each(cases)(
    title(
      "lightweight: ボトルネックと損失がなければ、並べ替えがあっても推定値は実レートの 6 割を下回らない",
    ),
    ({ seed }) => {
      // Arrange: 最大 5% の packet が遅れる一定レートの送信
      const path = randomReorderedPath(seededRandom(seed), {
        maxLateRate: 0.05,
        maxLossRate: 0,
      });

      // Act
      const { samples } = estimateOverPath(
        path,
        receiveOverPath(path),
        lightweight,
      );

      // Assert: 最初の推定値が出てから、一度も大きく下がらない
      const published = samples.map((s) => s.bitrate).filter((bps) => bps > 0);
      expect(published.length).toBeGreaterThan(0);
      expect(Math.min(...published)).toBeGreaterThan(pathBps(path) * 0.6);
    },
  );

  /** 訂正の検査が実際に通った場面の数 */
  const covered = {
    afterReset: 0,
    overOneSecond: 0,
    severalInFlush: 0,
    /** 未受信の報告が届かないまま送信側に届いた訂正 */
    lossReportMissing: 0,
    reorderedFeedback: 0,
    lateProbe: 0,
  };

  test.each(cases)(
    title(
      "訂正の feedback を除いた場合と比べ、lightweight の推定値と congestionScore は同じで、GCC の平均は 8 割を下回らない",
    ),
    ({ seed }) => {
      // Arrange: 並べ替え最大 30%・損失最大 10% の経路と、訂正を除いた feedback
      const path = randomReorderedPath(seededRandom(seed), {
        maxLateRate: 0.3,
        maxLossRate: 0.1,
      });
      const feedbacks = receiveOverPath(path);
      const regular = receiveWithoutCorrections(path);
      const perFlush = new Map<number, number>();
      for (const { correction, flush, twcc } of feedbacks) {
        if (!correction) continue;
        perFlush.set(flush, (perFlush.get(flush) ?? 0) + 1);
        const index = (twcc.baseSequenceNumber - path.firstSeq) & 0xffff;
        if (path.packets[index]!.lateMs! > 1_000) covered.overOneSecond++;
      }
      covered.severalInFlush += [...perFlush.values()].filter(
        (n) => n > 1,
      ).length;

      // Act
      const corrected = estimateOverPath(
        path,
        feedbacks,
        lightweight,
        (estimator) => {
          const { cumulativeResult } = estimator as unknown as {
            cumulativeResult: { numPackets: number };
          };
          if (cumulativeResult.numPackets === 0) covered.afterReset++;
        },
      );
      const uncorrected = estimateOverPath(path, regular, lightweight);
      const gcc = (clock: () => number) => {
        const estimator = new GccBandwidthEstimator(pathBps(path), { clock });
        estimator.setNetworkAvailable(true);
        return estimator;
      };
      const gccCorrected = estimateOverPath(path, feedbacks, gcc);
      const gccUncorrected = estimateOverPath(path, regular, gcc);

      // Assert: lightweight は通常の feedback を受けるたびに同じ値と score になる
      expect(corrected.samples).toEqual(uncorrected.samples);
      // Assert: GCC は訂正で推定値が大きく下がらない
      const gccMean = (run: typeof gccCorrected) =>
        mean(run.samples.map((s) => s.bitrate));
      expect(gccMean(gccCorrected)).toBeGreaterThan(
        gccMean(gccUncorrected) * 0.8,
      );
    },
  );

  test.each(cases)(
    title(
      "lightweight: feedback が失われたり入れ替わったりしても、訂正で推定値は実レートの 6 割を下回らず、平均と congestionScore も悪化しない",
    ),
    ({ seed }) => {
      // Arrange: 並べ替えのある送信と、損失・順序入れ替えのある戻り経路
      const rng = seededRandom(seed);
      const path = randomReorderedPath(rng, {
        maxLateRate: 0.05,
        maxLossRate: 0,
      });
      const returnPath = randomReturnPath(rng);
      const feedbacks = disturbFeedback(receiveOverPath(path), returnPath);
      const regular = disturbFeedback(
        receiveWithoutCorrections(path),
        returnPath,
      );
      const reportedLost = new Set<number>();
      let lastCount = -1;
      for (const { correction, twcc } of feedbacks) {
        const base = twcc.baseSequenceNumber;
        if (correction && !reportedLost.has(base)) covered.lossReportMissing++;
        if (((twcc.fbPktCount - lastCount) & 0xff) >= 0x80) {
          covered.reorderedFeedback++;
        }
        lastCount = twcc.fbPktCount;
        for (const { received, sequenceNumber } of twcc.packetResults) {
          if (!received) reportedLost.add(sequenceNumber);
        }
      }

      // Act
      const corrected = estimateOverPath(path, feedbacks, lightweight).samples;
      const uncorrected = estimateOverPath(path, regular, lightweight).samples;

      // Assert: 公開した推定値は一度も大きく下がらない
      const published = corrected
        .map((s) => s.bitrate)
        .filter((bps) => bps > 0);
      expect(published.length).toBeGreaterThan(0);
      expect(Math.min(...published)).toBeGreaterThan(pathBps(path) * 0.6);
      // Assert: 訂正がない場合と比べ、平均も score も悪化しない
      expect(mean(corrected.map((s) => s.bitrate))).toBeGreaterThan(
        mean(uncorrected.map((s) => s.bitrate)) * 0.95,
      );
      expect(Math.max(...corrected.map((s) => s.score!))).toBeLessThanOrEqual(
        Math.max(...uncorrected.map((s) => s.score!)),
      );
    },
  );

  test.each(cases)(
    title(
      "gcc: 開始直後の probe packet が 1 個遅れても、訂正で推奨ビットレートの平均が 7 割を下回らない",
    ),
    ({ seed }) => {
      // Arrange: 遅れる probe packet・遅れ・失われる feedback・経路がランダムな開始
      const scenario = randomLateProbeScenario(seededRandom(seed), seed);

      // Act
      const corrected = runGccSimulation(scenario);
      const uncorrected = runGccSimulation({ ...scenario, corrections: false });
      covered.lateProbe += corrected.corrections;

      // Assert
      const average = (run: typeof corrected) =>
        mean(run.samples.map((s) => s.bps));
      expect(average(corrected)).toBeGreaterThan(average(uncorrected) * 0.7);
    },
  );

  test.skipIf(seedSelected)(
    "計測のリセット直後の訂正・1 秒を超える遅着・1 回の送信で複数の訂正・未受信の報告が届いていない訂正・feedback の入れ替わり・probe の遅着が seed に含まれる",
    () => {
      // Assert: 訂正の性質が空振りしていない
      expect(covered.afterReset).toBeGreaterThan(0);
      expect(covered.overOneSecond).toBeGreaterThan(0);
      expect(covered.severalInFlush).toBeGreaterThan(0);
      expect(covered.lossReportMissing).toBeGreaterThan(0);
      expect(covered.reorderedFeedback).toBeGreaterThan(0);
      expect(covered.lateProbe).toBeGreaterThan(0);
    },
  );
});
