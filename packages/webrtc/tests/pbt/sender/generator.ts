import type { SeededRandom } from "../../../../pbt/src";

/**
 * Generators of the RTP sender property test (`senderProperty.test.ts`).
 * Every value is drawn from the seed's stream.
 */

/** One step of a forwarded media stream. */
export type ForwardStep =
  | {
      type: "media";
      /** Source RTP sequence number. */
      seq: number;
      payloadByte: number;
      /** Upstream padding-only packet forwarded on the media path. */
      forwardedPadding: boolean;
    }
  /** This sender's own padding burst (`count` packets). */
  | { type: "padding"; count: number }
  /** `replaceTrack` to a new source with its own sequence space. */
  | { type: "switch" };

/**
 * `length` steps of forwarded media with gaps, reorders, duplicates, and
 * upstream padding-only packets, interleaved with this sender's own padding
 * bursts and occasional track switches.
 */
export function randomForwardScript(
  rng: SeededRandom,
  length: number,
): ForwardStep[] {
  const steps: ForwardStep[] = [];
  let seq = rng.int(0, 0x10000);
  for (let i = 0; i < length; i++) {
    const r = rng.next();
    if (r < 0.02) {
      steps.push({ type: "switch" });
      seq = rng.int(0, 0x10000);
      continue;
    }
    if (r < 0.15) {
      steps.push({ type: "padding", count: rng.int(1, 5) });
      continue;
    }
    const jitter = rng.next();
    let s: number;
    if (jitter < 0.1) s = (seq - rng.int(1, 4)) & 0xffff;
    else if (jitter < 0.15) s = seq;
    else {
      seq = (seq + 1 + (rng.chance(0.15) ? rng.int(0, 4) : 0)) & 0xffff;
      s = seq;
    }
    steps.push({
      type: "media",
      seq: s,
      payloadByte: i & 0xff,
      forwardedPadding: rng.chance(0.1),
    });
  }
  return steps;
}

/** One operation on a NACK retransmission history (`retransmissionHistory.ts`). */
export type HistoryStep =
  /**
   * Send a media packet of `bytes`, `advanceMs` after the previous step: the
   * next seq after skipping `gap` numbers (a relay that lost packets), or with
   * `duplicate` the seq of the previous packet again (a replaced entry).
   */
  | {
      type: "put";
      bytes: number;
      advanceMs: number;
      gap: number;
      duplicate: boolean;
    }
  /**
   * NACK the packet sent `back` packets ago (0 = the latest), or with
   * `repeat` the same packet as the previous NACK.
   */
  | { type: "nack"; back: number; repeat: boolean; advanceMs: number };

/**
 * Random history bounds (each may be omitted or invalid) and `length` steps
 * of media (with gaps and repeated seqs) from a random start seq (so many
 * seeds wrap at 65535),
 * with NACKs reaching beyond every bound.
 */
export function randomHistoryScript(rng: SeededRandom, length: number) {
  const maybe = (value: () => number) =>
    rng.chance(0.25) ? undefined : rng.chance(0.05) ? -1 : value();
  const options = {
    durationMs: maybe(() => rng.int(1, 400)),
    maxPackets: maybe(() => rng.int(1, 300)),
    maxBytes: maybe(() => rng.int(500, 60_000)),
    minRetransmitIntervalMs: rng.chance(0.3) ? rng.int(1, 50) : undefined,
  };
  const startSeq = rng.chance(0.5)
    ? rng.int(0xffff - length, 0x10000)
    : rng.int(0, 0x10000);
  const steps: HistoryStep[] = [];
  for (let i = 0; i < length; i++) {
    const advanceMs = rng.chance(0.7) ? 0 : rng.int(1, 40);
    if (rng.chance(0.3)) {
      steps.push({
        type: "nack",
        back: rng.int(0, 400),
        repeat: rng.chance(0.3),
        advanceMs,
      });
    } else {
      steps.push({
        type: "put",
        bytes: rng.int(13, 1500),
        advanceMs,
        gap: rng.chance(0.3) ? rng.int(1, 40) : 0,
        duplicate: rng.chance(0.05),
      });
    }
  }
  return { options, startSeq, steps };
}
