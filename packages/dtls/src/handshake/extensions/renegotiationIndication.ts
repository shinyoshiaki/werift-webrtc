// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { binaryData } from "../../imports/commonSansIo";

const { decode, encode, types } = binaryData;

export class RenegotiationIndication {
  static type = 65281;
  static readonly spec = {
    type: types.uint16be,
    data: types.uint8,
  };

  public type: number = RenegotiationIndication.type;
  public data: number = 0;

  constructor(props: Partial<RenegotiationIndication> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("type")) this.type = props.type!;
    if (keys.includes("data")) this.data = props.data!;
  }

  static createEmpty() {
    const v = new RenegotiationIndication();
    return v;
  }

  static deSerialize(buf: Buffer) {
    return new RenegotiationIndication(
      decode(buf, RenegotiationIndication.spec),
    );
  }

  serialize() {
    return encode(this, RenegotiationIndication.spec);
  }

  get extension() {
    return {
      type: this.type,
      data: this.serialize().slice(2),
    };
  }
}
