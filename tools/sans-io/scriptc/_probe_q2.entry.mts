import { bufferWriter } from "../../../packages/common/src/sansio.ts";
export function a(k: Uint8Array): Uint8Array { return bufferWriter([2], [k.length]); }
export function probe(k: Uint8Array): Uint8Array { const key = Buffer.from(k); const out = Buffer.alloc(16); key.copy(out); return Buffer.concat([out, Buffer.from([0, 0])]); }
