import type { SeededRandom } from "../../../../pbt/src";

/**
 * Generators of the property tests of SRTP key changes on the receive side
 * (`receiverRekeyProperty.test.ts`). A generation is what one set of SRTP keys
 * protects; the peer may number its packets in each from anywhere.
 */

/** Where the numbers of a new generation start, given the next one before. */
function nextStart(rng: SeededRandom, first: number, next: number) {
  return rng.pick([
    // 前と同じ番号、続き、少し後ろ、少し先、任意、折り返しの直前
    () => first,
    () => next,
    () => next - rng.int(1, 200),
    () => next + rng.int(1, 200),
    () => rng.int(0, 0x10000),
    () => 0x10000 - rng.int(1, 20),
  ])();
}

export type TwccStep =
  /** The peer sends `ext`; `lost`: it never arrives. */
  | { kind: "send"; ext: number; lost: boolean }
  /** The periodic feedback timer fires. */
  | { kind: "timer" }
  | { kind: "rekey" };

/**
 * Transport-wide sequence numbers of several generations with losses, the
 * 16-bit wrap, and periodic feedback at any point, also between a key change
 * and the first packet after it.
 */
export function randomTwccGenerations(
  rng: SeededRandom,
  length: number,
): TwccStep[] {
  const lossRate = rng.pick([0, 0.1, 0.5]);
  const timerRate = rng.pick([0.02, 0.1, 0.4]);
  const rekeyRate = rng.pick([0.02, 0.1]);
  const steps: TwccStep[] = [];
  let first = nextStart(rng, 1, 1) & 0xffff;
  let ext = first;
  while (steps.length < length) {
    if (rng.chance(timerRate)) {
      steps.push({ kind: "timer" });
    } else if (rng.chance(rekeyRate)) {
      steps.push({ kind: "rekey" });
      first = nextStart(rng, first, ext) & 0xffff;
      ext = first;
    } else {
      steps.push({ kind: "send", ext: ext++, lost: rng.chance(lossRate) });
    }
  }
  return steps;
}

/** What a receiver gets; `seq` is the 16-bit sequence number. */
export type ReceiverStep =
  /** `unknown`: a payload type that was not negotiated. */
  | { kind: "media" | "padding" | "rtx" | "unknown"; seq: number }
  /** A RED packet with its `redundant` previous blocks. */
  | { kind: "red"; seq: number; redundant: number }
  | { kind: "sr"; ntpSeconds: number }
  /** Time passes. */
  | { kind: "wait"; ms: number }
  | { kind: "report" };

/** How the receiver of a seed is set up. */
export type ReceiverSetup = {
  /** Packets come by SSRC, or with a RID. */
  route: "ssrc" | "rid";
  filterProbePaddingOnReceiveRtp: boolean;
  deliverUnknownPayloadRtp: boolean;
};

export function randomReceiverSetup(rng: SeededRandom): ReceiverSetup {
  return {
    route: rng.pick(["ssrc", "rid"]),
    filterProbePaddingOnReceiveRtp: rng.chance(0.75),
    deliverUnknownPayloadRtp: rng.chance(0.75),
  };
}

/**
 * The steps before and after a key change. Video: media and probe padding with
 * losses and overtaking, RTX of recent numbers (also before any media).
 * Audio: RED with losses. Both: packets of an unnegotiated payload type, in
 * some seeds the only ones before the key change; Sender Reports and Receiver
 * Reports at any point.
 */
export function randomReceiverGenerations(
  rng: SeededRandom,
  length: number,
  kind: "video" | "audio",
): [ReceiverStep[], ReceiverStep[]] {
  const lossRate = rng.pick([0, 0.1, 0.3]);
  const generation = (start: number, unknownRate: number) => {
    const steps: ReceiverStep[] = [];
    let seq = start;
    while (steps.length < length / 2) {
      const draw = rng.next();
      if (draw < 0.05) {
        steps.push({ kind: "sr", ntpSeconds: rng.int(1, 0x10000) });
      } else if (draw < 0.1) {
        steps.push({ kind: "wait", ms: rng.int(1, 5_000) });
      } else if (draw < 0.2) {
        steps.push({ kind: "report" });
      } else if (kind === "video" && unknownRate < 1 && rng.chance(0.15)) {
        steps.push({ kind: "rtx", seq: (seq - rng.int(1, 120)) & 0xffff });
      } else {
        const current = seq++ & 0xffff;
        if (rng.chance(lossRate)) continue;
        if (rng.chance(unknownRate)) {
          steps.push({ kind: "unknown", seq: current });
          continue;
        }
        steps.push(
          kind === "audio"
            ? { kind: "red", seq: current, redundant: rng.int(0, 3) }
            : { kind: rng.chance(0.2) ? "padding" : "media", seq: current },
        );
      }
    }
    for (let i = 0; i + 1 < steps.length; i++) {
      if (rng.chance(0.1)) {
        [steps[i], steps[i + 1]] = [steps[i + 1]!, steps[i]!];
      }
    }
    return { steps, next: seq };
  };
  const first = nextStart(rng, 1, 1) & 0xffff;
  const before = generation(first, rng.pick([0, 0.2, 0.2, 1]));
  const after = generation(
    nextStart(rng, first, before.next) & 0xffff,
    rng.pick([0, 0.2, 0.6]),
  );
  return [before.steps, after.steps];
}
