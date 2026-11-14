// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

export type WebRtcDomExceptionName =
  | "AbortError"
  | "InvalidAccessError"
  | "InvalidModificationError"
  | "InvalidStateError"
  | "NotAllowedError"
  | "NotFoundError"
  | "NotReadableError"
  | "NotSupportedError"
  | "OperationError";

export function createWebRtcDomException(
  name: WebRtcDomExceptionName,
  message: string = name,
) {
  return new DOMException(message, name);
}

export function createWebRtcTypeError(message: string) {
  return new TypeError(message);
}
