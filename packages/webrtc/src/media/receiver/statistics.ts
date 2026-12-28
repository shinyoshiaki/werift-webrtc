import { int, uint16Add, uint16Gt } from "../../imports/commonSansIo";
import type { RtpPacket } from "../../imports/rtp";
import { getStatsTimestamp } from "../stats";

// from aiortc

/**
 * How far behind the highest sequence number a packet still counts as late
 * (reordered or retransmitted). Two consecutive packets further back are a new
 * position of the sequence ({@link StreamStatistics.moveTo}). RFC 3550 A.1
 * (100) and libwebrtc (50) confirm a jump the same way with a lower limit; this
 * one leaves room for late retransmissions on the same SSRC.
 */
const MAX_MISORDER = 3000;

export class StreamStatistics {
  /**
   * Extended sequence number the expected packets are counted from: the first
   * one received, shifted by every jump that is not a loss.
   */
  base_seq?: number;
  max_seq?: number;
  cycles = 0;
  /** Sequence number that confirms a far jump when it arrives next. */
  private jump_seq?: number;
  /** The next packet starts at a new position ({@link restart}). */
  private restarted = false;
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
    const seq = packet.header.sequenceNumber;
    let moved = false;
    if (this.max_seq != undefined) {
      if (this.restarted) {
        this.moveTo(seq, 1);
        moved = true;
      } else if (
        !uint16Gt(seq, this.max_seq) &&
        this.confirmsFarJump(seq, this.max_seq)
      ) {
        this.moveTo(seq, 2);
        moved = true;
      }
    }
    this.restarted = false;
    const inOrder =
      moved || this.max_seq == undefined || uint16Gt(seq, this.max_seq);
    this.packets_received++;
    this.bytesReceived += packet.payload.length;
    this.headerBytesReceived += packet.header.serializeSize;
    this.lastPacketReceivedTimestamp = getStatsTimestamp();

    if (this.base_seq == undefined) {
      this.base_seq = seq;
    }

    if (inOrder) {
      const arrival = int(
        (now ?? this.lastPacketReceivedTimestamp / 1000) * this.clockRate,
      );

      if (this.max_seq != undefined && seq < this.max_seq) {
        this.cycles += 1 << 16;
      }
      this.max_seq = seq;
      this.jump_seq = undefined;

      // The RTP timestamp may have jumped with the sequence number.
      if (
        !moved &&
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

  /**
   * The sender may continue from any sequence number and timestamp (its SRTP
   * keys changed): the next packet is a new position, not loss or jitter.
   */
  restart() {
    this.restarted = true;
  }

  /**
   * Take `seq` as the new position. The skipped numbers are not lost packets
   * (a restarted sender never sent them): only `received` packets become
   * expected. The extended highest sequence number does not go back.
   */
  private moveTo(seq: number, received: number) {
    const expected = this.packets_expected;
    if (seq < this.max_seq!) this.cycles += 1 << 16;
    this.max_seq = seq;
    this.base_seq = this.cycles + seq + 1 - (expected + received);
  }

  /** Whether `seq`, not ahead of `max`, is the second packet after a far jump. */
  private confirmsFarJump(seq: number, max: number) {
    if (uint16Add(max, -seq) <= MAX_MISORDER) return false;
    if (seq === this.jump_seq) return true;
    this.jump_seq = uint16Add(seq, 1);
    return false;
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
   * Loss and sequence fields of a reception report block (RFC 3550 §6.4.1).
   * Reading them starts the next `fractionLost` interval.
   */
  takeReceptionReport() {
    return {
      fractionLost: this.fraction_lost,
      packetsLost: this.packets_lost,
      // Sequence number cycles in the upper 16 bits.
      highestSequence: (this.cycles + (this.max_seq ?? 0)) >>> 0,
      jitter: this.jitter,
    };
  }
}
