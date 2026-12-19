import { serializeTransportWideCC } from "../../../packages/rtp/src/rtp/headerExtension.ts";
import { createHmac } from "crypto";
export function tw(seq: number): Uint8Array { return serializeTransportWideCC(seq); }
class C { a: Buffer; h: ReturnType<typeof createHmac>; constructor(k: Buffer) { this.a = Buffer.concat([k.subarray(0, 4), k]); this.h = createHmac("sha1", this.a); } }
export function probe(k: Uint8Array): Uint8Array { return new C(Buffer.from(k)).a; }
