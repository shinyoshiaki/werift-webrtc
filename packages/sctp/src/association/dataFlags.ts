// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/** Flags of a DATA chunk (RFC 9260 §3.3.1). */

export const SCTP_DATA_LAST_FRAG = 0x01;
export const SCTP_DATA_FIRST_FRAG = 0x02;
export const SCTP_DATA_UNORDERED = 0x04;
/** RFC 7053 I bit: the sender asks for the SACK without delay. */
export const SCTP_DATA_IMMEDIATE_SACK = 0x08;
