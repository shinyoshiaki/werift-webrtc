// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

// Extends EncodedVideoChunk, allowing a new "init" type
export interface Chunk {
  type: "init" | "key" | "delta";
  timestamp: number; // microseconds
  duration: number; // microseconds
  data: Uint8Array;
}
