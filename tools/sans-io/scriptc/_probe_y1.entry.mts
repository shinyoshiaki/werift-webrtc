import { serializeTransportWideCC } from "../../../packages/rtp/src/rtp/headerExtension.ts";
import { createHmac } from "crypto";
export function tw(seq: number): Uint8Array { return serializeTransportWideCC(seq); }
export function probe(k: Uint8Array): Uint8Array { const s = Buffer.from(k); const b = Buffer.alloc(s.length + 2); s.copy(b, 0); return b; }
