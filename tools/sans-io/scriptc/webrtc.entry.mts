// scriptc --lib facade for the Sans-I/O modules of packages/webrtc.
// Wraps class based APIs (mostly the GCC estimators) in number and string
// functions for the C ABI.

import {
  createWebRtcDomException,
  createWebRtcTypeError,
} from "../../../packages/webrtc/src/errors.ts";
import { uint16Add } from "../../../packages/webrtc/src/imports/commonSansIo.ts";
import {
  RtpHeader,
  RtpPacket,
} from "../../../packages/webrtc/src/imports/rtpSansIo.ts";
import { useSdesMid } from "../../../packages/webrtc/src/media/extension/rtpExtension.ts";
import { CumulativeResult } from "../../../packages/webrtc/src/media/sender/cumulativeResult.ts";
import { TwccFeedbackAdapter } from "../../../packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts";
import { RetransmissionHistory } from "../../../packages/webrtc/src/media/sender/retransmissionHistory.ts";
import { stripUnsupportedConstraints } from "../../../packages/webrtc/src/media/trackConstraints.ts";
import { parseCandidateAttribute } from "../../../packages/webrtc/src/transport/iceCandidateAttribute.ts";
import { CompatibilityOptionValues } from "../../../packages/webrtc/src/api/compatibilityOptions.ts";
import { WrittenRtpTimeline } from "../../../packages/webrtc/src/media/sender/writtenTimeline.ts";
import {
  POLYFILL_GLOBAL_CONSTRUCTORS,
  PolyfillTargets,
  resolvePolyfillTargets,
} from "../../../packages/webrtc/src/polyfill/targets.ts";
import { bindTrackStop } from "../../../packages/webrtc/src/polyfill/trackStop.ts";
import { toDOMString, toEnum } from "../../../packages/webrtc/src/webidl.ts";
import { useNACK } from "../../../packages/webrtc/src/media/extension/rtcpFeedback.ts";
import {
  cloneCodecParameters,
  useOPUS,
  useVP8,
} from "../../../packages/webrtc/src/media/codec.ts";
import {
  RTCRtcpParameters,
  RTCRtpCodingParameters,
  RTCRtpHeaderExtensionParameters,
  RTCRtpRtxParameters,
  RTCRtpSimulcastParameters,
} from "../../../packages/webrtc/src/media/parameters.ts";
import {
  parseUserAgentOption,
  resolveInstalledUserAgent,
} from "../../../packages/webrtc/src/polyfill/browserIdentity.ts";
import { shouldInstallMediaDevices } from "../../../packages/webrtc/src/polyfill/existingMediaDevices.ts";
import {
  kindFromMimeType,
  rtpCodecFromMimeType,
} from "../../../packages/webrtc/src/polyfill/rtpCodec.ts";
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
import { IceRestartRequest } from "../../../packages/webrtc/src/negotiation/iceRestartRequest.ts";
import { ridRouteKey } from "../../../packages/webrtc/src/negotiation/internalState.ts";
import {
  ConnectionStates,
  SignalingStates,
} from "../../../packages/webrtc/src/types/domain.ts";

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

/** User-Agent the polyfill installs over `current` (empty string: keep it). */
export function installedUserAgent(current: string, explicit: string): string {
  return (
    resolveInstalledUserAgent(
      current,
      parseUserAgentOption(explicit === "" ? undefined : explicit),
    ) ?? ""
  );
}

/** 1 when the polyfill installs navigator.mediaDevices over a missing one. */
export function installsMissingMediaDevices(): number {
  return shouldInstallMediaDevices(undefined, "noop") === "install" ? 1 : 0;
}

/** Index of a signaling / connection state name (-1 when unknown). */
export function stateIndex(name: string): number {
  for (let i = 0; i < SignalingStates.length; i++) {
    if (SignalingStates[i] === name) return i;
  }
  for (let i = 0; i < ConnectionStates.length; i++) {
    if (ConnectionStates[i] === name) return uint16Add(100, i);
  }
  return -1;
}

/** Codec string (`name/clockRate[/2]`) of the polyfill codec for `mimeType`. */
export function codecFromMimeTypeStr(mimeType: string): string {
  const codec = rtpCodecFromMimeType({ mimeType });
  return `${kindFromMimeType(mimeType)}:${cloneCodecParameters(codec).str}`;
}

