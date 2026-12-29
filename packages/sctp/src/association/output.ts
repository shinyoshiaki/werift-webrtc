// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/** What an association gives its host: events and errors. */

// # events

export type SCTPConnectionState = "new" | "closed" | "connected" | "connecting";

/**
 * How a `SCTP.send` call ended.
 * @see tests/sendResult.test.ts "sent: the message's last chunk was handed to the network"
 * @see tests/sendResult.test.ts "abandoned: a message that expired before it was handed to the network"
 * @see tests/sendResult.test.ts "discarded: the association closed before the message was handed to the network"
 * @see tests/sendResult.test.ts "discarded: a send() on a stopped association"
 * @see tests/sendResult.test.ts "discarded: an empty send() on a stopped association"
 * @enum
 */
export const SctpSendResult = {
  sent: "sent",
  abandoned: "abandoned",
  discarded: "discarded",
} as const;
export type SctpSendResult =
  (typeof SctpSendResult)[keyof typeof SctpSendResult];

/** A message handed to the application. */
export interface SctpMessageEvent {
  readonly type: "message";
  readonly streamId: number;
  readonly ppId: number;
  readonly data: Buffer;
}
export interface SctpStateEvent {
  readonly type: "state";
  readonly state: SCTPConnectionState;
}
/** See `SCTP.onReconfigStreams`. */
export interface SctpStreamsResetEvent {
  readonly type: "streamsReset";
  readonly streamIds: number[];
  readonly direction: "outgoing" | "incoming";
}
/** How the {@link SctpAssociation.send} that returned `id` ended; once each. */
export interface SctpSendResultEvent {
  readonly type: "sendResult";
  readonly id: number;
  readonly result: SctpSendResult;
}
/** `flush`: a transmission ended. `sackReceived`: a SACK was processed. */
export interface SctpSignalEvent {
  readonly type: "flush" | "sackReceived";
}
export type SctpEvent =
  | SctpMessageEvent
  | SctpStateEvent
  | SctpStreamsResetEvent
  | SctpSendResultEvent
  | SctpSignalEvent;

export const FLUSH_EVENT: SctpSignalEvent = { type: "flush" };
export const SACK_RECEIVED_EVENT: SctpSignalEvent = { type: "sackReceived" };

// # errors

/**
 * Thrown by a transport's send when the permission an association start was
 * sending under has been withdrawn (e.g. WebRTC early server data revoked,
 * or its carrier generation became stale). Only this error cancels an
 * in-progress start; any other send failure is treated as packet loss and
 * left to T1 retransmission.
 */
export class SCTPSendPermissionRevokedError extends Error {
  readonly code = "SCTP_SEND_PERMISSION_REVOKED" as const;

  constructor(message = "SCTP send permission revoked") {
    super(message);
    this.name = "SCTPSendPermissionRevokedError";
  }
}

/** A pre-established association was deliberately abandoned by its owner. */
export class SCTPStartCancelledError extends Error {
  readonly code = "SCTP_START_CANCELLED" as const;

  constructor(message = "SCTP association start cancelled") {
    super(message);
    this.name = "SCTPStartCancelledError";
  }
}
