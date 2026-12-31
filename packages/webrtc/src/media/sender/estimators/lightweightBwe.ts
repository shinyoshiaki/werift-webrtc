import { Event } from "../../../imports/common";
import { Int, type TransportWideCC } from "../../../imports/rtp";
import { milliTime } from "../../../utils";
import type { BandwidthEstimator, SentInfo } from "../bandwidthEstimator";
import {
  BandwidthEstimatorNoopHooks,
  setAvailableBitrateIfChanged,
} from "../bandwidthEstimator";
import { CumulativeResult } from "../cumulativeResult";
import { TwccFeedbackAdapter } from "./twccFeedbackAdapter";

const COUNTER_MAX = 20;
const SCORE_MAX = 10;
/**
 * Time-based sent-info window. Prefer this over a sequence-count cap so a
 * high packet rate plus delayed TWCC still matches (parent-ticket default
 * estimator must stay backward compatible).
 */
const kLightweightSentInfoMaxAgeMs = 10_000;
/** A measurement that got no rate within this time starts over. */
const kMeasurementTimeoutMs = 1_000;
/** The same with missing feedback, while enough packets are reported. */
const kGapMeasurementTimeoutMs = 3_000;

/**
 * Lightweight cumulative min(send, recv) bandwidth estimator (mediasoup-inspired).
 *
 * This is the **default** send-side BWE used by {@link RTCRtpSender}: no
 * probing, pacing or process timer, only the TWCC-observed send and receive
 * rates. Implements {@link BandwidthEstimator}; congestion-related events are
 * specific to this estimator and are not part of the shared interface. GCC send-path hooks (probe, pacing,
 * RTT, process interval) are no-ops so {@link RTCRtpSender} can call them
 * unconditionally.
 *
 * Only packets reported in order count toward the rates: a packet that a later
 * feedback corrects to received does not. When feedback does not arrive, only
 * whole video frames count, and the packets it covered as far as the others were
 * received (see `CumulativeResult`).
 *
 * @see CumulativeResult
 */
