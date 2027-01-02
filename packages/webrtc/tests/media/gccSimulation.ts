import { seededRandom } from "../../../pbt/src";
import { type BandwidthEstimator, GccBandwidthEstimator } from "../../src";
import { twccSentInfo, wireTwccFeedback } from "./twccTestUtils";

/**
 * Arrange utilities for spec-level GCC control-response tests.
 *
 * A deterministic, millisecond-step model of one sender behind a bottleneck:
 * a FIFO queue with a byte limit drains at `capacityBps`, then adds
 * `baseDelayMs`; random loss is applied after the queue. The receiver emits
 * wire-accurate TWCC (250µs quantization) every `feedbackIntervalMs`, which
 * reaches the sender after the same one-way delay. Probe clusters requested by
 * the estimator are filled with probe-tagged padding, like `RTCRtpSender`.
 *
 * Selected packets can arrive late; once reported as not received, they are
 * corrected in a feedback of their own, like `ReceiverTWCC` does.
 *
 * This checks *what* GCC does (back off under congestion, ramp up when the
 * link is free, react to loss / missing feedback), not libwebrtc's exact
 * order of operations or boundary values.
 */

export type GccLink = {
  capacityBps: number;
  baseDelayMs: number;
  /** Bottleneck queue size; packets arriving to a full queue are dropped. */
  queueLimitBytes: number;
  /** Random loss after the queue (0–1). */
  lossRate?: number;
};

export type GccPhase = {
  durationMs: number;
  link: GccLink;
  /**
   * Media rate in bps, or `"follow"` for an application that sends at the
   * estimator's recommended bitrate (`availableBitrate`).
   */
  source: number | "follow";
  /** When false, TWCC feedback is not delivered (feedback stall). */
  feedback?: boolean;
};

export type GccScenario = {
  startBps: number;
  minBps?: number;
  maxBps?: number;
  phases: GccPhase[];
  packetBytes?: number;
  feedbackIntervalMs?: number;
  seed?: number;
  /** Extra delay (ms) of the n-th media / probe packet, past the bottleneck. */
  lateMs?: (n: number, isProbe: boolean) => number;
  /** When false, the receiver does not correct late arrivals. */
  corrections?: boolean;
  /** Lose the n-th regular feedback. */
  loseFeedback?: (n: number) => boolean;
  /** Build the estimator under test (default: GCC with the sim clock). */
  createEstimator?: (
    clock: () => number,
    startBps: number,
  ) => BandwidthEstimator;
};

export type GccSimulationResult = {
  estimator: BandwidthEstimator;
  /** Every `onAvailableBitrate` notification with its sim time. */
  events: { tMs: number; bps: number }[];
  /** Recommended bitrate at the end of each phase. */
  phaseEndBps: number[];
  /** Media + probe packets dropped by the bottleneck queue, per phase. */
  queueDrops: number[];
  /** Recommended bitrate sampled every 100ms. */
  samples: { tMs: number; bps: number }[];
  /** Probe-tagged padding packets sent. */
  probePackets: number;
  /** Corrections of late arrivals delivered. */
  corrections: number;
};

type InFlight = {
  ext: number;
  arrivalMs: number | undefined;
};

const kStartMs = 10_000;
const kProbePacketBytes = 224;

/**
 * Arrange: an application follows GCC from 300 kbps on a free 5 Mbps path, and
 * only the probe packet at `position` arrives `lateMs` late.
 */
export function lateProbeScenario(
  position: number,
  lateMs: number,
  durationMs: number,
): GccScenario {
  return {
    startBps: 300_000,
    lateMs: (n, isProbe) => (isProbe && n === position ? lateMs : 0),
    phases: [
      {
        durationMs,
        link: {
          capacityBps: 5_000_000,
          baseDelayMs: 30,
          queueLimitBytes: 60_000,
        },
        source: "follow",
      },
    ],
  };
}

