// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { binaryData } from "../../imports/commonSansIo";

import { FragmentedHandshake } from "../../record/message/fragment";
import type { Handshake } from "../../typings/domain";
import { ASN11Cert } from "../binary";
import { HandshakeType } from "../const";

const { decode, encode, types } = binaryData;

// 7.4.2.  Server Certificate
// 7.4.6.  Client Certificate

export class Certificate implements Handshake {
  public certificateList: Buffer[];

  msgType: HandshakeType = HandshakeType.certificate_11;
  messageSeq?: number;
  static readonly spec = {
    certificateList: types.array(ASN11Cert, types.uint24be, "bytes"),
  };

  constructor(certificateList: Buffer[]) {
    this.certificateList = certificateList;
  }

  static createEmpty() {
    return new Certificate(undefined as any);
  }

  static deSerialize(buf: Buffer) {
    return new Certificate(
      //@ts-expect-error
      ...Object.values(decode(buf, Certificate.spec)),
    );
  }

  serialize() {
    return encode(this, Certificate.spec);
  }

  toFragment() {
    const body = this.serialize();
    return new FragmentedHandshake(
      this.msgType,
      body.length,
      this.messageSeq!,
      0,
      body.length,
      body,
    );
  }
}
