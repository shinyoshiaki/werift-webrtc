// Product facade of the werift native library (`scriptc build --lib`).
// Only re-exports: each vertical slice lives in slices/, and native/profile.json
// lists the exports that become C symbols. The optional slices are in
// entry.sctp.mts: a module that is only imported runs its initializers too.

export { nativeLastError, nativeSchemaHash } from "./slices/library.mts";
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
