import { afterEach, describe, expect, test, vi } from "vitest";

import { seededRandom } from "../../../pbt/src";
import {
  RTCRtpCodecParameters,
  RtcpTransportLayerFeedback,
  useSdesMid,
  useTransportWideCC,
  useTWCC,
} from "../../src";
import { TransportWideCC } from "../../src/imports/rtp";
import { connectedMediaAndDataPeers } from "../transport/dtlsPeerRestartUtils";
import {
  bitrateAt,
  lateProbeScenario,
  runGccSimulation,
} from "./gccSimulation";
import {
  disturbFeedback,
  largeFramePath,
  publishedOverPath,
  receiveOverPath,
} from "./twccReorderSimulation";
import { holdRtpOnWire } from "./twccTestUtils";

/**
 * Acceptance test of ticket 7c2acafe (#1001): a packet that arrives after TWCC
 * feedback reported it as not received used to stay lost for the sender; now it
 * is reported as received, once, and neither estimator takes the late arrival
 * for a slower path. The report runs over two real RTCPeerConnections (local
 * ICE / DTLS / SRTP) with one packet held in front of the socket; the estimates
 * run on a simulated clock (through the real `ReceiverTWCC` for lightweight).
 */
const config = {
  codecs: {
    video: [
      new RTCRtpCodecParameters({
        mimeType: "video/VP8",
        clockRate: 90000,
        rtcpFeedback: [useTWCC()],
      }),
    ],
  },
  headerExtensions: { video: [useSdesMid(), useTransportWideCC()] },
};

