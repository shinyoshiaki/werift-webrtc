import type { SeededRandom } from "../../../../pbt/src";

/**
 * Generators of the NACK retransmission history property test
 * (`retransmissionHistoryProperty.test.ts`). Every value is drawn from the
 * seed's stream.
 */

/** A raw option value: valid, omitted, or invalid (NaN, ±Infinity, ≤ 0, a string). */
function rawOption(rng: SeededRandom, valid: () => number): unknown {
  const r = rng.next();
  if (r < 0.25) return undefined;
  if (r < 0.35) {
    return rng.pick([
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -1,
      -0.5,
      "100",
      null,
    ]);
  }
  return valid();
}

/** Random history options, each omitted, invalid, fractional, huge or valid. */
export function randomRawOptions(rng: SeededRandom) {
  return {
    durationMs: rawOption(rng, () =>
      rng.chance(0.2) ? rng.next() * 10 : rng.int(1, 10_000),
    ),
    maxPackets: rawOption(rng, () =>
      rng.chance(0.2)
        ? rng.int(32_768, 1_000_000) + rng.next()
        : rng.chance(0.2)
          ? rng.next() * 3
          : rng.int(1, 40_000),
    ),
    maxBytes: rawOption(rng, () => rng.int(1, 50_000_000)),
    minRetransmitIntervalMs: rawOption(rng, () => rng.int(1, 5000)),
    minRetransmitIntervalRtt: rawOption(rng, () => rng.next() * 4),
  };
}

/** Valid-or-omitted bounds small enough for a script to cross each of them. */
function smallBounds(rng: SeededRandom) {
  const maybe = (value: () => number) =>
    rng.chance(0.25) ? undefined : rng.chance(0.05) ? -1 : value();
  return {
    durationMs: maybe(() => rng.int(1, 400)),
    maxPackets: maybe(() => rng.int(1, 300)),
    maxBytes: maybe(() => rng.int(500, 60_000)),
    minRetransmitIntervalMs: rng.chance(0.3) ? rng.int(1, 50) : undefined,
    minRetransmitIntervalRtt: rng.chance(0.3)
      ? rng.pick([0.5, 1, 1.5, 2])
      : undefined,
  };
}

/** One operation on a `RetransmissionHistory`. */
export type HistoryStep =
  /**
   * Send a media packet of `bytes`, `advanceMs` after the previous step: the
   * next seq after skipping `gap` numbers (a relay that lost packets), or with
   * `duplicate` the seq of the previous packet again (a replaced entry). With
   * `redPrimaryBytes`, a RED packet that also keeps its payload before RED
   * encoding.
   */
  | {
      type: "put";
      bytes: number;
      redPrimaryBytes: number | undefined;
      advanceMs: number;
      gap: number;
      duplicate: boolean;
    }
  /**
   * NACK the packet sent `back` packets ago (0 = the latest), or with
   * `repeat` the same packet as the previous NACK. A hit becomes an attempt
   * that a later `settle` writes or cancels.
   */
  | { type: "nack"; back: number; repeat: boolean; advanceMs: number }
  /** Write (`written`) or cancel the outstanding attempt at `pick`. */
  | { type: "settle"; pick: number; written: boolean; advanceMs: number }
  /**
   * Send the seq of the newest outstanding attempt again (`bytes`), NACK it
   * again, then cancel the old attempt (it failed after being replaced).
   */
  | { type: "race"; bytes: number; advanceMs: number }
  /** The measured RTT becomes `rttMs` (undefined: not measured). */
  | { type: "rtt"; rttMs: number | undefined; advanceMs: number }
  /** Drop everything (source switch, renegotiation, stop). */
  | { type: "clear"; advanceMs: number };

/**
 * Random history bounds and `length` steps of media (with gaps, repeated
 * seqs and RED) from a random start seq (so many seeds wrap at 65535), with
 * NACKs reaching beyond every bound and attempts written late, out of order
 * or cancelled.
 */
