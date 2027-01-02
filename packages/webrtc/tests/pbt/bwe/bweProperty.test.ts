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
  receiveFromLegacyReceiver,
  receiveOverPath,
  receiveWithoutCorrections,
  restartFeedbackCount,
  START_MS,
  type TwccPath,
} from "../../media/twccReorderSimulation";
import { syntheticTwccFeedback, twccSentInfo } from "../../media/twccTestUtils";
import {
  randomBitrateUpdates,
  randomBurstPath,
  randomBurstReturnPath,
  randomConstantRateStream,
  randomGccScenario,
  randomLateProbeScenario,
  randomRateChangePath,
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

      // Act: フェーズ列を GCC で模擬する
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

      // Act: 全 packet を 1 つの feedback で報告する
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

      // Act: 更新列を順に設定する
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

      // Act: 訂正を含む feedback を推定器に渡す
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
    /** 欠落をまたいで計測した推定値の公開 */
    publishedAcrossGap: 0,
    /** フレームの間を報告する feedback の損失 */
    lostBetweenFrames: 0,
    restartedCount: 0,
    /** 送信が止まる直前を報告する feedback の損失 */
    lostBeforePause: 0,
    lostInRow: 0,
    /** 5 ms を超えて送るフレーム */
    longFrame: 0,
    largeFrame: 0,
    lowFps: 0,
    wrapped: 0,
    /** 旧受信側が報告せずに飛ばした境界の損失 */
    legacySkip: 0,
    rateFollowed: 0,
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

      // Act: 訂正あり・なしの feedback を lightweight と GCC に渡す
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

      // Act: 同じ損失・入れ替わりのもとで、訂正あり・なしを推定する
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

  test.each(
    cases.flatMap(({ seed }) => [
      { seed, source: "途切れない", pauses: false },
      { seed, source: "停止と再開を繰り返す", pauses: true },
    ]),
  )(
    title(
      "lightweight: $source フレーム単位のバースト送信で feedback が失われても、通知は有限で、欠落をまたいで計測した値は送信中の実レートの 0.25〜2 倍に収まる",
    ),
    ({ seed, pauses }) => {
      // Arrange: バースト送信・遅着・損失と、損失・入れ替わり・番号の 0 への戻りがある feedback
      const rng = seededRandom(seed);
      const path = randomBurstPath(rng, {
        maxLateRate: 0.05,
        maxLossRate: 0.05,
        pauses,
      });
      const returnPath = randomBurstReturnPath(rng);
      const legacy = rng.chance(0.25);
      let sent = legacy
        ? receiveFromLegacyReceiver(path)
        : receiveOverPath(path);
      if (rng.chance(0.5)) {
        sent = restartFeedbackCount(sent, rng.int(20, 200));
        covered.restartedCount++;
      }
      const feedbacks = disturbFeedback(sent, returnPath);
      const delivered = new Set(feedbacks.map((f) => f.twcc));
      const offsetOf = (seq: number) =>
        path.sendOffsetsMs![(seq - path.firstSeq) & 0xffff]!;
      if (path.frameMs > 5) covered.longFrame++;
      if (path.packetsPerFrame >= 100) covered.largeFrame++;
      if (path.fps < 10) covered.lowFps++;
      if (path.firstSeq + path.packets.length > 0x10000) covered.wrapped++;
      let lostRun = 0;
      let reportedUntil = -1;
      for (const { twcc } of sent) {
        lostRun = delivered.has(twcc) ? 0 : lostRun + 1;
        if (lostRun === 2) covered.lostInRow++;
        const start = (twcc.baseSequenceNumber - path.firstSeq) & 0xffff;
        if (legacy && reportedUntil >= 0 && start > reportedUntil + 1) {
          covered.legacySkip++;
        }
        reportedUntil = start + twcc.packetStatusCount - 1;
        const first = twcc.baseSequenceNumber;
        const last = first + twcc.packetStatusCount - 1;
        if (!delivered.has(twcc) && offsetOf(last) - offsetOf(first) > 10) {
          covered.lostBetweenFrames++;
        }
        const next = path.sendOffsetsMs![(last + 1 - path.firstSeq) & 0xffff];
        if (!delivered.has(twcc) && next! - offsetOf(last) > 500) {
          covered.lostBeforePause++;
        }
      }

      // Act: 通知値をすべて集め、欠落をまたいだ計測から公開した値を分けて記録する
      const notified: number[] = [];
      const acrossGap: number[] = [];
      estimateOverPath(path, feedbacks, (clock) => {
        const estimator = lightweight(clock);
        const internal = estimator as unknown as {
          cumulativeResult: { hasGap: boolean };
        };
        estimator.onAvailableBitrate.subscribe((bps) => {
          notified.push(bps);
          // 公開の時点では、計測はまだリセットされていない
          if (internal.cumulativeResult.hasGap) acrossGap.push(bps);
        });
        return estimator;
      });
      covered.publishedAcrossGap += acrossGap.length;

      // Assert: 通知値は常に有限な正の値
      expect(
        notified.filter((bps) => !(Number.isFinite(bps) && bps > 0)),
      ).toEqual([]);
      // Assert: 欠落をまたいだ計測は、フレーム間の時間を落とさず、過去にも停止中にも伸びない
      // 1 フレームに 100ms 以上かけて送る場合だけ、上限はフレーム内のレートで決まる
      const sendingBps =
        path.frameMs < 100
          ? pathBps(path)
          : (pathBps(path) * 1_000) / path.fps / path.frameMs;
      for (const bps of acrossGap) {
        expect(bps).toBeLessThan(sendingBps * 2);
        expect(bps).toBeGreaterThan(pathBps(path) * 0.25);
      }
    },
  );

  test.each(
    cases.flatMap(({ seed }) => [
      { seed, pauseMs: 0 },
      { seed, pauseMs: 2_000 },
      { seed, pauseMs: 10_000 },
    ]),
  )(
    title(
      "lightweight: feedback が失われても、$pauseMs ms の停止とレート変化の後に新しい値を通知し、変化後のレートに追従する",
    ),
    ({ seed, pauseMs }) => {
      // Arrange: 5 秒後にレートが 2〜4 倍変わる送信と、損失・入れ替わりのある戻り経路
      const rng = seededRandom(seed);
      const { path, changeAtMs, afterBps } = randomRateChangePath(rng, pauseMs);
      const feedbacks = disturbFeedback(
        receiveOverPath(path),
        randomBurstReturnPath(rng),
      );

      // Act: 通知を時刻とともに集める
      const notified: { offsetMs: number; bps: number }[] = [];
      const { estimator } = estimateOverPath(path, feedbacks, (clock) => {
        const created = lightweight(clock);
        created.onAvailableBitrate.subscribe((bps) =>
          notified.push({ offsetMs: clock() - START_MS, bps }),
        );
        return created;
      });

      // Assert: 値は 2 倍以上変わるので、変化の後に必ず通知があり、最後の通知が保持値になる
      const after = notified.filter(({ offsetMs }) => offsetMs > changeAtMs);
      expect(after.length).toBeGreaterThan(0);
      expect(notified.at(-1)!.bps).toBe(estimator.availableBitrate);
      // Assert: 3 秒以内に変化後のレートの 0.7〜1.4 倍を通知する
      const followed = after.find(
        ({ bps }) => bps > afterBps * 0.7 && bps < afterBps * 1.4,
      );
      expect(followed).toBeDefined();
      expect(followed!.offsetMs - changeAtMs).toBeLessThan(3_000);
      covered.rateFollowed++;
    },
  );

  test.each(cases)(
    title(
      "gcc: 開始直後の probe packet が 1 個遅れても、訂正で推奨ビットレートの平均が 7 割を下回らない",
    ),
    ({ seed }) => {
      // Arrange: 遅れる probe packet・遅れ・失われる feedback・経路がランダムな開始
      const scenario = randomLateProbeScenario(seededRandom(seed), seed);

      // Act: 訂正あり・なしで開始を模擬する
      const corrected = runGccSimulation(scenario);
      const uncorrected = runGccSimulation({ ...scenario, corrections: false });
      covered.lateProbe += corrected.corrections;

      // Assert: 訂正ありの平均は、訂正なしの 7 割を超える
      const average = (run: typeof corrected) =>
        mean(run.samples.map((s) => s.bps));
      expect(average(corrected)).toBeGreaterThan(average(uncorrected) * 0.7);
    },
  );

  test.skipIf(seedSelected)(
    "計測のリセット直後の訂正・1 秒を超える遅着・1 回の送信で複数の訂正・未受信の報告が届いていない訂正・feedback の入れ替わり・probe の遅着・欠落をまたいだ公開・フレーム間の feedback の損失・feedback 番号の 0 への戻り・送信の停止直前の feedback の損失・連続した feedback の損失・長いフレーム・大きなフレーム・低い fps・番号の折り返し・旧受信側が飛ばした損失・レート変化への追従が seed に含まれる",
    () => {
      // Assert: 訂正の性質が空振りしていない
      expect(covered.afterReset).toBeGreaterThan(0);
      expect(covered.overOneSecond).toBeGreaterThan(0);
      expect(covered.severalInFlush).toBeGreaterThan(0);
      expect(covered.lossReportMissing).toBeGreaterThan(0);
      expect(covered.reorderedFeedback).toBeGreaterThan(0);
      expect(covered.lateProbe).toBeGreaterThan(0);
      expect(covered.publishedAcrossGap).toBeGreaterThan(0);
      expect(covered.lostBetweenFrames).toBeGreaterThan(0);
      expect(covered.restartedCount).toBeGreaterThan(0);
      expect(covered.lostBeforePause).toBeGreaterThan(0);
      expect(covered.lostInRow).toBeGreaterThan(0);
      expect(covered.longFrame).toBeGreaterThan(0);
      expect(covered.largeFrame).toBeGreaterThan(0);
      expect(covered.lowFps).toBeGreaterThan(0);
      expect(covered.wrapped).toBeGreaterThan(0);
      expect(covered.legacySkip).toBeGreaterThan(0);
      expect(covered.rateFollowed).toBeGreaterThan(0);
    },
  );
});
