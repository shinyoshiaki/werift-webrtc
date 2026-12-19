// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

export {
  decodeSpedAck,
  decodeSpedData,
  encodeSpedAck,
  encodeSpedData,
  isDtlsHandshakeDemux,
  spedDataCrc32,
} from "./codec";
export {
  DTLS_IN_STUN_ACK,
  DTLS_IN_STUN_DATA,
  SPED_ACK_MAX,
  SPED_OUTER_MTU,
} from "./constants";
export type { SpedMtuIceCredentials } from "./mtu";
export {
  defaultSpedDtlsMtu,
  estimatedStunSizeAfterSped,
  maxPayloadFitting,
  remainingDataValueBudget,
  spedBindingRequestSkeleton,
  spedBindingResponseSkeleton,
  spedDtlsMtuForIceCredentials,
} from "./mtu";
export { SpedSession } from "./session";
export type {
  SpedDecodedAck,
  SpedDecodedData,
  SpedPeerSupport,
  SpedState,
} from "./types";
