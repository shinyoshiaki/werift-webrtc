import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { RtcpPacketConverter, type RtcpRrPacket } from "../../../src";
import {
  createMediaRtpPacket,
  createVideoReceiver,
} from "../../media/rtpReceiverTestUtils";
import { randomReportedArrivals } from "./generator";

/**
 * Property of the loss and sequence fields of the Receiver Reports an
 * `RTCRtpReceiver` builds (RFC 3550 §6.4.1): for any sequence of received
 * packets (`receiverReport/generator.ts`: wraps, losses, late packets,
 * duplicates and far jumps) every report serializes, and the values read back
 * equal the model over extended sequence numbers below.
 *
 * CI runs `WERIFT_RECEIVER_REPORT_SEEDS` (default 60) seeds from
 * `WERIFT_RECEIVER_REPORT_SEED` (default 1), `WERIFT_RECEIVER_REPORT_STEPS`
 * (default 800) packets each. A failing title prints the replay environment.
 */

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
  };

  test.each(cases)(
    title(
      "every report serializes and matches the model over extended sequence numbers",
    ),
    ({ seed }) => {
      // Arrange
      const arrivals = randomReportedArrivals(seededRandom(seed), steps);
      const { receiver } = createVideoReceiver();
      const model = new ReportModel(arrivals[0]!.ext);

      arrivals.forEach(({ ext, report }, i) => {
        // Act: packet を受信する
        receiver.handleRtpBySsrc(
          createMediaRtpPacket({ sequenceNumber: ext & 0xffff }),
          {},
        );
        model.add(ext);
        if (!report && i !== arrivals.length - 1) return;

        // Act: Receiver Report を作り、wire 形式から読み戻す
        const [rr] = RtcpPacketConverter.deSerialize(
          (receiver as any).buildReceiverReport().serialize(),
        ) as [RtcpRrPacket];

        // Assert: 読み戻した値がモデルと一致する
        const expected = model.report();
        expect(rr.reports, `packet ${i}`).toHaveLength(1);
        expect(rr.reports[0], `packet ${i}`).toMatchObject(expected.fields);

        const { fractionLost, highestSequence } = expected.fields;
        if (highestSequence > 0xffff) coverage["sequence number cycle"]++;
        if (fractionLost > 0 && fractionLost < 255) coverage["partial loss"]++;
        if (expected.cumulative === 0) coverage["no loss"]++;
        if (expected.cumulative >= 2 ** 23) {
          coverage["cumulative loss over the 24-bit field"]++;
        }
        if (expected.lostInInterval >= 2 ** 23) {
          coverage["2^23 packets lost between two reports"]++;
        }
      });
      receiver.stop();
    },
  );

  test.skipIf(seedSelected)(
    "the seeds covered cycles, partial loss and losses past the field ranges",
    () => {
      // Assert: 境界の場面がすべて出た
      for (const [key, hits] of Object.entries(coverage)) {
        expect(hits, key).toBeGreaterThan(0);
      }
    },
  );
});