export function randomHistoryScript(rng: SeededRandom, length: number) {
  const options = smallBounds(rng);
  const startSeq = rng.chance(0.5)
    ? rng.int(0xffff - length, 0x10000)
    : rng.int(0, 0x10000);
  const steps: HistoryStep[] = [];
  for (let i = 0; i < length; i++) {
    const advanceMs = rng.chance(0.7) ? 0 : rng.int(1, 40);
    const r = rng.next();
    if (r < 0.25) {
      steps.push({
        type: "nack",
        back: rng.chance(0.5) ? rng.int(0, 4) : rng.int(0, 400),
        repeat: rng.chance(0.3),
        advanceMs,
      });
    } else if (r < 0.38) {
      steps.push({
        type: "settle",
        pick: rng.int(0, 1000),
        written: rng.chance(0.7),
        advanceMs,
      });
    } else if (r < 0.39) {
      steps.push({ type: "clear", advanceMs });
    } else if (r < 0.4) {
      steps.push({
        type: "rtt",
        rttMs: rng.chance(0.3) ? undefined : rng.int(0, 120),
        advanceMs,
      });
    } else if (r < 0.42) {
      steps.push({ type: "race", bytes: rng.int(13, 1500), advanceMs });
    } else {
      steps.push({
        type: "put",
        bytes: rng.int(13, 1500),
        redPrimaryBytes: rng.chance(0.15) ? rng.int(1, 1500) : undefined,
        advanceMs,
        gap: rng.chance(0.3) ? rng.int(1, 40) : 0,
        duplicate: rng.chance(0.05),
      });
    }
  }
  return { options, startSeq, steps };
}

/**
 * Sustained high-bitrate traffic (1080p60-like and beyond) into `viewers`
 * histories sharing the same packets, with bounds that may cut it by
 * duration, count or bytes first.
 */
export function randomSustainedTraffic(rng: SeededRandom) {
  return {
    bitrateBps: rng.int(2, 20) * 1_000_000,
    packetBytes: rng.int(500, 1300),
    seconds: rng.int(3, 8),
    viewers: rng.int(1, 4),
    options: {
      durationMs: rng.chance(0.8) ? rng.int(200, 3000) : undefined,
      maxPackets: rng.chance(0.7) ? rng.int(100, 6000) : undefined,
      maxBytes: rng.chance(0.6) ? rng.int(200_000, 6_000_000) : undefined,
    },
  };
}

/**
 * A snapshot / provisional-format / restore scenario for a connected sender:
 * `choices` pick three distinct format configurations, `provisionalKind`
 * selects `prepareProvisionalSend` or `preparePranswerSend` (the latter only
 * changes the format while the sender has no committed send format), and the
 * packet counts pick how many media packets are sent before and after the
 * restore and which provisional packet is NACKed.
 */
export function randomSnapshotRestoreScript(rng: SeededRandom) {
  const provisionalKind = rng.pick(["provisional", "pranswer"] as const);
  return {
    options: {
      maxPackets: rng.int(8, 50),
      durationMs: rng.chance(0.4) ? rng.int(500, 5000) : undefined,
      maxBytes: rng.chance(0.4) ? rng.int(50_000, 500_000) : undefined,
      minRetransmitIntervalMs: rng.chance(0.3) ? rng.int(1, 5) : undefined,
    },
    rtx: rng.chance(0.5),
    choices: [
      rng.int(0, 1_000_000),
      rng.int(0, 1_000_000),
      rng.int(0, 1_000_000),
    ],
    provisionalKind,
    baselineCommitted: provisionalKind === "pranswer" ? false : rng.chance(0.5),
    startSeq: rng.chance(0.4)
      ? rng.int(0xffff - 100, 0x10000)
      : rng.int(0, 0x10000),
    baselineCount: rng.int(1, 3),
    provisionalCount: rng.int(1, 4),
    nackBack: rng.int(0, 2),
    afterCount: rng.int(1, 3),
    payloadBytes: rng.int(20, 200),
  };
}

