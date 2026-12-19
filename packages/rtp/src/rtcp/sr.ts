// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { bufferReader, bufferWriter } from "../../../common/src/sansio";
import { RtcpHeader } from "./header";
import { RtcpReceiverInfo } from "./rr";

// https://datatracker.ietf.org/doc/html/rfc3550#section-6.4.1
//         0                   1                   2                   3
//         0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
//        +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// header |V=2|P|    RC   |   PT=SR=200   |             length            |
//        +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//        |                         SSRC of sender                        |
//        +=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+
// sender |              NTP timestamp, most significant word             |
// info   +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//        |             NTP timestamp, least significant word             |
//        +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//        |                         RTP timestamp                         |
//        +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//        |                     sender's packet count                     |
//        +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//        |                      sender's octet count                     |
//        +=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+
// report |                 SSRC_1 (SSRC of first source)                 |
// block  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//   1    | fraction lost |       cumulative number of packets lost       |
//        +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//        |           extended highest sequence number received           |
//        +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//        |                      interarrival jitter                      |
//        +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//        |                         last SR (LSR)                         |
//        +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//        |                   delay since last SR (DLSR)                  |
//        +=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+
// report |                 SSRC_2 (SSRC of second source)                |
// block  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//   2    :                               ...                             :
//        +=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+
//        |                  profile-specific extensions                  |
//        +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+

export class RtcpSrPacket {
  ssrc = 0;
  senderInfo!: RtcpSenderInfo;
  reports: RtcpReceiverInfo[] = [];
  static readonly type = 200;
  readonly type = RtcpSrPacket.type;

  constructor(props: Pick<RtcpSrPacket, "senderInfo"> & Partial<RtcpSrPacket>) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("ssrc")) this.ssrc = props.ssrc!;
    if (keys.includes("senderInfo")) this.senderInfo = props.senderInfo!;
    if (keys.includes("reports")) this.reports = props.reports!;
    if (keys.includes("type")) this.type = props.type!;
  }

  toJSON() {
    return {
      ssrc: this.ssrc,
      senderInfo: this.senderInfo.toJSON(),
      reports: this.reports.map((r) => r.toJSON()),
    };
  }

  serialize() {
    let payload = Buffer.alloc(4);
    payload.writeUInt32BE(this.ssrc);
    payload = Buffer.concat([payload, this.senderInfo.serialize()]);
    payload = Buffer.concat([
      payload,
      ...this.reports.map((report) => report.serialize()),
    ]);
    return RtcpHeader.serialize(
      RtcpSrPacket.type,
      this.reports.length,
      payload,
      Math.floor(payload.length / 4),
    );
  }

  static deSerialize(payload: Buffer, count: number) {
    const ssrc = payload.readUInt32BE();
    const senderInfo = RtcpSenderInfo.deSerialize(payload.subarray(4, 24));
    let pos = 24;
    const reports: RtcpReceiverInfo[] = [];
    for (let _ = 0; _ < count; _++) {
      reports.push(
        RtcpReceiverInfo.deSerialize(payload.subarray(pos, pos + 24)),
      );
      pos += 24;
    }
    const packet = new RtcpSrPacket({ ssrc, senderInfo, reports });
    return packet;
  }
}

export class RtcpSenderInfo {
  ntpTimestamp!: bigint;
  rtpTimestamp!: number;
  packetCount!: number;
  octetCount!: number;

  constructor(props: Partial<RtcpSenderInfo> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("ntpTimestamp")) this.ntpTimestamp = props.ntpTimestamp!;
    if (keys.includes("rtpTimestamp")) this.rtpTimestamp = props.rtpTimestamp!;
    if (keys.includes("packetCount")) this.packetCount = props.packetCount!;
    if (keys.includes("octetCount")) this.octetCount = props.octetCount!;
  }

  toJSON() {
    return {
      ntpTimestamp: ntpTime2Sec(this.ntpTimestamp),
      rtpTimestamp: this.rtpTimestamp,
    };
  }

  serialize() {
    return bufferWriter(
      [8, 4, 4, 4],
      [this.ntpTimestamp, this.rtpTimestamp, this.packetCount, this.octetCount],
    );
  }

  static deSerialize(data: Buffer) {
    const [ntpTimestamp, rtpTimestamp, packetCount, octetCount] = bufferReader(
      data,
      [8, 4, 4, 4],
    );

    return new RtcpSenderInfo({
      ntpTimestamp,
      rtpTimestamp,
      packetCount,
      octetCount,
    });
  }
}

/** 64bit NTP timestamp (RFC 3550 4.) → seconds. The low 32 bits are a binary fraction. */
export const ntpTime2Sec = (ntp: bigint) => {
  const [ntpSec, ntpFraction] = bufferReader(bufferWriter([8], [ntp]), [4, 4]);

  // 下位32bitは秒の小数部を 2^32 で正規化した固定小数点
  return ntpSec + ntpFraction / 2 ** 32;
};
