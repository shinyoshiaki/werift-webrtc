import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { RtcpRrPacket } from "../../../src/rtcp/rr";
import { RtcpPacketConverter } from "../../../src/rtcp/rtcp";
import { RtcpSenderInfo, RtcpSrPacket } from "../../../src/rtcp/sr";
import { randomReportBlock } from "./generator";

/**
 * Reception report property (RFC 3550 §6.4.1): 0 to 31 random report blocks
 * (`receptionReport/generator.ts`) in an RR or an SR read back as they were
 * written, with the cumulative loss limited to its signed 24-bit field.
 *
 * CI runs `WERIFT_RTP_RECEPTION_REPORT_SEEDS` (default 60) seeds from
 * `WERIFT_RTP_RECEPTION_REPORT_SEED` (default 1),
 * `WERIFT_RTP_RECEPTION_REPORT_STEPS` (default 20) packets each. A failing
 * title prints the replay environment.
 */
describe("reception report (property)", propertyOptions(), () => {
  const { cases, seedSelected, steps, title } = propertySeeds(
    "WERIFT_RTP_RECEPTION_REPORT",
    { seeds: 60, steps: 20 },
  );
  const coverage = {
    "31 blocks": 0,
    "no block": 0,
    "negative loss": 0,
    "loss above the field": 0,
    "loss below the field": 0,
  };

  test.each(cases)(
    title("report blocks of an RR and an SR read back as written"),
    ({ seed }) => {
      const rng = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange
        const count = rng.pick([0, 1, 31, rng.int(0, 32)]);
        const reports = Array.from({ length: count }, () =>
          randomReportBlock(rng),
        );
        const packets = [
          new RtcpRrPacket({ ssrc: 1, reports }),
          new RtcpSrPacket({
            ssrc: 1,
            senderInfo: new RtcpSenderInfo({
              ntpTimestamp: 1n,
              rtpTimestamp: 2,
              packetCount: 3,
              octetCount: 4,
            }),
            reports,
          }),
        ];

        // Act: 1 つの compound packet にして読み戻す
        const wire = Buffer.concat(packets.map((p) => p.serialize()));
        const decoded = RtcpPacketConverter.deSerialize(wire) as [
          RtcpRrPacket,
          RtcpSrPacket,
        ];

        // Assert: 累積損失だけが符号付き 24 bit の範囲に収まり、他は同じ値になる
        const expected = reports.map((r) => ({
          ...r.toJSON(),
          packetsLost: Math.max(
            -(2 ** 23),
            Math.min(2 ** 23 - 1, r.packetsLost),
          ),
        }));
        expect(decoded.map((p) => p.type)).toEqual([201, 200]);
        for (const packet of decoded) {
          expect(
            packet.reports.map((r) => r.toJSON()),
            `step ${step}`,
          ).toEqual(expected);
        }
        // Assert: 読み戻した packet は同じ byte 列に戻る
        expect(Buffer.concat(decoded.map((p) => p.serialize()))).toEqual(wire);

        if (count === 31) coverage["31 blocks"]++;
        if (count === 0) coverage["no block"]++;
        for (const { packetsLost } of reports) {
          if (packetsLost < 0) coverage["negative loss"]++;
          if (packetsLost >= 2 ** 23) coverage["loss above the field"]++;
          if (packetsLost < -(2 ** 23)) coverage["loss below the field"]++;
        }
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds covered full and empty reports and every loss range",
    () => {
      // Assert: 境界の場面がすべて出た
      for (const [key, hits] of Object.entries(coverage)) {
        expect(hits, key).toBeGreaterThan(0);
      }
    },
  );
});
