import { serializeTransportWideCC } from "../../../packages/rtp/src/rtp/headerExtension.ts";
import { createHmac } from "crypto";
export function tw(seq: number): Uint8Array { return serializeTransportWideCC(seq); }
export function probe(k: Uint8Array): Uint8Array { const key = Buffer.from(k); const h = createHmac("sha1", key); return h.update(key).digest(); }
