// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import {
  BitWriter,
  bufferReader,
  bufferWriter,
  getBit,
} from "../../../common/src/sansio";

export const RTCP_HEADER_SIZE = 4;

/*
 *  0                   1                   2                   3
 *  0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
 * +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 * |V=2|P|    RC   |      PT       |             length            |
 * +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 */

export class RtcpHeader {
  version = 2;
  padding = false;
  count = 0;
  type = 0;
  /**このパケットの長さは、ヘッダーと任意のパディングを含む32ビットワードから 1を引いたものである */
  length = 0;

  constructor(props: Partial<RtcpHeader> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("version")) this.version = props.version!;
    if (keys.includes("padding")) this.padding = props.padding!;
    if (keys.includes("count")) this.count = props.count!;
    if (keys.includes("type")) this.type = props.type!;
    if (keys.includes("length")) this.length = props.length!;
  }

  static serialize(
    type: number,
    count: number,
    payload: Buffer,
    length: number,
  ) {
    const header = new RtcpHeader({
      type,
      count,
      version: 2,
      length,
    });
    const buf = header.serialize();
    return Buffer.concat([buf, payload]);
  }

  serialize() {
    const v_p_rc = new BitWriter(8);
    v_p_rc.set(2, 0, this.version);
    if (this.padding) v_p_rc.set(1, 2, 1);
    v_p_rc.set(5, 3, this.count);
    const buf = bufferWriter([1, 1, 2], [v_p_rc.value, this.type, this.length]);
    return buf;
  }

  static deSerialize(buf: Buffer) {
    const [v_p_rc, type, length] = bufferReader(buf, [1, 1, 2]);
    const version = getBit(v_p_rc, 0, 2);
    const padding = getBit(v_p_rc, 2, 1) > 0;
    const count = getBit(v_p_rc, 3, 5);
    return new RtcpHeader({ version, padding, count, type, length });
  }
}
