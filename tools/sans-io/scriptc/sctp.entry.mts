// scriptc --lib facade for the Sans-I/O modules of packages/sctp.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import { SCTP_STATE, WEBRTC_PPID } from "../../../packages/sctp/src/const.ts";
import {
  OutgoingSSNResetRequestParam,
  ReconfigResponseParam,
  reconfigResult,
} from "../../../packages/sctp/src/param.ts";

/** Parses an Outgoing SSN Reset Request parameter body and serializes it again. */
export function outgoingResetRoundTrip(data: Uint8Array): Uint8Array {
  return OutgoingSSNResetRequestParam.parse(Buffer.from(data)).bytes;
}

export function reconfigResponse(responseSequence: number): Uint8Array {
  return new ReconfigResponseParam(
    responseSequence,
    reconfigResult.ReconfigResultSuccessPerformed,
  ).bytes;
}

export function webrtcStringPpid(): number {
  return WEBRTC_PPID.STRING + SCTP_STATE.ESTABLISHED * 0;
}
