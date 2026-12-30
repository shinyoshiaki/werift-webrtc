import { vi } from "vitest";
import { seededRandom } from "../../../pbt/src";
import { GccBandwidthEstimator } from "../../src";
import {
  LightweightBandwidthEstimator,
  SenderBandwidthEstimator,
} from "../../src/media/sender/senderBWE";
import { milliTime } from "../../src/utils";
import { pendingFeedback, recordSentPackets } from "../fixture";
import { bitrateAt, runGccSimulation } from "./gccSimulation";
import {
  disturbFeedback,
  estimateOverPath,
  LARGE_FRAME_LOSSES,
  largeFramePath,
  publishedOverPath,
  receiveOverPath,
  START_MS,
} from "./twccReorderSimulation";
import { twccSentInfo, wireTwccFeedback } from "./twccTestUtils";

describe("media/sender/senderBWE", () => {
  test("旧名 SenderBandwidthEstimator は LightweightBandwidthEstimator と同じクラスとして使える", () => {
    // Arrange / Act: 旧名で作る
    const estimator = new SenderBandwidthEstimator();

    // Assert: 新しい名前の instanceof が成り立ち、同じクラスを指す
    expect(estimator).toBeInstanceOf(LightweightBandwidthEstimator);
    expect(SenderBandwidthEstimator).toBe(LightweightBandwidthEstimator);
  });

  test("keeps sent packets for feedback only for a bounded time", () => {
    // Arrange: 10 秒前に送った 100 packet。
    const estimator = new LightweightBandwidthEstimator();
    const now = milliTime();
    recordSentPackets(estimator, { count: 100, sentAtMs: now - 10_000 });

    // Act: いま 1 packet 送る。
    recordSentPackets(estimator, { count: 1, firstSeq: 100, sentAtMs: now });

    // Assert: feedback を待つ packet は新しいものだけが残る (送った数だけ増えない)。
    expect([...pendingFeedback(estimator).keys()]).toEqual([100]);
  });

  test("keeps recent packets and at most half the sequence space", () => {
    // Arrange / Act: 同じ時刻に、16-bit の sequence を一周以上する数の packet を送る。
    const estimator = new LightweightBandwidthEstimator();
    recordSentPackets(estimator, { count: 0x10000 + 10 });

    // Assert: 直近の packet は残り、件数は sequence 空間の半分を超えない。
    const pending = pendingFeedback(estimator);
    expect(pending.size).toBe(0x8000);
    expect(pending.has(9)).toBe(true);
  });

  test.each(
    [
      { mbps: 1, lateMs: 150 },
      { mbps: 2.5, lateMs: 60 },
      { mbps: 2.5, lateMs: 100 },
      { mbps: 10, lateMs: 60 },
    ].flatMap((c) => [
      { ...c, lossReport: "届く" },
      { ...c, lossReport: "失われる" },
    ]),
  )(
    "$mbps Mbps で 1 個だけ $lateMs ms 遅れ、未受信の報告が届く / 失われる場合 ($lossReport) も、訂正で推定値が下がらない",
    ({ mbps, lateMs, lossReport }) => {
      const sizeBytes = 1_100;
      const intervalMs = (sizeBytes * 8) / (mbps * 1_000);
      let corrections = 0;
      for (let position = 0; position < 40; position++) {
        // Arrange: 一定レートで 2 秒送り、遅れる packet の位置だけを変える
        const count = Math.round(2_000 / intervalMs);
        const lateIndex = Math.floor(count / 2) + position;
        const path = {
          firstSeq: 1,
          intervalMs,
          baseDelayMs: 20,
          flushPhaseMs: 0,
          packets: Array.from({ length: count }, (_, i) => ({
            sizeBytes,
            lateMs: i === lateIndex ? lateMs : 0,
          })),
        };
        const feedbacks = receiveOverPath(path).filter(
          ({ correction, twcc }) =>
            lossReport === "届く" ||
            correction ||
            !twcc.packetResults.some(
              (r) => !r.received && r.sequenceNumber === lateIndex + 1,
            ),
        );
        corrections += feedbacks.filter((f) => f.correction).length;

        // Act: feedback を推定器に渡す
        const { samples } = estimateOverPath(
          path,
          feedbacks,
          (clock) => new LightweightBandwidthEstimator({ clock }),
        );

        // Assert: 公開した推定値はすべて実レートの 8 割以上
        const published = samples
          .map((s) => s.bitrate)
          .filter((bps) => bps > 0);
        expect(published.length).toBeGreaterThan(0);
        expect(Math.min(...published)).toBeGreaterThan(mbps * 1_000_000 * 0.8);
      }
      // Assert: 遅着が実際に訂正として届いている
      expect(corrections).toBeGreaterThan(0);
    },
  );

  test("遅着から範囲全体を送り直す feedback (libwebrtc) でも、訂正された packet を計測に入れない", () => {
    // Arrange: 5ms ごとに送った 60 packet。最初の報告で 5 番だけが未受信
    let nowMs = 10_000;
    const estimator = new LightweightBandwidthEstimator({ clock: () => nowMs });
    const sendMs = (seq: number) => 10_000 + seq * 5;
    const recvUs = (seq: number) => (sendMs(seq) + 20) * 1_000;
    for (let seq = 1; seq <= 60; seq++) {
      estimator.rtpPacketSent(twccSentInfo(seq, 1_000, sendMs(seq)));
    }
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i);
    nowMs = 10_200;
    estimator.receiveTWCC(
      wireTwccFeedback(
        1,
        range(1, 30).map((seq) => (seq === 5 ? undefined : recvUs(seq))),
      ),
    );

    // Act: 5 番の遅着と新しい 31〜60 番を、5 番から始まる 1 つの feedback で報告する
    nowMs = 10_400;
    estimator.receiveTWCC(
      wireTwccFeedback(
        5,
        range(5, 60).map((seq) => (seq === 5 ? recvUs(30) : recvUs(seq))),
      ),
    );

    // Assert: 31〜60 番だけのレートになる
    expect(estimator.availableBitrate).toBe(
      Math.trunc((30 * 1_000 * 8 * 1_000) / (29 * 5)),
    );
  });

  test.each([30, 150])(
    "GCC は、開始直後の probe packet が 1 個 %i ms 遅れても、訂正で推奨ビットレートを下げない",
    (lateMs) => {
      let corrections = 0;
      for (let position = 0; position < 40; position++) {
        // Arrange: 5 Mbps・片道 30ms の空いた経路で、遅れる probe packet の位置だけを変える
        const scenario = {
          startBps: 300_000,
          lateMs: (n: number, isProbe: boolean) =>
            isProbe && n === position ? lateMs : 0,
          phases: [
            {
              durationMs: 5_100,
              link: {
                capacityBps: 5_000_000,
                baseDelayMs: 30,
                queueLimitBytes: 60_000,
              },
              source: "follow" as const,
            },
          ],
        };

        // Act: 訂正あり・なしで開始を模擬する
        const corrected = runGccSimulation(scenario);
        const uncorrected = runGccSimulation({
          ...scenario,
          corrections: false,
        });
        corrections += corrected.corrections;

        // Assert: 1 秒後と 5 秒後に、訂正がない場合の 8 割以上
        for (const tMs of [1_000, 5_000]) {
          expect(bitrateAt(corrected, tMs)).toBeGreaterThan(
            bitrateAt(uncorrected, tMs) * 0.8,
          );
        }
      }
      // Assert: 遅着が実際に訂正として届いている
      expect(corrections).toBeGreaterThan(0);
    },
  );

  test("GCC は、3 秒を超える遅着の訂正を RTT とみなして推奨ビットレートを下げない", () => {
    // Arrange: 開始から 2 秒後の media packet が 1 個だけ 3.5 秒遅れる、packet の少ない送信
    const scenario = {
      startBps: 300_000,
      maxBps: 1_000_000,
      packetBytes: 200,
      lateMs: (n: number, isProbe: boolean) =>
        !isProbe && n === 100 ? 3_500 : 0,
      phases: [
        {
          durationMs: 8_000,
          link: {
            capacityBps: 5_000_000,
            baseDelayMs: 30,
            queueLimitBytes: 60_000,
          },
          source: 80_000,
        },
      ],
    };

    // Act: 訂正あり・なしで送信を模擬する
    const corrected = runGccSimulation(scenario);
    const uncorrected = runGccSimulation({ ...scenario, corrections: false });

    // Assert: 訂正は届き、推奨ビットレートの推移は訂正がない場合と変わらない
    expect(corrected.corrections).toBe(1);
    const lowest = (run: typeof corrected) =>
      Math.min(...run.samples.filter((e) => e.tMs > 3_000).map((e) => e.bps));
    expect(lowest(corrected)).toBeGreaterThan(lowest(uncorrected) * 0.95);
  });

  test("映像のフレーム単位の送信で feedback が 1% 失われても、実レートの 2 倍を超える値を通知しない", () => {
    let gaps = 0;
    for (let seed = 1; seed <= 12; seed++) {
      // Arrange: 30fps × 20 packet を 20 秒、50 Mbps のリンクで送る
      const rng = seededRandom(seed);
      const sizeBytes = 1_100;
      const sendOffsetsMs = Array.from({ length: 30 * 20 * 20 }, (_, i) =>
        Math.floor((Math.floor(i / 20) * 1_000) / 30 + (i % 20) * 0.1),
      );
      const path = {
        firstSeq: 1,
        intervalMs: 1_000 / (30 * 20),
        sendOffsetsMs,
        linkBps: 50_000_000,
        baseDelayMs: 20,
        flushPhaseMs: rng.between(0, 100),
        packets: sendOffsetsMs.map(() => ({ sizeBytes })),
      };
      const feedbacks = disturbFeedback(receiveOverPath(path), () => {
        const lost = rng.chance(0.01);
        if (lost) gaps++;
        return { lost };
      });

      // Act: feedback を推定器に渡す
      const { samples } = estimateOverPath(
        path,
        feedbacks,
        (clock) => new LightweightBandwidthEstimator({ clock }),
      );

      // Assert: 最大でも実レート (5.28 Mbps) の 2 倍以下
      expect(Math.max(...samples.map((s) => s.bitrate))).toBeLessThan(
        5_280_000 * 2,
      );
    }
    // Assert: feedback の損失が実際に起きている
    expect(gaps).toBeGreaterThan(0);
  });

  test.each([
    { fps: 5, packetsPerFrame: 200, lost: 380 },
    { fps: 10, packetsPerFrame: 100, lost: 400 },
  ])(
    "$fps fps × $packetsPerFrame packet で約 4 秒後の報告を 1 通失っても、途中までしか報告されていないフレームを数えない",
    ({ fps, packetsPerFrame, lost }) => {
      // Arrange: 実際の ReceiverTWCC の通常報告のうち、4 秒の直後の 1 通だけを失う
      const path = largeFramePath(fps, packetsPerFrame);
      const feedbacks = receiveOverPath(path);
      const lostAtMs = feedbacks[lost]!.atMs;
      expect(lostAtMs - START_MS).toBeGreaterThan(4_000);
      expect(lostAtMs - START_MS).toBeLessThan(4_100);

      // Act: 損失後に公開した値を、同じ値の繰り返しも含めて集める
      const published = publishedOverPath(
        path,
        disturbFeedback(feedbacks, (n) => ({ lost: n === lost })),
      ).filter(({ atMs }) => atMs > lostAtMs - START_MS);

      // Assert: 欠落をまたいだ計測は実レート (8 Mbps) を公開し、低い値は一度も公開しない
      const realBps = 8_000_000;
      expect(published[0]!.bps).toBeGreaterThan(realBps * 0.9);
      expect(published[0]!.bps).toBeLessThan(realBps * 1.1);
      expect(Math.min(...published.map((p) => p.bps))).toBeGreaterThan(
        realBps * 0.9,
      );
      // Assert: 1 秒以内に公開し、その後も計測が進んで公開し続ける
      expect(published[0]!.atMs - (lostAtMs - START_MS)).toBeLessThan(1_000);
      expect(published.length).toBeGreaterThan(3);
    },
  );

  test.each(LARGE_FRAME_LOSSES)(
    "%i fps × %i packet で feedback の損失が %f の割合で続いても、実レートの 0.9 倍を下回る値を公開せず、公開も止まらない",
    (fps, packetsPerFrame, lossRate) => {
      const realBps = fps * packetsPerFrame * 1_000 * 8;
      let lostFeedbacks = 0;
      for (let seed = 1; seed <= 20; seed++) {
        // Arrange: 大きなフレームを 6 秒送り、feedback を独立に失う
        const rng = seededRandom(seed);
        const path = largeFramePath(fps, packetsPerFrame);
        const feedbacks = disturbFeedback(receiveOverPath(path), () => {
          const lost = rng.chance(lossRate);
          if (lost) lostFeedbacks++;
          return { lost };
        });

        // Act: feedback を推定器に渡し、公開した値を集める
        const published = publishedOverPath(path, feedbacks);

        // Assert: どの値も実レートの 0.9 倍以上
        const message = `seed ${seed}`;
        expect(
          Math.min(...published.map((p) => p.bps)),
          message,
        ).toBeGreaterThan(realBps * 0.9);
        // Assert: 送信中 (6 秒) に 1.5 秒を超えて公開が途切れない
        const times = [0, ...published.map((p) => p.atMs), 6_000];
        const silences = times.slice(1).map((ms, i) => ms - times[i]!);
        expect(Math.max(...silences), message).toBeLessThan(1_500);
      }
      // Assert: feedback の損失が実際に起きている
      expect(lostFeedbacks).toBeGreaterThan(0);
    },
    30_000,
  );

  test("計測した packet をすべて同じ 1ms 内に送った場合は通知せず、時間が進んでから有限の値を通知する", () => {
    // Arrange: 25 packet のフレームを 100ms 間隔で 2 つ、どちらも同じ時刻に送る
    let nowMs = 10_000;
    const estimator = new LightweightBandwidthEstimator({ clock: () => nowMs });
    const notified: number[] = [];
    estimator.onAvailableBitrate.subscribe((bps) => notified.push(bps));
    const sendFrame = (firstSeq: number) => {
      for (let i = 0; i < 25; i++) {
        estimator.rtpPacketSent(twccSentInfo(firstSeq + i, 1_000, nowMs));
      }
    };
    const report = (firstSeq: number, atMs: number, count: number) =>
      estimator.receiveTWCC(
        wireTwccFeedback(
          firstSeq,
          Array.from({ length: 25 }, (_, i) => atMs * 1_000 + i * 250),
          count,
        ),
      );
    sendFrame(1);

    // Act: 1 つ目のフレームだけを報告する
    nowMs = 10_100;
    sendFrame(26);
    report(1, 10_020, 0);

    // Assert: 送信時間が 0ms なので何も通知しない
    expect(notified).toEqual([]);

    // Act: 2 つ目のフレームを報告する
    nowMs = 10_200;
    report(26, 10_120, 1);

    // Assert: 50 packet を 100ms あまりで受信したレートを通知する
    expect(notified).toHaveLength(1);
    expect(notified[0]).toBeGreaterThan(3_500_000);
    expect(notified[0]).toBeLessThanOrEqual(4_000_000);
  });

  test("境界の損失を省く連続した feedback でも大きなフレームの計測を継続する", () => {
    // Arrange: 5 fps、各 200 packet。旧受信側は未着の 12 番を報告しない
    let nowMs = 10_000;
    const estimator = new LightweightBandwidthEstimator({ clock: () => nowMs });
    const arrivals = Array.from({ length: 222 }, (_, i) => {
      const frameMs = 10_000 + Math.floor(i / 200) * 200;
      const sentMs = frameMs + Math.floor((i % 200) * 0.02);
      estimator.rtpPacketSent(twccSentInfo(i + 1, 1_000, sentMs));
      return (frameMs + 20) * 1_000 + (i % 200) * 200;
    });

    // Act: 最初のフレームを 2 通に分け、次の先頭 22 個までを報告する
    nowMs = 10_030;
    estimator.receiveTWCC(wireTwccFeedback(1, arrivals.slice(0, 11), 0));
    nowMs = 10_070;
    estimator.receiveTWCC(wireTwccFeedback(13, arrivals.slice(12, 200), 1));
    nowMs = 10_230;
    estimator.receiveTWCC(wireTwccFeedback(201, arrivals.slice(200), 2));

    // Assert: 221 個を 200 ms 分として数え、先頭 22 個だけのレートにはならない
    expect(estimator.availableBitrate).toBeGreaterThan(8_000_000);
    expect(estimator.availableBitrate).toBeLessThanOrEqual(8_840_000);
  });

  test("feedback の 8 割が失われても、packet が届いていれば congestion と判定しない", () => {
    // Arrange: 50 packet/s を 60 秒送り、feedback の 8 割を失う
    const rng = seededRandom(1);
    const path = {
      firstSeq: 1,
      intervalMs: 20,
      baseDelayMs: 40,
      flushPhaseMs: 0,
      packets: Array.from({ length: 3_000 }, () => ({ sizeBytes: 200 })),
    };
    const feedbacks = disturbFeedback(receiveOverPath(path), () => ({
      lost: rng.chance(0.8),
    }));

    // Act: feedback を推定器に渡す
    const { estimator, samples } = estimateOverPath(
      path,
      feedbacks,
      (clock) => new LightweightBandwidthEstimator({ clock }),
    );

    // Assert: score は最良のままで、congestion にならない
    expect(Math.max(...samples.map((s) => s.score!))).toBe(1);
    expect(estimator.congestion).toBe(false);
  });

  test("GCC は、全 packet が損失の feedback では probe の結果を捨てず、次の feedback で使う", () => {
    // Arrange: 未適用の probe の結果 (2 Mbps) がある
    let nowMs = 10_000;
    const gcc = new GccBandwidthEstimator(300_000, { clock: () => nowMs });
    const { probe } = gcc as unknown as {
      probe: { pendingEstimateBps: number };
    };
    for (let seq = 1; seq <= 4; seq++) {
      gcc.rtpPacketSent(twccSentInfo(seq, 1_000, nowMs + seq * 10));
    }
    probe.pendingEstimateBps = 2_000_000;

    // Act: 遅延の情報がない (全損失の) feedback を受ける
    nowMs = 10_100;
    gcc.receiveTWCC(wireTwccFeedback(1, [undefined, undefined], 0));

    // Assert: まだ適用されていない
    expect(gcc.availableBitrate).toBeLessThan(1_000_000);

    // Act: 受信時刻のある feedback を受ける
    nowMs = 10_150;
    gcc.receiveTWCC(wireTwccFeedback(3, [10_060_000, 10_070_000], 1));

    // Assert: probe の結果が反映される
    expect(gcc.availableBitrate).toBeGreaterThan(1_500_000);
  });

  test("GCC は、未受信の報告が失われた大幅な遅着の訂正を RTT に数えない", () => {
    // Arrange: 10 packet を送り、1〜2 番の報告を 50ms 後に受けている
    let nowMs = 10_000;
    const gcc = new GccBandwidthEstimator(300_000, { clock: () => nowMs });
    const { rttBackoff } = gcc as unknown as {
      rttBackoff: { updatePropagationRtt(atMs: number, rttMs: number): void };
    };
    const rtts: number[] = [];
    const update = rttBackoff.updatePropagationRtt.bind(rttBackoff);
    vi.spyOn(rttBackoff, "updatePropagationRtt").mockImplementation(
      (atMs, rttMs) => {
        rtts.push(rttMs);
        update(atMs, rttMs);
      },
    );
    for (let seq = 1; seq <= 6; seq++) {
      gcc.rtpPacketSent(twccSentInfo(seq, 1_000, nowMs));
    }
    const report = (base: number, count: number) =>
      gcc.receiveTWCC(
        wireTwccFeedback(
          base,
          [(nowMs - 20) * 1_000, (nowMs - 19) * 1_000].slice(
            0,
            base === 4 ? 1 : 2,
          ),
          count,
        ),
      );
    nowMs = 10_050;
    report(1, 0);
    rtts.length = 0;

    // Act: 3〜6 番の報告 (count 1) が失われ、4 番の訂正が 3.5 秒遅れて届く
    nowMs = 13_500;
    report(4, 2);

    // Act: 続く番号の報告が届き、直前が訂正だったと分かる
    for (let seq = 7; seq <= 10; seq++) {
      gcc.rtpPacketSent(twccSentInfo(seq, 1_000, nowMs));
    }
    nowMs = 13_550;
    report(7, 3);
    nowMs = 13_560;
    report(9, 4);

    // Assert: RTT は更新されるが、訂正の 3.5 秒は一度も使われない
    expect(rtts.length).toBeGreaterThan(0);
    expect(Math.max(...rtts)).toBeLessThan(100);
  });

  test.each([
    { name: "自分の packet がない", second: 100 },
    { name: "自分の packet が全損失の", second: 7 },
  ])(
    "GCC は、保留した feedback で分かった underuse からの回復を、$name feedback の後まで残す",
    ({ second }) => {
      // Arrange: count 1 が失われ、count 2 (5〜6 番) が保留されている
      let nowMs = 10_000;
      const gcc = new GccBandwidthEstimator(300_000, { clock: () => nowMs });
      const internals = gcc as unknown as {
        detectDelay(): boolean;
        recoveredFromUnderuse: boolean;
      };
      for (const seq of [1, 2, 3, 4, 5, 6, second, second + 1, 9, 10]) {
        // 100 番台は、同じ transport の別の sender が送った packet
        if (seq < 100) gcc.rtpPacketSent(twccSentInfo(seq, 1_000, nowMs));
      }
      const receivedUs = [10_030_000, 10_031_000];
      nowMs = 10_050;
      gcc.receiveTWCC(wireTwccFeedback(1, receivedUs, 0));
      gcc.receiveTWCC(wireTwccFeedback(5, receivedUs, 2));
      const detectDelay = vi
        .spyOn(internals, "detectDelay")
        .mockReturnValueOnce(true)
        .mockReturnValue(false);

      // Act: 7〜8 番の報告で、保留した feedback から回復が分かる
      nowMs = 10_100;
      gcc.receiveTWCC(
        wireTwccFeedback(
          7,
          second === 7 ? [undefined, undefined] : receivedUs,
          3,
        ),
      );

      // Assert: 遅延の推定を更新していないので、回復を残している
      expect(detectDelay).toHaveBeenCalled();
      expect(internals.recoveredFromUnderuse).toBe(true);

      // Act: 自分の packet を受信した報告を受ける
      nowMs = 10_150;
      gcc.receiveTWCC(wireTwccFeedback(9, [10_130_000, 10_131_000], 4));

      // Assert: 回復は 1 回だけ使われる
      expect(internals.recoveredFromUnderuse).toBe(false);
    },
  );

  test.each([{ pauseMs: 600 }, { pauseMs: 2_000 }, { pauseMs: 30_000 }])(
    "feedback が失われた後の計測中に送信が $pauseMs ms 止まっても、停止時間を送信時間に数えない",
    ({ pauseMs }) => {
      // Arrange: 11 packet のフレームを 33ms 間隔で送る。2 フレームごとに 1 通報告し、2 通目を失う
      let nowMs = 10_000;
      const estimator = new LightweightBandwidthEstimator({
        clock: () => nowMs,
      });
      const published: number[] = [];
      let seq = 1;
      const sendAndReport = (count: number, lost = false) => {
        const base = seq;
        const receivedAtUs: number[] = [];
        for (let frame = 0; frame < 2; frame++) {
          for (let i = 0; i < 11; i++) {
            estimator.rtpPacketSent(twccSentInfo(seq++, 1_000, nowMs));
            receivedAtUs.push((nowMs + 20) * 1_000 + i * 250);
          }
          nowMs += 33;
        }
        if (lost) return;
        estimator.receiveTWCC(wireTwccFeedback(base, receivedAtUs, count));
      };
      sendAndReport(0);
      sendAndReport(1, true);
      estimator.onAvailableBitrate.subscribe((bps) => published.push(bps));
      sendAndReport(2);

      // Act: 送信を止め、再開後の feedback を渡す
      nowMs += pauseMs;
      for (let count = 3; count < 10; count++) sendAndReport(count);

      // Assert: 通知値も最後の推定値も、送信中の実レート (約 2.67 Mbps) の 0.7 倍を下回らない
      const realBps = (11 * 1_000 * 8 * 1_000) / 33;
      for (const bps of [...published, estimator.availableBitrate]) {
        expect(bps).toBeGreaterThan(realBps * 0.7);
      }
    },
  );
});
