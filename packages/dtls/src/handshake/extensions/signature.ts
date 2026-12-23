// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { HashAlgorithms, SignatureAlgorithms } from "../../cipher/const";
import { binaryData } from "../../imports/commonSansIo";

const { decode, encode, types } = binaryData;

export class Signature {
  static type = 13;
  static readonly spec = {
    type: types.uint16be,
    data: types.array(
      { hash: types.uint8, signature: types.uint8 },
      types.uint16be,
      "bytes",
    ),
  };

  public type: number = Signature.type;
  public data: { hash: HashAlgorithms; signature: SignatureAlgorithms }[] = [];

  constructor(props: Partial<Signature> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("type")) this.type = props.type!;
    if (keys.includes("data")) this.data = props.data!;
  }

  static createEmpty() {
    const v = new Signature();
    return v;
  }

  static deSerialize(buf: Buffer) {
    return new Signature(decode(buf, Signature.spec) as Partial<Signature>);
  }

  serialize() {
    return encode(this, Signature.spec);
  }

  static fromData(buf: Buffer) {
    const type = Buffer.alloc(2);
    type.writeUInt16BE(Signature.type);
    return Signature.deSerialize(Buffer.concat([type, buf]));
  }

  get extension() {
    return {
      type: this.type,
      data: this.serialize().slice(2),
    };
  }
}
