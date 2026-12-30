import type { SeededRandom } from "../../../../pbt/src";

/**
 * Generators of the receiver jitter property test
 * (`receiverJitterProperty.test.ts`). Every value is drawn from the seed's
 * stream.
 */

export const HALF = 2 ** 31;
export const RANGE = 2 ** 32;
const uint32 = (value: number) => ((value % RANGE) + RANGE) % RANGE;

/** How a packet follows the previous one. */
export const kinds = [
  "steady",
  "jittery",
  "sameTimestamp",
  "runningPause",
  "stoppedPause",
  "jump",
  "boundary",
] as const;
export type JitterStepKind = (typeof kinds)[number];

/** One received RTP packet. */
export interface JitterPacket {
  kind: JitterStepKind;
  /** Arrival time in clock ticks since the start of the stream. */
  ticks: number;
  /** RTP timestamp (uint32). */
  timestamp: number;
}

/** 前の packet からの到着間隔と timestamp の差 (tick)。 */
function advance(
  random: SeededRandom,
  kind: JitterStepKind,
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

/**
 * `length` in-order packets that start just below a timestamp wrap or
 * anywhere. The share of unusual steps differs per seed, so both almost normal
 * streams and streams with several large differences in a row occur.
 */
export function randomJitterStream(random: SeededRandom, length: number) {
  const clockRate = random.pick([8000, 48000, 90000]);
  const firstSequenceNumber = random.int(0, 0xffff);
  let timestamp = random.chance(0.5)
    ? RANGE - random.int(1, clockRate)
    : random.int(0, RANGE - 1);
  let ticks = 0;
  const extreme = random.pick([0.05, 0.3, 0.9]);
  const packets: JitterPacket[] = [];
  for (let i = 0; i < length; i++) {
    const kind = random.chance(extreme)
      ? random.pick(kinds)
      : random.pick(["steady", "jittery"] as const);
    const delta = advance(random, kind, clockRate);
    ticks += delta.arrival;
    timestamp = uint32(timestamp + delta.timestamp);
    packets.push({ kind, ticks, timestamp });
  }
  return { clockRate, firstSequenceNumber, packets };
}
