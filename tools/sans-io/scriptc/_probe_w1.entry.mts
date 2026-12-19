import { serializeTransportWideCC } from "../../../packages/rtp/src/rtp/headerExtension.ts";
export function tw(seq: number): Uint8Array { return serializeTransportWideCC(seq); }
export function probe(k: Uint8Array): Uint8Array { return Buffer.from([k.length, 0, 0]); }
