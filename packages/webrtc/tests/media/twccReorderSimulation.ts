import { vi } from "vitest";
import type { BandwidthEstimator, TransportWideCC } from "../../src";
import { LightweightBandwidthEstimator } from "../../src";
import { ReceiverTWCC } from "../../src/media/receiver/receiverTwcc";
import { microTime } from "../../src/utils";
import {
  decodeTwccFeedback,
  twccSentInfo,
  wireTwccFeedback,
} from "./twccTestUtils";

/** One packet of a {@link TwccPath}. */
export type PathPacket = {
  sizeBytes: number;
  /** Extra delay on top of the path's base delay (reordering). */
  lateMs?: number;
  lost?: boolean;
};

/** A stream over a path without a bottleneck. */
export type TwccPath = {
  /** Extended transport-wide sequence number of the first packet. */
  firstSeq: number;
  /** Constant send interval, unless {@link sendOffsetsMs} is given. */
  intervalMs: number;
  /** Send time of each packet from the start of the stream (bursts). */
  sendOffsetsMs?: number[];
  /** Speed at which the link passes bursts on (default: at once). */
  linkBps?: number;
  /** One-way delay of media and feedback. */
  baseDelayMs: number;
  /** Offset of the receiver's 100ms feedback timer. */
  flushPhaseMs: number;
  packets: PathPacket[];
};

/** A feedback read back from the wire, as the sender receives it. */
export type PathFeedback = {
  twcc: TransportWideCC;
  /** When it reaches the sender. */
  atMs: number;
  /** Receiver flush that sent it. */
  flush: number;
  /** Only corrects packets already reported as not received. */
  correction: boolean;
};

const FLUSH_INTERVAL_MS = 100;
/** Sender clock of the first packet. */
export const START_MS = 10_000;

const sentAtMs = (path: TwccPath, index: number) =>
  START_MS + (path.sendOffsetsMs?.[index] ?? index * path.intervalMs);

/** Act: run a real `ReceiverTWCC` over the path and return its feedback. */
export function receiveOverPath(path: TwccPath): PathFeedback[] {
  let linkFreeAtMs = 0;
  const arrivals = path.packets
    .map(({ sizeBytes, lateMs = 0, lost }, i) => {
      linkFreeAtMs =
        Math.max(linkFreeAtMs, sentAtMs(path, i)) +
        (sizeBytes * 8_000) / (path.linkBps ?? Number.POSITIVE_INFINITY);
      return {
        seq: path.firstSeq + i,
        atMs: linkFreeAtMs + path.baseDelayMs + lateMs,
        lost,
      };
    })
    .filter(({ lost }) => !lost)
    .sort((a, b) => a.atMs - b.atMs);
  // ReceiverTWCC は sendRtcp の失敗を握りつぶすので、保存だけして後で直列化する
  const sent: (Omit<PathFeedback, "twcc"> & {
    packet: { serialize(): Buffer };
  })[] = [];
  let nowMs = 0;
  let flush = 0;
  let rx!: ReceiverTWCC;
  const sendRtcp = async ([packet]: {
    serialize(): Buffer;
    feedback: TransportWideCC;
  }[]) => {
    const cursor = rx.nextReportTsn;
    const behind =
      cursor === undefined
        ? 0
        : (cursor - packet!.feedback.baseSequenceNumber) & 0xffff;
    sent.push({
      packet: packet!,
      atMs: nowMs + path.baseDelayMs,
      flush,
      correction: behind > 0 && behind < 0x8000,
    });
  };
  // microTime() が模擬時刻を返すように、単調時計だけを差し替える
  const clock = vi.spyOn(process.hrtime, "bigint").mockReturnValue(0n);
  try {
    const originUs = microTime();
    const setNow = (ms: number) => {
      nowMs = ms;
      clock.mockReturnValue(
        (BigInt(Math.round(ms * 1_000)) - originUs) * 1_000n,
      );
    };
    rx = new ReceiverTWCC({ sendRtcp } as never, 1, 2);
    rx.twccRunning = false;
    const timer = rx as unknown as { sendTWCC(): void };
    let nextFlushMs = START_MS + path.flushPhaseMs;
    const flushUntil = (ms: number) => {
      for (; nextFlushMs <= ms; nextFlushMs += FLUSH_INTERVAL_MS) {
        setNow(nextFlushMs);
        flush++;
        timer.sendTWCC();
      }
    };
    for (const { seq, atMs } of arrivals) {
      flushUntil(atMs);
      setNow(atMs);
      flush++;
      rx.handleTWCC(seq & 0xffff);
    }
    flushUntil(nowMs + FLUSH_INTERVAL_MS);
  } finally {
    clock.mockRestore();
  }
  return sent.map(({ packet, ...rest }) => ({
    ...rest,
    twcc: decodeTwccFeedback(packet as never),
  }));
}

/**
 * Arrange: the feedback of a receiver that does not correct late arrivals,
 * numbered without them.
 */
export function receiveWithoutCorrections(path: TwccPath): PathFeedback[] {
  const regular = receiveOverPath(path).filter((f) => !f.correction);
  regular.forEach((f, i) => {
    f.twcc.fbPktCount = i & 0xff;
  });
  return regular;
}

/**
 * Arrange: the feedback of a receiver like werift 0.26 and older. It does not
 * correct late arrivals and starts each feedback at the first packet it
 * received, so losses between two feedbacks are not reported.
 */