export function defaultCodecsSummary(): string {
  const opus = useOPUS();
  const vp8 = useVP8({ payloadType: 96 });
  return `${opus.str}:${opus.contentType}:${vp8.name}:${vp8.payloadType}`;
}

/** Fields of the parameter classes built from plain props. */
export function parametersSummary(ssrc: number, rid: string): string {
  const rtcp = new RTCRtcpParameters({ ssrc, cname: "c" });
  const coding = new RTCRtpCodingParameters({
    ssrc,
    payloadType: 96,
    rtx: new RTCRtpRtxParameters({ ssrc: ssrc + 1 }),
  });
  const extension = new RTCRtpHeaderExtensionParameters({ id: 1, uri: "u" });
  const simulcast = new RTCRtpSimulcastParameters({ rid, direction: "send" });
  return `${rtcp.mux}:${coding.rtx?.ssrc ?? 0}:${extension.id}:${simulcast.rid}`;
}

/** Ufrags an ICE restart replaces when the current description has one m-line per ufrag. */
export function iceRestartReplacing(ufrag: string, settleWith: string): number {
  const request = new IceRestartRequest();
  request.request({
    media: [{ port: 9, iceParams: { usernameFragment: ufrag } }],
  });
  const replacing = request.replacing.size;
  request.settle({
    media: [{ port: 9, iceParams: { usernameFragment: settleWith } }],
  });
  return replacing + (request.requested ? 10 : 0);
}

/** Length of the RID route key for `mid` and `rid`. */
export function ridRouteKeyLength(mid: string, rid: string): number {
  return ridRouteKey(mid, rid).length;
}

/** `name: message` of the DOMException werift throws for `InvalidStateError`. */
export function invalidStateException(message: string): string {
  const error = createWebRtcDomException("InvalidStateError", message);
  return `${error.name}: ${error.message}`;
}

export function typeErrorMessage(message: string): string {
  return createWebRtcTypeError(message).message;
}

export function rtpExtensionMidUri(): string {
  return useSdesMid().uri;
}

export function cumulativeResultReceiveBitrate(
  size: number,
  recvMs: number,
): number {
  const result = new CumulativeResult();
  result.addPacket(size, 0, 0);
  result.addPacket(size, 20, recvMs);
  return result.receiveBitrate;
}

export function twccFeedbackAdapterSends(wideSeq: number, nowMs: number): number {
  const adapter = new TwccFeedbackAdapter(1000);
  const extSeq = adapter.onSent({
    wideSeq,
    size: 100,
    sendingAtMs: nowMs,
    sentAtMs: nowMs,
  });
  adapter.prune(nowMs + 1);
  return extSeq + adapter.size;
}

export function retransmissionHistoryHit(seq: number, nowMs: number): number {
  const history = new RetransmissionHistory({ maxPackets: 8 });
  const packet = new RtpPacket(
    new RtpHeader({ sequenceNumber: seq }),
    Buffer.alloc(0),
  );
  history.put(packet, nowMs);
  return history.getForRetransmission(seq, nowMs) === packet
    ? history.getStats().hits
    : 0;
}

export function strippedConstraintsDevice(deviceId: string): string {
  const value = stripUnsupportedConstraints({
    deviceId,
    width: 1,
    advanced: [{ deviceId: "b", height: 2 }],
  }).deviceId;
  return typeof value === "string" ? value : "";
}

export function parsedCandidateIp(raw: string): string {
  return parseCandidateAttribute(raw)?.ip ?? "";
}

export function compatibilityOptionCount(): number {
  return Object.keys(CompatibilityOptionValues).length;
}

export function writtenTimelineRewriteStep(
  from: number,
  step: number,
  input: number,
): number {
  const timeline = new WrittenRtpTimeline();
  timeline.switchFrom(from, step);
  timeline.written(input);
  const rewritten = timeline.rewriteFor(input);
  timeline.sent(input, input + step);
  return rewritten ? rewritten.step : -1;
}

export function polyfillTargetSummary(): string {
  const install = resolvePolyfillTargets(undefined);
  return `${POLYFILL_GLOBAL_CONSTRUCTORS.length}:${install(PolyfillTargets.RTCPeerConnection)}`;
}

export function trackStopBinderAvailable(): number {
  return bindTrackStop.length;
}

export function webidlEnumValue(value: string): string {
  return toEnum(value, ["a", "b"], "facade") ?? toDOMString(value, "facade");
}
