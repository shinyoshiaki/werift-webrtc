// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { type Chunk, DataChunk } from "../chunk";
import { dataChunkBookSize } from "./mtu";

/** A chunk with what `bundleChunks` needs of it. */
export type BundleItem = { type: number; size: number; chunk: Chunk };

/** Length of `chunk` on the wire, padding included. */
export function chunkWireSize(chunk: Chunk): number {
  return chunk instanceof DataChunk
    ? dataChunkBookSize(chunk.userData.length)
    : chunk.byteLength;
}

export function bundleItem(chunk: Chunk): BundleItem {
  return { type: chunk.type, size: chunkWireSize(chunk), chunk };
}
