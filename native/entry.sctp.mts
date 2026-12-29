// The product facade with the optional SCTP slice (`native:build -- --with-sctp`).

export * from "./entry.mts";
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
