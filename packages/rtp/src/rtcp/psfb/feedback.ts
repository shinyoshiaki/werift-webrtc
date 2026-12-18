// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { RtcpHeader } from "../header";
import { FullIntraRequest } from "./fullIntraRequest";
import { PictureLossIndication } from "./pictureLossIndication";
import { ReceiverEstimatedMaxBitrate } from "./remb";

type Log = (message: string, detail?: unknown) => void;

type Feedback =
  | FullIntraRequest
  | PictureLossIndication
  | ReceiverEstimatedMaxBitrate;

export class RtcpPayloadSpecificFeedback {
  static readonly type = 206;
  readonly type = RtcpPayloadSpecificFeedback.type;

  feedback!: Feedback;

  constructor(props: Partial<RtcpPayloadSpecificFeedback> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("type")) this.type = props.type!;
    this.feedback = undefined as unknown as Feedback;
    if (keys.includes("feedback")) this.feedback = props.feedback!;
  }

  serialize() {
    const payload = this.feedback.serialize();
    return RtcpHeader.serialize(
      this.type,
      this.feedback.count,
      payload,
      payload.length / 4,
    );
  }

  static deSerialize(data: Buffer, header: RtcpHeader, log?: Log) {
    let feedback: Feedback | undefined;

    switch (header.count) {
      case FullIntraRequest.count:
        feedback = FullIntraRequest.deSerialize(data);
        break;
      case PictureLossIndication.count:
        feedback = PictureLossIndication.deSerialize(data);
        break;
      case ReceiverEstimatedMaxBitrate.count:
        feedback = ReceiverEstimatedMaxBitrate.deSerialize(data);
        break;
      default:
        log?.("unknown psfb packet", header.count);
        break;
    }

    return new RtcpPayloadSpecificFeedback({ feedback });
  }
}
