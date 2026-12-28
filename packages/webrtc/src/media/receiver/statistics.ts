import { int, uint16Gt } from "../../imports/commonSansIo";
import type { RtpPacket } from "../../imports/rtp";
import { getStatsTimestamp } from "../stats";

// from aiortc

/** Largest cumulative loss of a reception report block (signed 24 bits). */
const MAX_CUMULATIVE_LOST = 0x7fffff;

export class StreamStatistics {
  base_seq?: number;
  max_seq?: number;
  cycles = 0;
  packets_received = 0;
  bytesReceived = 0;
  headerBytesReceived = 0;
  lastPacketReceivedTimestamp?: number;

  // # jitter
  readonly clockRate: number;
  jitter_q4 = 0;
  private last_arrival?: number;
  private last_timestamp?: number;

  // # fraction lost
  expected_prior = 0;
  received_prior = 0;

  constructor(clockRate: number) {
    this.clockRate = clockRate;
  }

  /**
   * @param now arrival time in seconds. The default comes from the monotonic
   * clock, so a system clock correction does not count as jitter.
   */
  add(packet: RtpPacket, now?: number) {
    const inOrder =
      this.max_seq == undefined ||
      uint16Gt(packet.header.sequenceNumber, this.max_seq);
    this.packets_received++;
    this.bytesReceived += packet.payload.length;
    this.headerBytesReceived += packet.header.serializeSize;
    this.lastPacketReceivedTimestamp = getStatsTimestamp();

    if (this.base_seq == undefined) {
      this.base_seq = packet.header.sequenceNumber;
    }

    if (inOrder) {
      const arrival = int(
        (now ?? this.lastPacketReceivedTimestamp / 1000) * this.clockRate,
      );

      if (
        this.max_seq != undefined &&
        packet.header.sequenceNumber < this.max_seq
      ) {
        this.cycles += 1 << 16;
      }
      this.max_seq = packet.header.sequenceNumber;

      if (
        packet.header.timestamp !== this.last_timestamp &&
        this.packets_received > 1
      ) {
        // Reduce the transit difference to 32 bits, not the timestamp delta
        // alone: the delta exceeds 2^31 after a long pause (RFC 3550 A.8).
        const transitDelta =
          arrival -
          (this.last_arrival ?? 0) -
          (packet.header.timestamp - (this.last_timestamp ?? 0));
        const diff = Math.abs(transitDelta | 0);
        // Not `>> 4`: jitter_q4 can reach 2^35, past the int32 range.
        this.jitter_q4 += diff - Math.floor((this.jitter_q4 + 8) / 16);
      }

      this.last_arrival = arrival;
      this.last_timestamp = packet.header.timestamp;
    }
  }

  get fraction_lost() {
    const expected_interval = this.packets_expected - this.expected_prior;
    this.expected_prior = this.packets_expected;
    const received_interval = this.packets_received - this.received_prior;
    this.received_prior = this.packets_received;
    const lost_interval = expected_interval - received_interval;
    if (expected_interval == 0 || lost_interval <= 0) {
      return 0;
    } else {
      // Not `<< 8`: it overflows int32 from 2^23 lost packets.
      return Math.floor((lost_interval * 256) / expected_interval);
    }
  }

  get jitter() {
    return Math.floor(this.jitter_q4 / 16);
  }

  get packets_expected() {
    return this.cycles + (this.max_seq ?? 0) - (this.base_seq ?? 0) + 1;
  }

  get packets_lost() {
    const lost = this.packets_expected - this.packets_received;
    return lost < 0 ? 0 : lost;
  }

  /**
   * Loss and sequence fields of a reception report block (RFC 3550 §6.4.1),
   * within the range of their wire fields. Reading them starts the next
   * `fractionLost` interval.
   */
  takeReceptionReport() {
    return {
      fractionLost: this.fraction_lost,
      packetsLost: Math.min(this.packets_lost, MAX_CUMULATIVE_LOST),
      // Sequence number cycles in the upper 16 bits.
      highestSequence: (this.cycles + (this.max_seq ?? 0)) >>> 0,
      jitter: this.jitter,
    };
  }
}
