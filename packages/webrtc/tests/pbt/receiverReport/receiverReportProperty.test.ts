import { describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  RtcpPacketConverter,
  type RtcpReceiverInfo,
  type RtcpRrPacket,
  RtcpSenderInfo,
  RtcpSrPacket,
} from "../../../src";
import type { RTCRtpReceiver } from "../../../src/media/rtpReceiver";
import {
  createMediaRtpPacket,
  createVideoReceiver,
} from "../../media/rtpReceiverTestUtils";
import { randomReportedArrivals, randomSenderReportSteps } from "./generator";

/**
 * Properties of the Receiver Reports an `RTCRtpReceiver` builds (RFC 3550
 * §6.4.1), read back from their wire form:
 *
 * - for any sequence of packets received on 1 to 100 streams
 *   (`receiverReport/generator.ts`: wraps, losses up to almost the whole
 *   sequence space, late packets, duplicates and far jumps) the reports list
 *   every stream once, at most 31 per packet, and their loss and sequence
 *   fields equal the model over extended sequence numbers below;
 * - DLSR is the time since the last Sender Report, whatever the system clock
 *   is corrected to.
 *
 * CI runs `WERIFT_RECEIVER_REPORT_SEEDS` (default 60) seeds from
 * `WERIFT_RECEIVER_REPORT_SEED` (default 1), `WERIFT_RECEIVER_REPORT_STEPS`
 * (default 800) packets each. A failing title prints the replay environment.
 */

/** Act: Receiver Report を作り、packet ごとに wire 形式から読み戻す */
function readReports(receiver: RTCRtpReceiver): RtcpReceiverInfo[][] {
  return (receiver as any)
    .buildReceiverReports()
    .map(
      (rr: RtcpRrPacket) =>
        (RtcpPacketConverter.deSerialize(rr.serialize()) as [RtcpRrPacket])[0]
          .reports,
    );
}

/** 番号を折り返さずに数える参照モデル。 */
class ReportModel {
  private received = 0;
  private readonly first: number;
  private highest: number;
  private prior = { expected: 0, received: 0 };

  constructor(first: number) {
    this.first = first;
    this.highest = first;
  }

  add(ext: number) {
    this.received++;
    this.highest = Math.max(this.highest, ext);
  }

  report() {
    const expected = this.highest - this.first + 1;
    const interval = expected - this.prior.expected;
    const lost = interval - (this.received - this.prior.received);
    this.prior = { expected, received: this.received };
    const cumulative = Math.max(0, expected - this.received);
    return {
      cumulative,
      lostInInterval: lost,
      fields: {
        fractionLost: lost > 0 ? Math.floor((lost * 256) / interval) : 0,
        packetsLost: Math.min(cumulative, 2 ** 23 - 1),
        highestSequence: this.highest,
      },
    };
  }
}

