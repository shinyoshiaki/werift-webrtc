// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { bufferReader, bufferWriter } from "../../../common/src/sansio";
import { RtcpHeader } from "./header";

export class RtcpRrPacket {
  ssrc = 0;
  reports: RtcpReceiverInfo[] = [];
  static readonly type = 201;
  readonly type = RtcpRrPacket.type;

  constructor(props: Partial<RtcpRrPacket> = {}) {
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `in` keeps Object.assign's handling of an explicit `undefined`.
    if ("ssrc" in props) this.ssrc = props.ssrc!;
    if ("reports" in props) this.reports = props.reports!;
    if ("type" in props) this.type = props.type!;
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

export class RtcpReceiverInfo {
  ssrc!: number;
  fractionLost!: number;
  packetsLost!: number;
  highestSequence!: number;
  jitter!: number;
  /**last SR */
  lsr!: number;
  /**delay since last SR */
  dlsr!: number;

  constructor(props: Partial<RtcpReceiverInfo> = {}) {
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `in` keeps Object.assign's handling of an explicit `undefined`.
    if ("ssrc" in props) this.ssrc = props.ssrc!;
    if ("fractionLost" in props) this.fractionLost = props.fractionLost!;
    if ("packetsLost" in props) this.packetsLost = props.packetsLost!;
    if ("highestSequence" in props)
      this.highestSequence = props.highestSequence!;
    if ("jitter" in props) this.jitter = props.jitter!;
    if ("lsr" in props) this.lsr = props.lsr!;
    if ("dlsr" in props) this.dlsr = props.dlsr!;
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
    return bufferWriter(
      [4, 1, 3, 4, 4, 4, 4],
      [
        this.ssrc,
        this.fractionLost,
        this.packetsLost,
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
      packetsLost,
      highestSequence,
      jitter,
      lsr,
      dlsr,
    });
  }
}
