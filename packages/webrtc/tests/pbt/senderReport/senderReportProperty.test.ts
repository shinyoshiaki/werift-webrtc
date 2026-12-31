import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  RtcpPacketConverter,
  type RtcpSrPacket,
} from "../../../src/imports/rtp";
import { SenderStatistics } from "../../../src/media/sender/senderStats";
import type { RTCOutboundRtpStreamStats } from "../../../src/media/stats";
import {
  randomSenderReportSteps,
  randomStartCounts,
  UINT32,
} from "./generator";

/**
 * Counts of a sender that runs for very long (RFC 3550 section 6.4.1): the
 * packet and octet counts of the Sender Report, read back from the wire, are
 * the totals of the media sent modulo 2^32, while `outbound-rtp` keeps the full
 * totals and never goes back. Retransmissions count in neither. The totals are
 * a BigInt model.
 *
 * CI runs `WERIFT_SENDER_REPORT_SEEDS` (default 60) seeds of
 * `WERIFT_SENDER_REPORT_STEPS` (default 60) steps from
 * `WERIFT_SENDER_REPORT_SEED` (default 1).
 */
describe(
  "the counts of the sender report (property)",
  propertyOptions(),
  () => {
    const { cases, seedSelected, steps, title } = propertySeeds(
      "WERIFT_SENDER_REPORT",
      { seeds: 60, steps: 60 },
    );
    const coverage = {
      "packet count wraps": 0,
      "octet count wraps": 0,
      "both counts below 2^32": 0,
      retransmission: 0,
    };

    test.each(cases)(
      title("the report wraps at 32 bits and the stats do not"),
      ({ seed }) => {
        // Arrange: 2^32 の倍数の前後まで送った送信側から始める
        const rng = seededRandom(seed);
        const start = randomStartCounts(rng);
        const statistics = new SenderStatistics();
        statistics.packetCount = start.packets;
        statistics.octetCount = start.octets;
        let packets = BigInt(start.packets);
        let octets = BigInt(start.octets);

        randomSenderReportSteps(rng, steps).forEach((step, i) => {
          // Act: 送信を記録する
          if (step.kind === "media") {
            statistics.recordMediaSent(step.headerBytes, step.payloadOctets);
            packets += 1n;
            octets += BigInt(step.payloadOctets);
            return;
          }
          if (step.kind === "rtx") {
            statistics.recordRetransmissionSent(
              step.headerBytes,
              step.payloadOctets,
            );
            coverage.retransmission++;
            return;
          }

          // Act: Sender Report を wire から読み戻し、stats を集める
          const [report] = RtcpPacketConverter.deSerialize(
            statistics.buildSenderReport(1, i).serialize(),
          ) as [RtcpSrPacket];
          const outbound = statistics
            .collect({ trackId: "t", ssrc: 1, kind: "video" }, i)
            .find(
              (s) => s.type === "outbound-rtp",
            ) as RTCOutboundRtpStreamStats;

          // Assert: wire は 2^32 で一周し、stats は全量
          expect(report.senderInfo, `step ${i}`).toMatchObject({
            packetCount: Number(packets % BigInt(UINT32)),
            octetCount: Number(octets % BigInt(UINT32)),
          });
          expect(outbound, `step ${i}`).toMatchObject({
            packetsSent: Number(packets),
            bytesSent: Number(octets),
          });
        });

        const wrapped = (from: number, to: bigint) =>
          Math.floor(from / UINT32) < Math.floor(Number(to) / UINT32);
        if (wrapped(start.packets, packets)) coverage["packet count wraps"]++;
        if (wrapped(start.octets, octets)) coverage["octet count wraps"]++;
        if (packets < UINT32 && octets < UINT32) {
          coverage["both counts below 2^32"]++;
        }
      },
    );

    test.skipIf(seedSelected)("the seeds cover every situation", () => {
      // Assert: 一周する場合としない場合が、どちらも起きている
      for (const [key, hits] of Object.entries(coverage)) {
        expect(hits, key).toBeGreaterThan(0);
      }
    });
  },
);