describe("the receiver report (property)", propertyOptions(), () => {
  const { cases, seedSelected, steps, title } = propertySeeds(
    "WERIFT_RECEIVER_REPORT",
    { seeds: 60, steps: 800 },
  );
  const coverage = {
    "sequence number cycle": 0,
    "partial loss": 0,
    "no loss": 0,
    "cumulative loss over the 24-bit field": 0,
    "2^23 packets lost between two reports": 0,
    "more than half the sequence space lost at once": 0,
    "more than 31 streams": 0,
    "DLSR after a system clock correction": 0,
  };

  test.each(cases)(
    title(
      "the reports list every stream and match the model over extended sequence numbers",
    ),
    ({ seed }) => {
      // Arrange
      const arrivals = randomReportedArrivals(seededRandom(seed), steps);
      const { receiver } = createVideoReceiver();
      const models = new Map<number, ReportModel>();
      const last = new Map<number, number>();

      arrivals.forEach(({ ssrc, ext, report }, i) => {
        // Act: packet を受信する
        receiver.handleRtpBySsrc(
          createMediaRtpPacket({ ssrc, sequenceNumber: ext & 0xffff }),
          {},
        );
        if (!models.has(ssrc)) models.set(ssrc, new ReportModel(ext));
        models.get(ssrc)!.add(ext);
        if (ext - (last.get(ssrc) ?? ext) > 0x8000) {
          coverage["more than half the sequence space lost at once"]++;
        }
        last.set(ssrc, ext);
        if (!report && i !== arrivals.length - 1) return;

        // Act: Receiver Report を読み戻す
        const packets = readReports(receiver);

        // Assert: 1 packet は 31 個以下で、すべての stream を 1 回ずつ報告する
        expect(packets.every((p) => p.length <= 31)).toBe(true);
        const actual = packets
          .flat()
          .map(({ ssrc, fractionLost, packetsLost, highestSequence }) => ({
            ssrc,
            fractionLost,
            packetsLost,
            highestSequence,
          }))
          .sort((a, b) => a.ssrc - b.ssrc);
        // Assert: 読み戻した値がモデルと一致する
        const expected = [...models]
          .sort(([a], [b]) => a - b)
          .map(([ssrc, model]) => ({ ssrc, ...model.report() }));
        expect(actual, `packet ${i}`).toEqual(
          expected.map(({ ssrc, fields }) => ({ ssrc, ...fields })),
        );

        if (models.size > 31) coverage["more than 31 streams"]++;
        for (const { cumulative, lostInInterval, fields } of expected) {
          const { fractionLost, highestSequence } = fields;
          if (highestSequence > 0xffff) coverage["sequence number cycle"]++;
          if (fractionLost > 0 && fractionLost < 255) {
            coverage["partial loss"]++;
          }
          if (cumulative === 0) coverage["no loss"]++;
          if (cumulative >= 2 ** 23) {
            coverage["cumulative loss over the 24-bit field"]++;
          }
          if (lostInInterval >= 2 ** 23) {
            coverage["2^23 packets lost between two reports"]++;
          }
        }
      });
      receiver.stop();
    },
  );

  test.each(cases)(
    title("DLSR is the time since the last Sender Report"),
    ({ seed }) => {
      // Arrange: 単調時計とシステム時刻を別々に動かす
      const rng = seededRandom(seed);
      const streams = rng.int(1, 5);
      let nowMs = 1_000;
      let correctionMs = 0;
      const clocks = [
        vi.spyOn(performance, "now").mockImplementation(() => nowMs),
        vi
          .spyOn(Date, "now")
          .mockImplementation(() => 1.7e12 + nowMs + correctionMs),
      ];
      const { receiver } = createVideoReceiver();
      const lastReport = new Map<
        number,
        { atMs: number; correctionMs: number }
      >();
      try {
        for (let ssrc = 1; ssrc <= streams; ssrc++) {
          receiver.handleRtpBySsrc(createMediaRtpPacket({ ssrc }), {});
        }
        for (const step of randomSenderReportSteps(rng, 40, streams)) {
          // Act: SR の受信、経過、時刻の補正、報告のどれかを行う
          if (step.kind === "wait") nowMs += step.ms;
          else if (step.kind === "correct") correctionMs += step.ms;
          else if (step.kind === "sr") {
            receiver.handleRtcpPacket(
              new RtcpSrPacket({
                ssrc: step.ssrc,
                senderInfo: new RtcpSenderInfo({
                  ntpTimestamp: (2208988800n << 32n) | 0x10000n,
                  rtpTimestamp: 0,
                  packetCount: 0,
                  octetCount: 0,
                }),
              }),
            );
            lastReport.set(step.ssrc, { atMs: nowMs, correctionMs });
          } else {
            for (const { ssrc, dlsr } of readReports(receiver).flat()) {
              // Assert: 1/65536 秒単位の経過時間。SR を受けていなければ 0
              const sr = lastReport.get(ssrc);
              const elapsed = sr ? ((nowMs - sr.atMs) / 1000) * 65536 : 0;
              expect(Math.abs(dlsr - elapsed)).toBeLessThanOrEqual(1);
              if (sr && sr.correctionMs !== correctionMs) {
                coverage["DLSR after a system clock correction"]++;
              }
            }
          }
        }
      } finally {
        receiver.stop();
        for (const clock of clocks) clock.mockRestore();
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds covered every boundary the properties are about",
    () => {
      // Assert: 境界の場面がすべて出た
      for (const [key, hits] of Object.entries(coverage)) {
        expect(hits, key).toBeGreaterThan(0);
      }
    },
  );
});
