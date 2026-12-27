import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { RtcpReceiverInfo, RtpHeader, RtpPacket } from "../../../src";
import { int } from "../../../src/imports/common";
import { StreamStatistics } from "../../../src/media/receiver/statistics";
import { HALF, kinds, RANGE, randomJitterStream } from "./generator";

/**
 * Property of the receiver jitter of `StreamStatistics` (RFC 3550 A.8) over
 * random in-order packets: steady and jittery streams, RTP timestamp wraps,
 * long pauses with the sender's clock running or stopped, timestamp jumps and
 * transit differences around +-2^31, also several in a row
 * (`receiverJitter/generator.ts`). After every packet
 * the jitter must equal the BigInt reference model below, lie within 0..2^31
 * and survive a Receiver Report round trip.
 *
 * CI runs `WERIFT_RECEIVER_JITTER_SEEDS` (default 100) seeds from
 * `WERIFT_RECEIVER_JITTER_SEED` (default 1), `WERIFT_RECEIVER_JITTER_STEPS`
 * (default 60) packets each. A failing title prints the replay environment.
 */

/** 桁あふれのない BigInt で RFC 3550 A.8 の整数版を計算する参照モデル。 */
class JitterModel {
  q4 = 0n;
  private last?: { arrival: number; timestamp: number };

  /** 更新に使った |D| を返す。timestamp が同じ packet では更新しない。 */
  add(arrival: number, timestamp: number) {
    const last = this.last;
    this.last = { arrival, timestamp };
    if (!last || last.timestamp === timestamp) return undefined;
    const transit = BigInt.asIntN(
      32,
      BigInt(arrival) -
        BigInt(last.arrival) -
        (BigInt(timestamp) - BigInt(last.timestamp)),
    );
    const diff = transit < 0n ? -transit : transit;
    this.q4 += diff - (this.q4 + 8n) / 16n;
    return Number(diff);
  }
}

describe("the receiver jitter (property)", propertyOptions(), () => {
  const { cases, seedSelected, steps, title } = propertySeeds(
    "WERIFT_RECEIVER_JITTER",
    { seeds: 100, steps: 60 },
  );
  const coverage = new Map<string, number>();
  const count = (key: string, hit = true) => {
    if (hit) coverage.set(key, (coverage.get(key) ?? 0) + 1);
  };

  test.each(cases)(
    title(
      "the jitter matches the BigInt model and fits a Receiver Report for every packet sequence",
    ),
    ({ seed }) => {
      // Arrange: 折り返しの近く、または任意の位置から始まるストリーム
      const { clockRate, firstSequenceNumber, packets } = randomJitterStream(
        seededRandom(seed),
        steps,
      );
      const statistics = new StreamStatistics(clockRate);
      const model = new JitterModel();
      let sequenceNumber = firstSequenceNumber;
      let previous: number | undefined;
      let large = 0;
      const history: string[] = [];

      for (const { kind, ticks, timestamp } of packets) {
        const now = ticks / clockRate;
        const packet = new RtpPacket(
          new RtpHeader({ sequenceNumber, timestamp, ssrc: 1 }),
          Buffer.alloc(0),
        );
        sequenceNumber = (sequenceNumber + 1) & 0xffff;

        // Act: packet を受信し、jitter を Receiver Report で往復させる
        statistics.add(packet, now);
        const diff = model.add(int(now * clockRate), timestamp) ?? 0;
        history.push(JSON.stringify({ kind, now, timestamp, diff }));
        const context = history.slice(-8).join("\n");
        const { jitter } = statistics;

        // Assert: モデルと一致し、負にならず、uint32 として直列化できる
        expect(statistics.jitter_q4, context).toBe(Number(model.q4));
        expect(jitter, context).toBe(Number(model.q4 / 16n));
        expect(jitter, context).toBeGreaterThanOrEqual(0);
        expect(jitter, context).toBeLessThanOrEqual(HALF);
        const report = new RtcpReceiverInfo({
          ssrc: 1,
          fractionLost: 0,
          packetsLost: 0,
          highestSequence: 0,
          jitter,
          lsr: 0,
          dlsr: 0,
        }).serialize();
        expect(RtcpReceiverInfo.deSerialize(report).jitter, context).toBe(
          jitter,
        );

        large = diff > HALF / 2 ? large + 1 : 0;
        count(kind);
        // 小さく前進する packet で値が減ったときだけが本当の折り返し (jump や boundary の後退は数えない)
        count(
          "timestamp wrap",
          (kind === "steady" || kind === "jittery") &&
            previous !== undefined &&
            timestamp < previous,
        );
        previous = timestamp;
        count("diff of 2^31", diff === HALF);
        count("large diffs in a row", large >= 3);
        count("accumulator over int32", model.q4 >= BigInt(HALF));
        count("accumulator over uint32", model.q4 >= BigInt(RANGE));
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds covered wraps, pauses, 2^31 differences and accumulators over 32 bits",
    () => {
      // Assert: 境界の場面がすべて出た
      for (const key of [
        ...kinds,
        "timestamp wrap",
        "diff of 2^31",
        "large diffs in a row",
        "accumulator over int32",
        "accumulator over uint32",
      ]) {
        expect(coverage.get(key), key).toBeGreaterThan(0);
      }
    },
  );
});
