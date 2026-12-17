// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { binaryData } from "../../../imports/commonSansIo";

import { FragmentedHandshake } from "../../../record/message/fragment";
import type { Handshake } from "../../../typings/domain";
import { HandshakeType } from "../../const";

const { decode, encode } = binaryData;

// 7.4.5.  Server Hello Done

export class ServerHelloDone implements Handshake {
  msgType: HandshakeType = HandshakeType.server_hello_done_14;
  messageSeq?: number;
  static readonly spec: binaryData.Schema = {};

  static createEmpty() {
    return new ServerHelloDone();
  }

  static deSerialize(buf: Buffer) {
    // The body is empty: decode only validates it.
    decode(buf, ServerHelloDone.spec);
    return new ServerHelloDone();
  }

  serialize() {
    return encode(this, ServerHelloDone.spec);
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