export function receiveFromLegacyReceiver(path: TwccPath): PathFeedback[] {
  return receiveWithoutCorrections(path).map((f) => {
    const { packetResults, baseSequenceNumber, fbPktCount } = f.twcc;
    const first = packetResults.findIndex(({ received }) => received);
    if (first <= 0) return f;
    return {
      ...f,
      twcc: wireTwccFeedback(
        baseSequenceNumber + first,
        packetResults
          .slice(first)
          .map((r) => (r.received ? r.receivedAtMs * 1_000 : undefined)),
        fbPktCount,
      ),
    };
  });
}

/** fps, packets per frame and feedback loss of large frames. */
export const LARGE_FRAME_LOSSES: [
  fps: number,
  packetsPerFrame: number,
  lossRate: number,
][] = [
  [10, 200, 0.1],
  [10, 100, 0.2],
  [10, 200, 0.2],
  [15, 150, 0.2],
  [15, 200, 0.2],
  [10, 200, 0.3],
  [15, 100, 0.3],
  [15, 150, 0.3],
  [15, 200, 0.3],
];

/**
 * Arrange: 6 seconds of frames of 1,000 byte packets, 0.02ms apart, on the
 * whole-millisecond clock of the sender over a 40 Mbps link.
 */
export function largeFramePath(fps: number, packetsPerFrame: number): TwccPath {
  const sendOffsetsMs = Array.from(
    { length: fps * 6 * packetsPerFrame },
    (_, i) =>
      Math.floor(
        (Math.floor(i / packetsPerFrame) * 1_000) / fps +
          (i % packetsPerFrame) * 0.02,
      ),
  );
  return {
    firstSeq: 1,
    intervalMs: 1_000 / (fps * packetsPerFrame),
    sendOffsetsMs,
    linkBps: 40_000_000,
    baseDelayMs: 20,
    flushPhaseMs: 0,
    packets: sendOffsetsMs.map(() => ({ sizeBytes: 1_000 })),
  };
}

/** What the return path does to the n-th regular / correction feedback. */
export type ReturnPath = (
  n: number,
  correction: boolean,
) => { lost?: boolean; lateMs?: number };

/** Act: lose and reorder feedback on its way to the sender. */
export function disturbFeedback(
  feedbacks: PathFeedback[],
  returnPath: ReturnPath,
): PathFeedback[] {
  const counts = { regular: 0, correction: 0 };
  return feedbacks
    .map((f) => {
      const n = f.correction ? counts.correction++ : counts.regular++;
      const { lost = false, lateMs = 0 } = returnPath(n, f.correction);
      return { f: { ...f, atMs: f.atMs + lateMs }, lost };
    })
    .filter(({ lost }) => !lost)
    .map(({ f }) => f)
    .sort((a, b) => a.atMs - b.atMs);
}

/** Arrange: the receiver starts to count at 0 again from the n-th feedback. */
export function restartFeedbackCount(feedbacks: PathFeedback[], n: number) {
  feedbacks.slice(n).forEach((f, i) => {
    f.twcc.fbPktCount = i & 0xff;
  });
  return feedbacks;
}

/**
 * Act: send the path's packets with an estimator on the simulated clock and
 * deliver `feedbacks`. Returns the state after each regular feedback, so runs
 * with and without the corrections line up one to one.
 */
export function estimateOverPath<T extends BandwidthEstimator>(
  path: TwccPath,
  feedbacks: PathFeedback[],
  createEstimator: (clock: () => number) => T,
  /** Called right before each correction is delivered. */
  beforeCorrection?: (estimator: T) => void,
) {
  let nowMs = START_MS;
  const estimator = createEstimator(() => nowMs);
  let next = 0;
  let nextProcessMs = START_MS;
  const advance = (untilMs: number) => {
    for (;;) {
      const sendMs =
        next < path.packets.length ? sentAtMs(path, next) : Infinity;
      const processMs =
        estimator.processIntervalMs > 0 ? nextProcessMs : Infinity;
      const eventMs = Math.min(sendMs, processMs);
      if (eventMs > untilMs) break;
      nowMs = eventMs;
      if (processMs <= sendMs) {
        estimator.process(nowMs);
        nextProcessMs += estimator.processIntervalMs;
      } else {
        const { sizeBytes } = path.packets[next]!;
        estimator.rtpPacketSent(
          twccSentInfo(path.firstSeq + next, sizeBytes, nowMs),
        );
        next++;
      }
    }
    nowMs = untilMs;
  };
  const samples: { atMs: number; bitrate: number; score?: number }[] = [];
  const score = () =>
    (estimator as unknown as { congestionScore?: number }).congestionScore;
  for (const { twcc, atMs, correction } of feedbacks) {
    advance(atMs);
    if (correction) beforeCorrection?.(estimator);
    estimator.receiveTWCC(twcc);
    if (correction) continue;
    samples.push({
      atMs,
      bitrate: estimator.availableBitrate,
      score: score(),
    });
  }
  return { estimator, samples };
}

/**
 * Act: every rate the lightweight estimator publishes over the path, by time
 * from the start. Also repeated values, which `onAvailableBitrate` leaves out.
 */
export function publishedOverPath(path: TwccPath, feedbacks: PathFeedback[]) {
  const published: { atMs: number; bps: number }[] = [];
  estimateOverPath(path, feedbacks, (clock) => {
    class Recording extends LightweightBandwidthEstimator {
      override get availableBitrate() {
        return super.availableBitrate;
      }
      override set availableBitrate(bps: number) {
        published.push({ atMs: clock() - START_MS, bps });
        super.availableBitrate = bps;
      }
    }
    return new Recording({ clock });
  });
  return published;
}
