// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { ProtocolVersion } from "../../handshake/binary";
import { binaryData } from "../../imports/commonSansIo";

const { decode, encode, types } = binaryData;

export interface DtlsPlaintextHeader {
  contentType: number;
  protocolVersion: {
    major: number;
    minor: number;
  };
  epoch: number;
  sequenceNumber: number;
  contentLen: number;
}

export class MACHeader {
  public epoch: number;
  public sequenceNumber: number;
  public contentType: number;
  public protocolVersion: { major: number; minor: number };
  public contentLen: number;

  static readonly spec = {
    epoch: types.uint16be,
    sequenceNumber: types.uint48be,
    contentType: types.uint8,
    protocolVersion: ProtocolVersion,
    contentLen: types.uint16be,
  };

  constructor(
    epoch: number,
    sequenceNumber: number,
    contentType: number,
    protocolVersion: { major: number; minor: number },
    contentLen: number,
  ) {
    this.epoch = epoch;
    this.sequenceNumber = sequenceNumber;
    this.contentType = contentType;
    this.protocolVersion = protocolVersion;
    this.contentLen = contentLen;
  }

  static createEmpty() {
    return new MACHeader(
      undefined as any,
      undefined as any,
      undefined as any,
      undefined as any,
      undefined as any,
    );
  }

  static deSerialize(buf: Buffer) {
    return new MACHeader(
      //@ts-expect-error
      ...Object.values(decode(buf, MACHeader.spec)),
    );
  }

  serialize() {
    return encode(this, MACHeader.spec);
  }
}
