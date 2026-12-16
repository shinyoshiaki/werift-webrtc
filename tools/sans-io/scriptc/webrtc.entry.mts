// scriptc --lib facade for the Sans-I/O modules of packages/webrtc.
// Wraps class based APIs (mostly the GCC estimators) in number and string
// functions for the C ABI.

import { useNACK } from "../../../packages/webrtc/src/media/extension/rtcpFeedback.ts";
import {
  type AckedPacketSample,
  AcknowledgedBitrateEstimator,
} from "../../../packages/webrtc/src/media/sender/estimators/gcc/acknowledgedBitrateEstimator.ts";
import { AimdRateControl } from "../../../packages/webrtc/src/media/sender/estimators/gcc/aimdRateControl.ts";
import { AlrDetector } from "../../../packages/webrtc/src/media/sender/estimators/gcc/alrDetector.ts";
import { maxProbeBitrateBps } from "../../../packages/webrtc/src/media/sender/estimators/gcc/bandwidthLimitedCause.ts";
import { kDefaultStartBitrateBps } from "../../../packages/webrtc/src/media/sender/estimators/gcc/constants.ts";
import { InterArrivalDelta } from "../../../packages/webrtc/src/media/sender/estimators/gcc/interArrivalDelta.ts";
import { IntervalBudget } from "../../../packages/webrtc/src/media/sender/estimators/gcc/intervalBudget.ts";
import { LinkCapacityEstimator } from "../../../packages/webrtc/src/media/sender/estimators/gcc/linkCapacityEstimator.ts";
import { LossBasedBwe } from "../../../packages/webrtc/src/media/sender/estimators/gcc/lossBasedBwe.ts";
import { OveruseDetector } from "../../../packages/webrtc/src/media/sender/estimators/gcc/overuseDetector.ts";
import { ProbeController } from "../../../packages/webrtc/src/media/sender/estimators/gcc/probeController.ts";
import { RttBasedBackoff } from "../../../packages/webrtc/src/media/sender/estimators/gcc/rttBasedBackoff.ts";
import { TrendlineEstimator } from "../../../packages/webrtc/src/media/sender/estimators/gcc/trendlineEstimator.ts";
import { SenderReportHistory } from "../../../packages/webrtc/src/media/sender/senderReportHistory.ts";

export function nackFeedbackType(): string {
  return useNACK().type;
}

/** One packet per 20 ms at `bytesPerPacket`; returns the acknowledged bitrate (bps). */
export function acknowledgedBitrateBps(
  bytesPerPacket: number,
  packets: number,
): number {
  const estimator = new AcknowledgedBitrateEstimator();
  const samples: AckedPacketSample[] = [];
  for (let i = 0; i < packets; i++) {
    samples.push({
      receiveTimeMs: i * 20 + 50,
      sendTimeMs: i * 20,
      sizeBytes: bytesPerPacket,
    });
  }
  estimator.incomingPacketFeedbackVector(samples);
  return estimator.bitrate();
}

/** Delay-based path: inter-arrival -> trendline -> overuse detector -> AIMD. */
export function delayBasedTargetBps(
  packets: number,
  recvSpacingMs: number,
): number {
  const interArrival = new InterArrivalDelta();
  const trendline = new TrendlineEstimator();
  const detector = new OveruseDetector();
  const aimd = new AimdRateControl();
  const capacity = new LinkCapacityEstimator();
  aimd.setStartBitrate(kDefaultStartBitrateBps);
  let target = kDefaultStartBitrateBps;
  for (let i = 0; i < packets; i++) {
    const sendMs = i * 10;
    const recvMs = i * recvSpacingMs + 30;
    const deltas = interArrival.computeDeltas(sendMs, recvMs, 1200);
    if (deltas) {
      const offset = trendline.update(
        deltas.recvDeltaMs,
        deltas.sendDeltaMs,
        recvMs,
      );
      const usage = detector.detect(offset, recvMs);
      if (usage === "overuse") capacity.onOveruseDetected(target);
      target = aimd.update(usage, target, recvMs);
    }
  }
  return target;
}

export function lossBasedEstimateBps(
  lossFraction: number,
  delayBasedBps: number,
): number {
  const bwe = new LossBasedBwe();
  bwe.setBandwidthEstimate(delayBasedBps);
  bwe.update(lossFraction, delayBasedBps);
  return bwe.getLossBasedResult().bandwidthEstimateBps;
}

export function initialProbeCount(startBps: number, maxBps: number): number {
  const controller = new ProbeController();
  controller.onNetworkAvailability(true, 0);
  return controller.setBitrates(30_000, startBps, maxBps, 0).length;
}

export function alrBudgetRatio(bytes: number, bitrateBps: number): number {
  const detector = new AlrDetector();
  detector.setEstimatedBitrate(bitrateBps);
  detector.onBytesSent(bytes, 0);
  detector.onBytesSent(bytes, 100);
  const budget = new IntervalBudget();
  budget.setTargetRateKbps(bitrateBps / 1000);
  budget.increaseBudget(100);
  budget.useBudget(bytes);
  return budget.budgetRatio();
}

export function correctedRttMs(rttMs: number): number {
  const backoff = new RttBasedBackoff();
  backoff.updatePropagationRtt(0, rttMs);
  backoff.onSentPacket(10);
  return backoff.correctedRttMs();
}

export function maxProbeBps(estimatedBps: number): number {
  return maxProbeBitrateBps("delay_based_limited", estimatedBps);
}

/** Records one SR at `sentAtSec` and returns the RTT (seconds, -1 if unmatched) of a report block received at `nowSec`. */
export function senderReportRttSec(
  lsr: number,
  sentAtSec: number,
  dlsr: number,
  nowSec: number,
): number {
  const history = new SenderReportHistory();
  history.record(lsr, sentAtSec);
  return history.roundTripTime(lsr, dlsr, nowSec) ?? -1;
}
