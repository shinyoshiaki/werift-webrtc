// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { binaryData } from "../../../imports/commonSansIo";
import { FragmentedHandshake } from "../../../record/message/fragment";
import type { Extension, Handshake } from "../../../typings/domain";
import { ExtensionList } from "../../binary";
import { HandshakeType } from "../../const";

const { decode, encode } = binaryData;

// HandshakeType.encrypted_extensions = 8 (TLS 1.3)

export class EncryptedExtensions implements Handshake {
  msgType: HandshakeType = HandshakeType.encrypted_extensions_8;
  messageSeq?: number;

  static readonly spec = {
    extensions: ExtensionList,
  };

  extensions: Extension[];

  constructor(extensions: Extension[] = []) {
    this.extensions = extensions;
  }

  static createEmpty() {
    return new EncryptedExtensions([]);
  }

  static deSerialize(buf: Buffer) {
    const res = decode(buf, EncryptedExtensions.spec) as {
      extensions: Extension[];
    };
    return new EncryptedExtensions(res.extensions ?? []);
  }

  serialize() {
    return encode(this, EncryptedExtensions.spec);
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
