// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

export type SpedState =
  | "disabled"
  | "probing"
  | "active"
  | "fallback"
  | "complete";

export type SpedPeerSupport = "unknown" | "supported" | "unsupported";

export type SpedDecodedData =
  | { kind: "empty" }
  | { kind: "datagram"; bytes: Buffer }
  | { kind: "invalid-demux" };

export type SpedDecodedAck =
  | { kind: "ignore" }
  | { kind: "crcs"; crcs: number[] };
