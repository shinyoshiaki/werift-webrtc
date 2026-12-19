import { serializeTransportWideCC } from "../../../packages/rtp/src/rtp/headerExtension.ts";
import { createHmac } from "crypto";
export function tw(seq: number): Uint8Array { return serializeTransportWideCC(seq); }
export function probe(k: Uint8Array): Uint8Array { return Buffer.from(k).subarray(0, 4); }