/** Act: run the scenario and return the estimator's observable output. */
export function runGccSimulation(scenario: GccScenario): GccSimulationResult {
  const packetBytes = scenario.packetBytes ?? 1_200;
  const feedbackIntervalMs = scenario.feedbackIntervalMs ?? 50;
  const rng = seededRandom(scenario.seed ?? 1);
  let nowMs = kStartMs;
  const clock = () => nowMs;
  const estimator =
    scenario.createEstimator?.(clock, scenario.startBps) ??
    new GccBandwidthEstimator(scenario.startBps, { clock });
  if (estimator instanceof GccBandwidthEstimator) {
    estimator.setBitrates(
      scenario.minBps ?? 0,
      scenario.startBps,
      scenario.maxBps ?? Number.POSITIVE_INFINITY,
    );
  }
  estimator.setNetworkAvailable(true);

  const events: { tMs: number; bps: number }[] = [];
  estimator.onAvailableBitrate.subscribe((bps) =>
    events.push({ tMs: nowMs - kStartMs, bps }),
  );

  let nextExt = 1;
  let linkFreeAtMs = nowMs;
  const queue: { departMs: number; bytes: number }[] = [];
  const inFlight: InFlight[] = [];
  let reportedUpTo = 0;
  const pendingFeedback: {
    atMs: number;
    build: () => ReturnType<typeof wireTwccFeedback>;
  }[] = [];
  let mediaCredit = 0;
  let probePackets = 0;
  let mediaPackets = 0;
  let fbCount = 0;
  let regularFeedbacks = 0;
  let corrections = 0;
  /** Reported as not received, but still on the way. */
  let missing: { ext: number; arrivalMs: number }[] = [];

  const phaseEndBps: number[] = [];
  const queueDrops: number[] = [];
  const samples: { tMs: number; bps: number }[] = [];

  const queuedBytes = () => {
    while (queue.length > 0 && queue[0].departMs <= nowMs) queue.shift();
    return queue.reduce((sum, q) => sum + q.bytes, 0);
  };

  const recommended = () =>
    estimator.availableBitrate > 0
      ? estimator.availableBitrate
      : scenario.startBps;

  for (const phase of scenario.phases) {
    let drops = 0;
    const send = (bytes: number, probeClusterId?: number) => {
      const ext = nextExt++;
      estimator.rtpPacketSent(
        twccSentInfo(ext, bytes, nowMs, {
          probeClusterId,
          isProbation: probeClusterId !== undefined,
        }),
      );
      let arrivalMs: number | undefined;
      if (queuedBytes() + bytes > phase.link.queueLimitBytes) {
        drops++;
      } else {
        const departMs =
          Math.max(nowMs, linkFreeAtMs) +
          (bytes * 8 * 1000) / phase.link.capacityBps;
        linkFreeAtMs = departMs;
        queue.push({ departMs, bytes });
        if (!rng.chance(phase.link.lossRate ?? 0)) {
          const isProbe = probeClusterId !== undefined;
          arrivalMs =
            departMs +
            phase.link.baseDelayMs +
            (scenario.lateMs?.(
              isProbe ? probePackets : mediaPackets,
              isProbe,
            ) ?? 0);
        }
      }
      if (probeClusterId === undefined) mediaPackets++;
      inFlight.push({ ext, arrivalMs });
    };

    const endMs = nowMs + phase.durationMs;
    for (; nowMs < endMs; nowMs++) {
      const elapsed = nowMs - kStartMs;
      if (
        estimator.processIntervalMs > 0 &&
        elapsed % estimator.processIntervalMs === 0
      ) {
        estimator.process(nowMs);
      }

      // Media at the source rate (token bucket, 1ms granularity).
      const rateBps = phase.source === "follow" ? recommended() : phase.source;
      mediaCredit += rateBps / 8 / 1000;
      while (mediaCredit >= packetBytes) {
        mediaCredit -= packetBytes;
        send(packetBytes);
      }

      // Probe padding while a cluster asks for it (at most 4 per ms).
      for (let i = 0; i < 4; i++) {
        if (!estimator.shouldTagProbePacket()) break;
        if (estimator.pendingProbePaddingPackets(kProbePacketBytes) <= 0) break;
        const reservation = estimator.reserveOutgoingProbe(nowMs);
        if (!reservation || reservation.nextSendTimeMs > nowMs) break;
        send(kProbePacketBytes, reservation.clusterId);
        probePackets++;
      }

      // Receiver: periodic TWCC over the contiguous range seen so far.
      if (elapsed % feedbackIntervalMs === 0) {
        const arrived = missing.filter((p) => p.arrivalMs <= nowMs);
        missing = missing.filter((p) => p.arrivalMs > nowMs);
        for (let i = 0; i < arrived.length; ) {
          // One correction per contiguous run.
          let end = i + 1;
          while (arrived[end]?.ext === arrived[end - 1]!.ext + 1) end++;
          const run = arrived.slice(i, end);
          i = end;
          const count = fbCount++ & 0xff;
          if (phase.feedback === false) continue;
          corrections++;
          pendingFeedback.push({
            atMs: nowMs + phase.link.baseDelayMs,
            build: () =>
              wireTwccFeedback(
                run[0]!.ext,
                run.map((p) => Math.round(p.arrivalMs * 1000)),
                count,
              ),
          });
        }
        let last = reportedUpTo;
        for (const p of inFlight) {
          if (
            p.ext > reportedUpTo &&
            p.arrivalMs !== undefined &&
            p.arrivalMs <= nowMs
          ) {
            last = Math.max(last, p.ext);
          }
        }
        if (last > reportedUpTo) {
          const window = inFlight.filter(
            (p) => p.ext > reportedUpTo && p.ext <= last,
          );
          const base = reportedUpTo + 1;
          const recvUs = window.map((p) =>
            p.arrivalMs !== undefined && p.arrivalMs <= nowMs
              ? Math.round(p.arrivalMs * 1000)
              : undefined,
          );
          if (scenario.corrections !== false) {
            for (const { ext, arrivalMs } of window) {
              if (arrivalMs !== undefined && arrivalMs > nowMs) {
                missing.push({ ext, arrivalMs });
              }
            }
          }
          reportedUpTo = last;
          const count = fbCount++ & 0xff;
          const lost = scenario.loseFeedback?.(regularFeedbacks++) ?? false;
          if (phase.feedback !== false && !lost) {
            pendingFeedback.push({
              atMs: nowMs + phase.link.baseDelayMs,
              build: () => wireTwccFeedback(base, recvUs, count),
            });
          }
          while (inFlight.length > 0 && inFlight[0].ext <= reportedUpTo) {
            inFlight.shift();
          }
        }
      }

      while (pendingFeedback.length > 0 && pendingFeedback[0].atMs <= nowMs) {
        estimator.receiveTWCC(pendingFeedback.shift()!.build());
      }

      if (elapsed % 100 === 0) {
        samples.push({ tMs: elapsed, bps: estimator.availableBitrate });
      }
    }
    phaseEndBps.push(estimator.availableBitrate);
    queueDrops.push(drops);
  }

  return {
    estimator,
    events,
    phaseEndBps,
    queueDrops,
    samples,
    probePackets,
    corrections,
  };
}

/** Recommended bitrate at sim time `tMs` (last sample at or before it). */
export function bitrateAt(result: GccSimulationResult, tMs: number): number {
  let bps = 0;
  for (const s of result.samples) {
    if (s.tMs > tMs) break;
    bps = s.bps;
  }
  return bps;
}
