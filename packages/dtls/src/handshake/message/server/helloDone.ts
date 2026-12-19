// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { binaryData } from "../../../imports/commonSansIo";

import { FragmentedHandshake } from "../../../record/message/fragment";
import type { Handshake } from "../../../typings/domain";
import { HandshakeType } from "../../const";

// 7.4.5.  Server Hello Done

export class ServerHelloDone implements Handshake {
  msgType: HandshakeType = HandshakeType.server_hello_done_14;
  messageSeq?: number;
  static readonly spec: binaryData.Schema = {};

  static createEmpty() {
    return new ServerHelloDone();
  }

  static deSerialize(_buf: Buffer) {
    // The body is empty. The previous `decode(buf, {})` was effectively a
    // no-op for validation (an empty schema reads no fields and ignores
    // trailing bytes), so the explicit empty implementation keeps the same
    // behavior.
    return new ServerHelloDone();
  }

  serialize() {
    // An empty schema encodes no fields to bytes; this is the same empty
    // body the previous `encode(this, {})` produced.
    return Buffer.alloc(0);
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
