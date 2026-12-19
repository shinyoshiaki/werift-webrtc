// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { binaryData } from "../../imports/commonSansIo";

import type { Extension } from "../../typings/domain";

const { decode, encode, types } = binaryData;

// rfc4492
export class EllipticCurves {
  static type = 10;
  static readonly spec = {
    type: types.uint16be,
    data: types.array(types.uint16be, types.uint16be, "bytes"),
  };

  public type: number = EllipticCurves.type;
  public data: number[] = [];

  constructor(props: Partial<EllipticCurves> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("type")) this.type = props.type!;
    if (keys.includes("data")) this.data = props.data!;
  }

  static createEmpty() {
    return new EllipticCurves();
  }

  static fromData(buf: Buffer) {
    return new EllipticCurves({
      type: EllipticCurves.type,
      data: decode(buf, EllipticCurves.spec.data),
    });
  }

  static deSerialize(buf: Buffer) {
    return new EllipticCurves(decode(buf, EllipticCurves.spec));
  }

  serialize() {
    return encode(this, EllipticCurves.spec);
  }

  get extension(): Extension {
    return {
      type: this.type,
      data: this.serialize().slice(2),
    };
  }
}
