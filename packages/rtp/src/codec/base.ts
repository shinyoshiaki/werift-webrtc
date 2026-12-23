// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

// Packetizer / Depacketizer base types for werift-rtp.
// PacketizerBase mirrors the sequence/timestamp/marker semantics of
// packages/webrtc BasePacketizer without depending on webrtc.

import { random16 } from "../../../common/src/sansio";
import { MTU } from "../const";
import { RtpHeader, RtpPacket } from "../rtp/rtp";

/**
 * Layout of video samples handed to H.264 / H.265 packetizers.
 * - `"annexb"`: start-code delimited NAL units.
 * - `"length-prefixed"`: AVCC/HVCC (`naluLengthSize`-byte big-endian lengths).
 * - `"auto"` (default): Annex-B when the sample begins with a start code,
 *   otherwise length-prefixed. A 3-byte start code `00 00 01 HH` is
 *   byte-identical to the 4-byte length `0x1HH`, so container-sourced
 *   (MP4/MKV) input should pass `"length-prefixed"` explicitly.
 */
export type NalInputFormat = "auto" | "annexb" | "length-prefixed";

export abstract class DePacketizerBase {
  payload!: Buffer;
  fragment?: Buffer;

  static deSerialize(buf: Buffer, fragment?: Buffer) {
    return {} as unknown as DePacketizerBase;
  }

  static isDetectedFinalPacketInSequence(header: RtpHeader) {
    return true as boolean;
  }

  get isKeyframe() {
    return true as boolean;
  }
}

/** Codec-agnostic packetizer contract. Extra args live on concrete types. */
export interface Packetizer<O = undefined, D = Buffer> {
  packetize(data: D, rtpTimestamp: number, options?: O): RtpPacket[];
}

export type PacketizerBaseOptions = {
  /** Max RTP payload octets (default MTU = 1200). */
  maxPayloadSize?: number;
  /** Static or dynamic payload type (default 96). */
  payloadType?: number;
  /** Initial sequence number (default random16). */
  sequenceNumber?: number;
  /** SSRC (default 0). */
  ssrc?: number;
};

/**
 * Shared RTP packet construction for package-local packetizers.
 * Sequence number increments by 1 (uint16 wrap) per packet.
 * Marker semantics are left to each codec (typically last packet of a frame;
 * telephone-event is the RFC 4733 exception: marker on the first event packet).
 */
export abstract class PacketizerBase<O = undefined, D = Buffer>
  implements Packetizer<O, D>
{
  protected sequenceNumber: number;
  protected readonly maxPayloadSize: number;
  protected readonly payloadType: number;
  protected readonly ssrc: number;

  constructor(options: PacketizerBaseOptions = {}) {
    const max = options.maxPayloadSize ?? MTU;
    if (!Number.isInteger(max) || max <= 0) {
      throw new Error(
        `PacketizerBase: maxPayloadSize must be a positive integer, got ${max}`,
      );
    }
    this.maxPayloadSize = max;
    this.payloadType = options.payloadType ?? 96;
    this.sequenceNumber = options.sequenceNumber ?? random16();
    this.ssrc = options.ssrc ?? 0;
  }

  abstract packetize(data: D, rtpTimestamp: number, options?: O): RtpPacket[];

  /** Audio only: next packet begins a talkspurt (RFC 3551 §4.1 marker). */
  private talkspurtPending = true;

  /**
   * Mark the next audio packet as the first of a talkspurt (e.g. after
   * silence suppression). The first packet of a new packetizer is also one.
   */
  startTalkspurt(): void {
    this.talkspurtPending = true;
  }

  /** Marker for audio packets: true once per talkspurt, false otherwise. */
  protected takeTalkspurtMarker(): boolean {
    const marker = this.talkspurtPending;
    this.talkspurtPending = false;
    return marker;
  }

  protected buildPacket(
    payload: Buffer,
    timestamp: number,
    marker: boolean,
  ): RtpPacket {
    const packet = new RtpPacket(
      new RtpHeader({
        payloadType: this.payloadType,
        sequenceNumber: this.sequenceNumber,
        timestamp,
        marker,
        ssrc: this.ssrc,
      }),
      payload,
    );
    this.sequenceNumber = (this.sequenceNumber + 1) & 0xffff;
    return packet;
  }
}