describe("acceptance: TWCC corrects the loss report of a late packet", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("目的: 未受信と報告された packet が後から届くと、送信側に「受信」が 1 回だけ届き、通常の報告は続きから進む", async () => {
    // Arrange: 接続済みの 2 ピア。31 個目の RTP だけを socket の手前で止める
    const peers = await connectedMediaAndDataPeers(config, "video");
    const late = holdRtpOnWire(peers.pc1.dtlsTransports[0]!, 30);
    const feedbacks = () =>
      peers.rtcp.flatMap((p) =>
        p instanceof RtcpTransportLayerFeedback &&
        p.feedback instanceof TransportWideCC
          ? [p.feedback]
          : [],
      );
    const reportsOfLate = () =>
      feedbacks()
        .flatMap((f) => f.packetResults)
        .filter((r) => r.sequenceNumber === late.tsn())
        .map((r) => r.received);
    try {
      // Act: 止めた packet を追い越して、後の packet を届ける
      await peers.sendRtp(60, 0, { intervalMs: 1 });

      // Assert: 送信側に「未受信」とだけ報告されている (Before の状態)
      await vi.waitFor(() => expect(reportsOfLate()).toEqual([false]));

      // Act: 止めた packet を届け、送信を続ける
      await late.release();
      await vi.waitFor(() => expect(peers.received).toHaveLength(60));
      await peers.sendRtp(60, 60, { intervalMs: 1 });

      // Assert: 最後の packet まで報告され、遅れた packet は「受信」と 1 回だけ訂正される
      const last = () => peers.pc1.dtlsTransports[0]!.transportSequenceNumber;
      await vi.waitFor(() =>
        expect(
          feedbacks().some((f) =>
            f.packetResults.some((r) => r.sequenceNumber === last()),
          ),
        ).toBe(true),
      );
      expect(reportsOfLate()).toEqual([false, true]);

      // Assert: 訂正は 1 個だけの feedback で、それ以外の報告は隙間も重複もなく続く
      const correction = feedbacks().find((f) =>
        f.packetResults.some(
          (r) => r.sequenceNumber === late.tsn() && r.received,
        ),
      )!;
      expect(correction.packetStatusCount).toBe(1);
      const regular = feedbacks()
        .filter((f) => f.fbPktCount !== correction.fbPktCount)
        .map((f) => ({
          base: f.baseSequenceNumber,
          count: f.packetStatusCount,
        }));
      for (const [i, { base, count }] of regular.slice(0, -1).entries()) {
        expect(regular[i + 1]!.base).toBe((base + count) & 0xffff);
      }
    } finally {
      await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
    }
  }, 30_000);

  test.each([
    { pps: 500, lateMs: 150, feedbackLoss: 0 },
    // 「未受信」の報告が失われ、訂正だけが届くことがある
    { pps: 200, lateMs: 60, feedbackLoss: 0.3 },
  ])(
    "推定値 (lightweight・既定): 1% の packet が遅れて訂正されても、実レートから離れない ($pps packet/s、$lateMs ms 遅れ、feedback 損失率 $feedbackLoss)",
    ({ pps, lateMs, feedbackLoss }) => {
      const realBps = pps * 1_000 * 8;
      let corrections = 0;
      for (let seed = 1; seed <= 10; seed++) {
        // Arrange: 1,000 byte の packet を等間隔で 6 秒送り、訂正以外の feedback を失う
        const rng = seededRandom(seed);
        const path = {
          firstSeq: 1,
          intervalMs: 1_000 / pps,
          baseDelayMs: 20,
          flushPhaseMs: 0,
          packets: Array.from({ length: pps * 6 }, () => ({
            sizeBytes: 1_000,
            lateMs: rng.chance(0.01) ? lateMs : 0,
          })),
        };
        const feedbacks = disturbFeedback(
          receiveOverPath(path),
          (_, correction) => ({
            lost: !correction && rng.chance(feedbackLoss),
          }),
        );
        corrections += feedbacks.filter((f) => f.correction).length;

        // Act: 訂正を含む feedback を推定器に渡す
        const published = publishedOverPath(path, feedbacks);

        // Assert: 公開した値はすべて実レートの 0.8〜1.1 倍
        const ratios = published.map((p) => p.bps / realBps);
        expect(Math.min(...ratios), `seed ${seed}`).toBeGreaterThan(0.8);
        expect(Math.max(...ratios), `seed ${seed}`).toBeLessThan(1.1);
      }
      // Assert: 訂正が実際に送信側へ届いている
      expect(corrections).toBeGreaterThan(50);
    },
  );

  test("推定値 (lightweight・既定): 大きなフレームの途中の feedback が失われ続けても、実レートの 0.9 倍を下回らない", () => {
    for (let seed = 1; seed <= 10; seed++) {
      // Arrange: 15 fps × 150 packet (18 Mbps) を 6 秒、feedback の 30% を損失
      const rng = seededRandom(seed);
      const path = largeFramePath(15, 150);
      const feedbacks = disturbFeedback(receiveOverPath(path), () => ({
        lost: rng.chance(0.3),
      }));

      // Act: 残った feedback を推定器に渡す
      const published = publishedOverPath(path, feedbacks);

      // Assert: 公開が続き、低い値は一度も公開されない
      expect(published.length).toBeGreaterThan(10);
      const lowest = Math.min(...published.map((p) => p.bps));
      expect(lowest, `seed ${seed}`).toBeGreaterThan(18_000_000 * 0.9);
    }
  });

  test("推定値 (GCC): 開始直後の probe packet が 1 個遅れて訂正されても、推奨ビットレートの立ち上がりが変わらない", () => {
    let corrections = 0;
    for (let position = 0; position < 40; position++) {
      // Arrange: 5 Mbps の空いた経路で、遅れる probe packet の位置だけを変える
      const scenario = lateProbeScenario(position, 150, 1_100);

      // Act: 訂正あり・なしで開始を模擬する
      const corrected = runGccSimulation(scenario);
      const baseline = runGccSimulation({ ...scenario, corrections: false });
      corrections += corrected.corrections;

      // Assert: 1 秒後の推奨ビットレートは、訂正がない場合の 8 割以上
      expect(
        bitrateAt(corrected, 1_000),
        `position ${position}`,
      ).toBeGreaterThan(bitrateAt(baseline, 1_000) * 0.8);
    }
    // Assert: 訂正が実際に送信側へ届いている
    expect(corrections).toBeGreaterThan(0);
  });
});
