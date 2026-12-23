// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

export class SrtpAuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SrtpAuthenticationError";
  }
}

/**
 * A packet whose SRTP/SRTCP index was already received, or is older than the
 * replay window (RFC 3711 §3.3.2). Subclasses SrtpAuthenticationError so
 * receivers that drop unauthenticated packets drop replays the same way.
 */
export class SrtpReplayError extends SrtpAuthenticationError {
  constructor(message: string) {
    super(message);
    this.name = "SrtpReplayError";
  }
}

/** The ROC of an SSRC is used up; new keys are required (RFC 3711 §9.2). */
export class SrtpRolloverCounterOverflowError extends Error {
  constructor(ssrc: number) {
    super(
      `SRTP rollover counter exhausted for ssrc ${ssrc}, re-keying required`,
    );
    this.name = "SrtpRolloverCounterOverflowError";
  }
}

/** The SRTCP counterpart of {@link SrtpRolloverCounterOverflowError}. */
export class SrtcpIndexOverflowError extends Error {
  constructor(ssrc: number) {
    super(`SRTCP index exhausted for ssrc ${ssrc}, re-keying required`);
    this.name = "SrtcpIndexOverflowError";
  }
}
