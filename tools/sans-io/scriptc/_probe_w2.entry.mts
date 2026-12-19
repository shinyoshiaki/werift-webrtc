import { serializeTransportWideCC } from "../../../packages/rtp/src/rtp/headerExtension.ts";
export function tw(seq: number): Uint8Array { return serializeTransportWideCC(seq); }
export function probe(k: Uint8Array): Uint8Array { const s = Buffer.from(k); const l = Buffer.from([1, 0, 0]); for (let i = l.length - 1, j = s.length - 1; i >= 0; i--, j--) { s[j] = s[j] ^ l[i]; } return s; }
