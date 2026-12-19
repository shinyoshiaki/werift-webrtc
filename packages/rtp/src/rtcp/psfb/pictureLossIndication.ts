// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { bufferReader, bufferWriter } from "../../../../common/src/sansio";

export class PictureLossIndication {
  static count = 1;
  count = PictureLossIndication.count;
  length = 2;

  senderSsrc!: number;
  mediaSsrc!: number;

  constructor(props: Partial<PictureLossIndication> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("count")) this.count = props.count!;
    if (keys.includes("length")) this.length = props.length!;
    if (keys.includes("senderSsrc")) this.senderSsrc = props.senderSsrc!;
    if (keys.includes("mediaSsrc")) this.mediaSsrc = props.mediaSsrc!;
  }

  static deSerialize(data: Buffer) {
    const [senderSsrc, mediaSsrc] = bufferReader(data, [4, 4]);
    return new PictureLossIndication({ senderSsrc, mediaSsrc });
  }

  serialize() {
    return bufferWriter([4, 4], [this.senderSsrc, this.mediaSsrc]);
  }
}
