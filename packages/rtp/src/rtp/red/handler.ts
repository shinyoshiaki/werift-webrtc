// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import {
  type Red,
  RtpHeader,
  RtpPacket,
  uint16Add,
  uint32Add,
} from "../../sansio";

// 0                   1                    2                   3
// 0 1 2 3 4 5 6 7 8 9 0 1 2 3  4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |F|   block PT  |  timestamp offset         |   block length    |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+

// 0 1 2 3 4 5 6 7
// +-+-+-+-+-+-+-+-+
// |0|   Block PT  |
// +-+-+-+-+-+-+-+-+

export class RedHandler {
  private readonly size = 150;
  private sequenceNumbers: number[] = [];

  /**
   * The blocks of `red` as RTP packets, without those already returned for
   * their sequence number. A block whose payload type `accepts` refuses is
   * skipped and does not use up its sequence number.
   *
   * RED keeps no header fields of a redundant block but its payload type and
   * timestamp (RFC 2198 §3, §4), so the header extensions of `base` go to the
   * packet of the primary (last) block only.
   * @see tests/rtp/red/handler.test.ts "主 block のパケットは RED パケットの extension profile と拡張を引き継ぎ、冗長 block には付かない"
   */
  push(
    red: Red,
    base: RtpPacket,
    accepts: (payloadType: number) => boolean = () => true,
  ) {
    const packets: RtpPacket[] = [];

    red.blocks.forEach(({ blockPT, timestampOffset, block }, i) => {
      const sequenceNumber = uint16Add(
        base.header.sequenceNumber,
        -(red.blocks.length - (i + 1)),
      );
      if (timestampOffset) {
        packets.push(
          new RtpPacket(
            new RtpHeader({
              timestamp: uint32Add(base.header.timestamp, -timestampOffset),
              payloadType: blockPT,
              ssrc: base.header.ssrc,
              sequenceNumber,
              marker: true,
            }),
            block,
          ),
        );
      } else {
        packets.push(
          new RtpPacket(
            new RtpHeader({
              timestamp: base.header.timestamp,
              payloadType: blockPT,
              ssrc: base.header.ssrc,
              sequenceNumber,
              marker: true,
            }),
            block,
          ),
        );
      }
    });

    const primary = packets.at(-1);
    if (primary) {
      primary.header.extension = base.header.extension;
      primary.header.extensionProfile = base.header.extensionProfile;
      primary.header.extensions = base.header.extensions.map(
        ({ id, payload }) => ({ id, payload }),
      );
    }

    const filtered = packets.filter((p) => {
      if (!accepts(p.header.payloadType)) {
        return false;
      }
      // duplicate
      if (this.sequenceNumbers.includes(p.header.sequenceNumber)) {
        return false;
      } else {
        // buffer overflow
        if (this.sequenceNumbers.length > this.size) {
          this.sequenceNumbers.shift();
        }
        this.sequenceNumbers.push(p.header.sequenceNumber);
        return true;
      }
    });
    return filtered;
  }
}
