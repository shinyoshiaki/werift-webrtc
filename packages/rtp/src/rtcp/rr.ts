// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { bufferReader, bufferWriter } from "../../../common/src/sansio";
import { RtcpHeader } from "./header";

export class RtcpRrPacket {
  ssrc = 0;
  reports: RtcpReceiverInfo[] = [];
  static readonly type = 201;
  readonly type = RtcpRrPacket.type;

  constructor(props: Partial<RtcpRrPacket> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("ssrc")) this.ssrc = props.ssrc!;
    if (keys.includes("reports")) this.reports = props.reports!;
    if (keys.includes("type")) this.type = props.type!;
  }

  serialize() {
    let payload = bufferWriter([4], [this.ssrc]);
    payload = Buffer.concat([
      payload,
      ...this.reports.map((report) => report.serialize()),
    ]);
    return RtcpHeader.serialize(
      RtcpRrPacket.type,
      this.reports.length,
      payload,
      Math.floor(payload.length / 4),
    );
  }

  static deSerialize(data: Buffer, count: number) {
    const [ssrc] = bufferReader(data, [4]);
    let pos = 4;
    const reports: RtcpReceiverInfo[] = [];
    for (let _ = 0; _ < count; _++) {
      reports.push(RtcpReceiverInfo.deSerialize(data.slice(pos, pos + 24)));
      pos += 24;
    }
    return new RtcpRrPacket({ ssrc, reports });
  }
}

/** The cumulative number of packets lost is a signed 24-bit field. */
const MIN_PACKETS_LOST = -0x800000;
const MAX_PACKETS_LOST = 0x7fffff;

export class RtcpReceiverInfo {
  ssrc!: number;
  fractionLost!: number;
  /**
   * Cumulative number of packets lost; negative when duplicates outnumber the
   * losses. Limited to the signed 24-bit range on the wire (RFC 3550 A.3).
   */
  packetsLost!: number;
  highestSequence!: number;
  jitter!: number;
  /**last SR */
  lsr!: number;
  /**delay since last SR */
  dlsr!: number;

  constructor(props: Partial<RtcpReceiverInfo> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("ssrc")) this.ssrc = props.ssrc!;
    if (keys.includes("fractionLost")) this.fractionLost = props.fractionLost!;
    if (keys.includes("packetsLost")) this.packetsLost = props.packetsLost!;
    if (keys.includes("highestSequence"))
      this.highestSequence = props.highestSequence!;
    if (keys.includes("jitter")) this.jitter = props.jitter!;
    if (keys.includes("lsr")) this.lsr = props.lsr!;
    if (keys.includes("dlsr")) this.dlsr = props.dlsr!;
  }

  toJSON() {
    return {
      ssrc: this.ssrc,
      fractionLost: this.fractionLost,
      packetsLost: this.packetsLost,
      highestSequence: this.highestSequence,
      jitter: this.jitter,
      lsr: this.lsr,
      dlsr: this.dlsr,
    };
  }

  serialize() {
    const packetsLost = Math.min(
      Math.max(this.packetsLost, MIN_PACKETS_LOST),
      MAX_PACKETS_LOST,
    );
    return bufferWriter(
      [4, 1, 3, 4, 4, 4, 4],
      [
        this.ssrc,
        this.fractionLost,
        packetsLost < 0 ? packetsLost + 0x1000000 : packetsLost,
        this.highestSequence,
        this.jitter,
        this.lsr,
        this.dlsr,
      ],
    );
  }

  static deSerialize(data: Buffer) {
    const [
      ssrc,
      fractionLost,
      packetsLost,
      highestSequence,
      jitter,
      lsr,
      dlsr,
    ] = bufferReader(data, [4, 1, 3, 4, 4, 4, 4]);

    return new RtcpReceiverInfo({
      ssrc,
      fractionLost,
      packetsLost:
        packetsLost > MAX_PACKETS_LOST ? packetsLost - 0x1000000 : packetsLost,
      highestSequence,
      jitter,
      lsr,
      dlsr,
    });
  }
}