/** One operation on a connected `RTCRtpSender`. */
export type SenderStep =
  /** Send `count` media packets of `payloadBytes` (consecutive source seqs). */
  | { type: "send"; count: number; payloadBytes: number }
  /** Send one padding-only packet on the media path. */
  | { type: "padding" }
  /**
   * One Generic NACK: for each pick, the media packet sent `back` packets ago
   * (any source or format, so also ones the history must not answer), or with
   * `unsent` a seq never sent. Picks may repeat.
   */
  | { type: "nack"; picks: { back: number; unsent: boolean }[] }
  /**
   * Renegotiate to case `caseIndex` of `renegotiationCases(rtx)` (or the base
   * codecs with `caseIndex` −1) with the TWCC extension at `twccId` (none: 0).
   */
  | { type: "renegotiate"; rtx: boolean; caseIndex: number; twccId: number }
  /** `replaceRTP`: a new source starting at `seq`. */
  | { type: "switch"; seq: number }
  /** `replaceTrack(null)`. */
  | { type: "detach" }
  /** A Receiver Report that measures an RTT of `rttMs`. */
  | { type: "report"; rttMs: number }
  /** Advance the monotonic clock. */
  | { type: "advance"; ms: number };

/** Sometimes the first pick once more in the same NACK. */
function withRepeat<T>(rng: SeededRandom, picks: T[]): T[] {
  return rng.chance(0.2) ? [...picks, picks[0]] : picks;
}

/**
 * History options for a sender script (the default 128 packets among them)
 * and `length` sender operations from a random start seq.
 */
export function randomSenderScript(
  rng: SeededRandom,
  length: number,
  caseCount: number,
) {
  const options = {
    maxPackets: rng.chance(0.3) ? undefined : rng.int(4, 200),
    durationMs: rng.chance(0.6) ? undefined : rng.int(50, 500),
    minRetransmitIntervalMs: rng.chance(0.6) ? undefined : rng.int(1, 100),
    minRetransmitIntervalRtt: rng.chance(0.6)
      ? undefined
      : rng.pick([0.5, 1, 2]),
  };
  const rtx = rng.chance(0.6);
  const twccId = rng.pick([0, 3, 5]);
  const startSeq = rng.chance(0.4)
    ? rng.int(0xffff - 200, 0x10000)
    : rng.int(0, 0x10000);
  const steps: SenderStep[] = [];
  for (let i = 0; i < length; i++) {
    const r = rng.next();
    if (r < 0.35) {
      steps.push({
        type: "send",
        count: rng.int(1, 60),
        payloadBytes: rng.int(2, 300),
      });
    } else if (r < 0.65) {
      steps.push({
        type: "nack",
        picks: withRepeat(
          rng,
          Array.from({ length: rng.int(1, 6) }, () => ({
            back: rng.chance(0.7) ? rng.int(0, 40) : rng.int(0, 400),
            unsent: rng.chance(0.05),
          })),
        ),
      });
    } else if (r < 0.73) {
      steps.push({
        type: "renegotiate",
        rtx: rng.chance(0.6),
        caseIndex: rng.int(-1, caseCount),
        twccId: rng.chance(0.8) ? twccId : rng.pick([0, 3, 5]),
      });
    } else if (r < 0.8) {
      steps.push({ type: "advance", ms: rng.int(1, 200) });
    } else if (r < 0.85) {
      steps.push({ type: "padding" });
    } else if (r < 0.89) {
      steps.push({ type: "switch", seq: rng.int(0, 0x10000) });
    } else if (r < 0.91) {
      steps.push({ type: "detach" });
    } else if (r < 0.94) {
      steps.push({ type: "report", rttMs: rng.int(1, 150) });
    } else {
      // 直前の NACK と同じ要求を繰り返す (受信側の NACK の再送)
      const last = steps.findLast((s) => s.type === "nack");
      steps.push(last ?? { type: "nack", picks: [{ back: 0, unsent: false }] });
    }
  }
  return { options, rtx, twccId, startSeq, steps };
}