export class LightweightBandwidthEstimator
  extends BandwidthEstimatorNoopHooks
  implements BandwidthEstimator
{
  congestion = false;

  /**
   * Recommended available send bitrate in **bps**.
   * Notifies {@link onAvailableBitrate} only when the value changes.
   */
  /** @internal */
  _availableBitrate = 0;

  /**
   * Fires when recommended send bitrate (**bps**) changes.
   * @see BandwidthEstimator.onAvailableBitrate
   */
  readonly onAvailableBitrate = new Event<[number]>();

  /** Lightweight-only: whether congestion is considered active. */
  readonly onCongestion = new Event<[boolean]>();
  /** Lightweight-only: congestion score 1–10 (higher is worse). */
  readonly onCongestionScore = new Event<[number]>();

  private congestionCounter = 0;
  private cumulativeResult = new CumulativeResult();
  /**
   * Send history + feedback normalization shared with GCC. Each sent packet
   * is counted as received at most once, even across corrective feedback.
   */
  private feedbackAdapter = new TwccFeedbackAdapter(
    kLightweightSentInfoMaxAgeMs,
  );
  private _congestionScore = 1;
  private readonly clock: () => number;

  /**
   * @param options.clock Optional sender clock for unit tests. Must match the
   *   domain of {@link SentInfo.sendingAtMs} / {@link SentInfo.sentAtMs} used
   *   with this instance. Production omits this (defaults to
   *   {@link milliTime}).
   */
  constructor(options?: { clock?: () => number }) {
    super();
    this.clock = options?.clock ?? milliTime;
  }

  /** 1–10; larger means worse congestion (lightweight-specific). */
  get congestionScore() {
    return this._congestionScore;
  }
  set congestionScore(v: number) {
    // Change-only: do not re-fire when the score is unchanged.
    if (v === this._congestionScore) return;
    this._congestionScore = v;
    this.onCongestionScore.execute(v);
  }

  get availableBitrate() {
    return this._availableBitrate;
  }
  set availableBitrate(v: number) {
    setAvailableBitrateIfChanged(this, v);
  }

  receiveTWCC(feedback: TransportWideCC) {
    // With BUNDLE, TWCC is fanned out to every sender on the transport. A
    // feedback that matches none of this sender's packets is not about this
    // sender: ignore it like GCC does, so an idle sender does not count it
    // toward congestion (develop only ever delivered the sender's own TWCC).
    const nowMs = this.clock();
    const received = this.feedbackAdapter.onFeedback(feedback, nowMs);
    // Measure only packets reported in order. A late one (a correction, or a
    // reordered feedback) was sent in an interval that is usually measured by
    // now: it would stretch the send time back over that interval without the
    // bytes sent in it, and the rate would come out far too low.
    const packets = received.filter((packet) => !packet.late);
    const { forward, missing, unconfirmed, previous } =
      this.feedbackAdapter.order;
    // The same holds for a correction whose loss report did not arrive, which
    // only the feedback after it reveals.
    if (forward && previous === "correction") this.cumulativeResult.restore();
    if (packets.length === 0) {
      if (unconfirmed) this.cumulativeResult.mark();
      this.cumulativeResult.addMissing(missing);
      return;
    }

    let elapsedMs = nowMs - this.cumulativeResult.firstPacketSentAtMs;
    // With missing feedback it can take longer until enough time is measured,
    // although the packets arrive: that is no congestion, measure on for a while.
    const { hasGap, addedPackets } = this.cumulativeResult;
    const timeoutMs =
      hasGap && addedPackets >= 20
        ? kGapMeasurementTimeoutMs
        : kMeasurementTimeoutMs;
    if (elapsedMs > timeoutMs) {
      this.cumulativeResult.timeout();
      // The old time must not pass for that of the new measurement.
      if (hasGap) elapsedMs = 0;

      // Congestion may be occurring.

      if (this.congestionCounter < COUNTER_MAX) {
        this.congestionCounter++;
      } else if (this.congestionScore < SCORE_MAX) {
        this.congestionScore++;
      }

      if (this.congestionCounter >= COUNTER_MAX && !this.congestion) {
        this.congestion = true;
        this.onCongestion.execute(this.congestion);
      }
    }

    // An unconfirmed feedback may be such a correction: publish without it.
    if (unconfirmed) {
      this.publishBitrate(elapsedMs);
      this.cumulativeResult.mark();
    }
    this.cumulativeResult.addMissing(missing);

    for (const { received, recvMs, sent } of packets) {
      if (!received) {
        this.cumulativeResult.addLost(sent.size, sent.sendingAtMs);
      } else if (recvMs !== undefined) {
        // Timing sample only: ReceivedWithoutDelta carries no recvMs
        // (recvMs === 0 is a valid time, not falsy).
        this.cumulativeResult.addPacket(sent.size, sent.sendingAtMs, recvMs);
      }
    }

    if (!unconfirmed) this.publishBitrate(elapsedMs);
  }

  /** Publish the measured rate once it covers enough packets and time. */
  private publishBitrate(elapsedMs: number) {
    const { numPackets, hasGap, sendIntervalMs, sendBitrate, receiveBitrate } =
      this.cumulativeResult;
    // Time without reports does not count: next to it, a few video frames
    // could otherwise pass for a rate measured over their few milliseconds.
    const measuredMs = hasGap ? sendIntervalMs : elapsedMs;
    if (measuredMs >= 100 && numPackets >= 20) {
      const bitrate = Math.min(sendBitrate, receiveBitrate);
      // All packets sent (or received) at once: measure on until time passes.
      if (!Number.isFinite(bitrate) || bitrate <= 0) return;
      this.availableBitrate = bitrate;
      this.cumulativeResult.next();

      if (this.congestionCounter > -COUNTER_MAX) {
        const maxBonus = Int(COUNTER_MAX / 2) + 1;
        const minBonus = Int(COUNTER_MAX / 4) + 1;
        const bonus =
          maxBonus - ((maxBonus - minBonus) / 10) * this.congestionScore;

        this.congestionCounter = this.congestionCounter - bonus;
      }

      if (this.congestionCounter <= -COUNTER_MAX) {
        if (this.congestionScore > 1) {
          this.congestionScore--;
          this.onCongestion.execute(false);
        }
        this.congestionCounter = 0;
      }

      if (this.congestionCounter <= 0 && this.congestion) {
        this.congestion = false;
        this.onCongestion.execute(this.congestion);
      }
    }
  }

  rtpPacketSent(sentInfo: SentInfo) {
    this.feedbackAdapter.onSent(sentInfo);
    this.cumulativeResult.packetSent(sentInfo.sendingAtMs);
  }

  reset() {
    this.congestion = false;
    this.congestionCounter = 0;
    this._congestionScore = 1;
    this._availableBitrate = 0;
    this.cumulativeResult.reset();
    this.feedbackAdapter.reset();
  }

  dispose() {
    this.onAvailableBitrate.allUnsubscribe();
    this.onCongestion.allUnsubscribe();
    this.onCongestionScore.allUnsubscribe();
    this.disposeNoopHooks();
    this.reset();
  }
}

/**
 * @deprecated Renamed to {@link LightweightBandwidthEstimator}. Kept so
 * existing `new SenderBandwidthEstimator()` / `instanceof` code keeps working.
 */
export const SenderBandwidthEstimator = LightweightBandwidthEstimator;
/** @deprecated Renamed to {@link LightweightBandwidthEstimator}. */
export type SenderBandwidthEstimator = LightweightBandwidthEstimator;

/** True when the estimator is the lightweight (default) implementation. */
export function isLightweightBandwidthEstimator(
  e: BandwidthEstimator,
): e is LightweightBandwidthEstimator {
  return e instanceof LightweightBandwidthEstimator;
}
