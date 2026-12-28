// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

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
