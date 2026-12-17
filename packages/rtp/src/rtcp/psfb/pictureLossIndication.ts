// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { bufferReader, bufferWriter } from "../../../../common/src/sansio";

export class PictureLossIndication {
  static count = 1;
  count = PictureLossIndication.count;
  length = 2;

  senderSsrc!: number;
  mediaSsrc!: number;

  constructor(props: Partial<PictureLossIndication> = {}) {
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `in` keeps Object.assign's handling of an explicit `undefined`.
    if ("count" in props) this.count = props.count!;
    if ("length" in props) this.length = props.length!;
    if ("senderSsrc" in props) this.senderSsrc = props.senderSsrc!;
    if ("mediaSsrc" in props) this.mediaSsrc = props.mediaSsrc!;
  }

  static deSerialize(data: Buffer) {
    const [senderSsrc, mediaSsrc] = bufferReader(data, [4, 4]);
    return new PictureLossIndication({ senderSsrc, mediaSsrc });
  }

  serialize() {
    return bufferWriter([4, 4], [this.senderSsrc, this.mediaSsrc]);
  }
}
