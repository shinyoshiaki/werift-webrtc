import type { SeededRandom } from "../../../../pbt/src";

export const UINT32 = 2 ** 32;

export type SenderReportStep =
  | { kind: "media"; headerBytes: number; payloadOctets: number }
  | { kind: "rtx"; headerBytes: number; payloadOctets: number }
  /** Build a Sender Report and read the stats. */
  | { kind: "report" };

/** Counts a long-running sender may start the property from: around k * 2^32. */
export function randomStartCounts(rng: SeededRandom) {
  const near = (margin: number) =>
    Math.max(0, rng.int(0, 4) * UINT32 - rng.int(0, margin));
  return { packets: near(40), octets: near(40_000) };
}

/** Media packets, retransmissions and reports; ends in a report. */
export function randomSenderReportSteps(
  rng: SeededRandom,
  length: number,
): SenderReportStep[] {
  const steps = Array.from({ length }, (): SenderReportStep => {
    if (rng.chance(0.2)) return { kind: "report" };
    return {
      kind: rng.chance(0.15) ? "rtx" : "media",
      headerBytes: rng.int(12, 60),
      payloadOctets: rng.int(0, 1200),
    };
  });
  return [...steps, { kind: "report" }];
}
