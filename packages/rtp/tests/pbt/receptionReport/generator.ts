import type { SeededRandom } from "../../../../pbt/src";
import { RtcpReceiverInfo } from "../../../src/rtcp/rr";

/**
 * Generator of the reception report property test
 * (`receptionReportProperty.test.ts`).
 */

/** Edges of the signed 24-bit loss field and of the uint24 it was read as. */
const LOSS_EDGES = [
  0, 1, -1, 0x7fffff, 0x800000, -0x800000, -0x800001, 0xffffff,
];

/** A report block; its cumulative loss may exceed the range of the field. */
export function randomReportBlock(rng: SeededRandom) {
  const uint32 = () => rng.pick([0, 0xffffffff, rng.int(0, 2 ** 32)]);
  return new RtcpReceiverInfo({
    ssrc: uint32(),
    fractionLost: rng.int(0, 256),
    packetsLost: rng.chance(0.5)
      ? rng.pick(LOSS_EDGES)
      : rng.int(-(2 ** 25), 2 ** 25),
    highestSequence: uint32(),
    jitter: uint32(),
    lsr: uint32(),
    dlsr: uint32(),
  });
}
