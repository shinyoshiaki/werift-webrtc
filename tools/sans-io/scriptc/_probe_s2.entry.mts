import { createHmac } from "crypto";
import { serializeTransportWideCC } from "../../../packages/rtp/src/rtp/headerExtension.ts";
export function tw(seq: number): Uint8Array { return serializeTransportWideCC(seq); }
export function probe(k: Uint8Array): Uint8Array { const key = Buffer.from(k); let s = Buffer.from(key); s = Buffer.concat([s, Buffer.from([0, 0])]); for (let i = 0; i < s.length; i++) s[i] ^= 1; return createHmac("sha1", s).update(key).digest().subarray(0, 4); }
