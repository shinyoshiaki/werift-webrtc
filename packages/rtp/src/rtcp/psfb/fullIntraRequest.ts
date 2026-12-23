// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { bufferReader, bufferWriter } from "../../../../common/src/sansio";

type firEntry = { ssrc: number; sequenceNumber: number };

export class FullIntraRequest {
  static count = 4;
  count = FullIntraRequest.count;

  senderSsrc!: number;
  mediaSsrc!: number;
  fir: firEntry[] = [];

  constructor(props: Partial<FullIntraRequest> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("count")) this.count = props.count!;
    if (keys.includes("senderSsrc")) this.senderSsrc = props.senderSsrc!;
    if (keys.includes("mediaSsrc")) this.mediaSsrc = props.mediaSsrc!;
    if (keys.includes("fir")) this.fir = props.fir!;
  }

  /**
   * RTCP header `length` field: total packet size in 32-bit words minus 1.
   * Body is `serialize()`; plus 1 header word → bodyWords = bodyBytes/4.
   */
  get length() {
    // RFC 5104 4.3.1.1: header length = 2 + 2 * N (32-bit words minus one)
    return this.serialize().length / 4;
  }

  static deSerialize(data: Buffer) {
    const [senderSsrc, mediaSsrc] = bufferReader(data, [4, 4]);
    const fir: firEntry[] = [];
    for (let i = 8; i < data.length; i += 8) {
      fir.push({ ssrc: data.readUInt32BE(i), sequenceNumber: data[i + 4] });
    }

    return new FullIntraRequest({ senderSsrc, mediaSsrc, fir });
  }

  serialize() {
    const ssrcs = bufferWriter([4, 4], [this.senderSsrc, this.mediaSsrc]);

    const fir = Buffer.alloc(this.fir.length * 8);
    this.fir.forEach(({ ssrc, sequenceNumber }, i) => {
      fir.writeUInt32BE(ssrc, i * 8);
      fir[i * 8 + 4] = sequenceNumber;
    });

    return Buffer.concat([ssrcs, fir]);
  }
}
