// scriptc --lib facade for the Sans-I/O modules of packages/sctp.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import { SCTP_STATE, WEBRTC_PPID } from "../../../packages/sctp/src/const.ts";
import { FifoQueue } from "../../../packages/sctp/src/imports/commonSansIo.ts";
import {
  OutgoingSSNResetRequestParam,
  RECONFIG_PARAM_BY_TYPES,
  ReconfigResponseParam,
  reconfigResult,
  StreamAddOutgoingParam,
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

/** Queues the bytes, drops the first `drop` and returns the next one (-1 when empty). */
export function fifoQueueAfterDrop(data: Uint8Array, drop: number): number {
  const queue = new FifoQueue<number>();
  for (let i = 0; i < data.length; i++) queue.push(data[i]);
  for (let i = 0; i < drop; i++) queue.shift();
  return queue.peek() ?? -1;
}

/** Serializes an Add Outgoing Streams parameter and returns the registered parameter count. */
export function streamAddOutgoingBytes(
  requestSequence: number,
  newStreams: number,
): Uint8Array {
  return Buffer.concat([
    new StreamAddOutgoingParam(requestSequence, newStreams).bytes,
    Buffer.from([Object.keys(RECONFIG_PARAM_BY_TYPES).length]),
  ]);
}
