// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { RtcpHeader } from "../header";
import { RtcpTransportLayerFeedbackType } from "./const";
import { GenericNack } from "./nack";
import { TransportWideCC } from "./twcc";

type Log = (message: string, detail?: unknown) => void;

// 0                   1                   2                   3
// 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |V=2|P|   FMT   |       PT      |          length               |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |                  SSRC of packet sender                        |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |                  SSRC of media source                         |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// :            Feedback Control Information (FCI)                 :
// :                                                               :

type Feedback = GenericNack | TransportWideCC;

export class RtcpTransportLayerFeedback {
  static readonly type = RtcpTransportLayerFeedbackType;
  readonly type = RtcpTransportLayerFeedback.type;
  feedback!: Feedback;
  header!: RtcpHeader;

  constructor(props: Partial<RtcpTransportLayerFeedback> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("type")) this.type = props.type!;
    this.feedback = undefined as unknown as Feedback;
    this.header = undefined as unknown as RtcpHeader;
    if (keys.includes("feedback")) this.feedback = props.feedback!;
    if (keys.includes("header")) this.header = props.header!;
  }

  serialize(log?: Log) {
    const payload = this.feedback.serialize(log);
    return payload;
  }

  static deSerialize(data: Buffer, header: RtcpHeader, log?: Log) {
    let feedback: Feedback | undefined;

    switch (header.count) {
      case GenericNack.count:
        feedback = GenericNack.deSerialize(data, header);
        break;
      case TransportWideCC.count:
        feedback = TransportWideCC.deSerialize(data, header);
        break;
      default:
        log?.("unknown rtpfb packet", header.count);
        break;
    }

    return new RtcpTransportLayerFeedback({ feedback, header });
  }
}
