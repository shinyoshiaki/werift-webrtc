// Product facade of the werift native library (`scriptc build --lib`).
// Only re-exports: each vertical slice lives in slices/, and native/profile.json
// lists the exports that become C symbols.

export { nativeLastError, nativeSchemaHash } from "./slices/library.mts";
export {
  sctpAbort,
  sctpFree,
  sctpNew,
  sctpPacket,
  sctpPollOutput,
  sctpPollTimeout,
  sctpResetStreams,
  sctpSend,
  sctpStart,
  sctpTimer,
} from "./slices/sctp.mts";
export {
  srtpCommitUnprotectRtcp,
  srtpCommitUnprotectRtp,
  srtpFree,
  srtpNew,
  srtpPlanProtectRtcp,
  srtpPlanProtectRtp,
  srtpPlanUnprotectRtcp,
  srtpPlanUnprotectRtp,
  srtpSessionKeys,
} from "./slices/srtp.mts";
export {
  turnClientClosed,
  turnClientData,
  turnFree,
  turnNew,
  turnPollOutput,
  turnPollTimeout,
  turnRelayBindFailed,
  turnRelayBound,
  turnRelayPacket,
  turnTimer,
} from "./slices/turnServer.mts";
