import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { RtcpReceiverInfo, RtpHeader, RtpPacket } from "../../../src";
import { int } from "../../../src/imports/common";
import { StreamStatistics } from "../../../src/media/receiver/statistics";

/**
 * Property of the receiver jitter of `StreamStatistics` (RFC 3550 A.8) over
 * random in-order packets: steady and jittery streams, RTP timestamp wraps,
 * long pauses with the sender's clock running or stopped, timestamp jumps and
 * transit differences around +-2^31, also several in a row. After every packet
 * the jitter must equal the BigInt reference model below, lie within 0..2^31
 * and survive a Receiver Report round trip.
 *
 * CI runs `WERIFT_RECEIVER_JITTER_SEEDS` (default 100) seeds from
 * `WERIFT_RECEIVER_JITTER_SEED` (default 1), `WERIFT_RECEIVER_JITTER_STEPS`
 * (default 60) packets each. A failing title prints the replay environment.
 */

const HALF = 2 ** 31;
const RANGE = 2 ** 32;
const uint32 = (value: number) => ((value % RANGE) + RANGE) % RANGE;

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

const kinds = [
  "steady",
  "jittery",
  "sameTimestamp",
  "runningPause",
  "stoppedPause",
  "jump",
  "boundary",
] as const;

/** 前の packet からの到着間隔と timestamp の差 (tick)。 */
function advance(
  random: SeededRandom,
  kind: (typeof kinds)[number],
  clockRate: number,
) {
  const frame = clockRate / 50;
  const noise = random.int(-frame, frame);
  switch (kind) {
    case "steady":
      return { arrival: frame, timestamp: frame };
    case "jittery":
      return { arrival: frame + noise, timestamp: frame };
    case "sameTimestamp":
      return { arrival: random.int(0, 10), timestamp: 0 };
    case "runningPause": {
      // 送信側の時計は進み続ける長い停止 (2^31 と 2^32 tick の前後を含む)
      const pause = random.pick([HALF, RANGE, 2 * RANGE]) + noise;
      return { arrival: pause + random.int(-frame, frame), timestamp: pause };
    }
    case "stoppedPause":
      // 停止中に送信側の時計が進まない
      return {
        arrival: random.pick([HALF, RANGE]) + noise,
        timestamp: frame,
      };
    case "jump":
      return { arrival: frame, timestamp: random.int(1, RANGE - 1) };
    case "boundary": {
      // transit の差が ちょうど +-2^31 の前後になる
      const transit = HALF + random.int(-2, 2);
      return { arrival: frame, timestamp: frame - transit };
    }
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
      const random = seededRandom(seed);
      const clockRate = random.pick([8000, 48000, 90000]);
      const statistics = new StreamStatistics(clockRate);
      const model = new JitterModel();
      let sequenceNumber = random.int(0, 0xffff);
      let timestamp = random.chance(0.5)
        ? RANGE - random.int(1, clockRate)
        : random.int(0, RANGE - 1);
      let ticks = 0;
      let large = 0;
      // 大きな差が続く場面と、ほぼ通常のストリームの両方を作る
      const extreme = random.pick([0.05, 0.3, 0.9]);
      const history: string[] = [];

      for (let step = 0; step < steps; step++) {
        const kind = random.chance(extreme)
          ? random.pick(kinds)
          : random.pick(["steady", "jittery"] as const);
        const delta = advance(random, kind, clockRate);
        const previous = timestamp;
        ticks += delta.arrival;
        timestamp = uint32(timestamp + delta.timestamp);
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
        count("timestamp wrap", step > 0 && timestamp < previous);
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
