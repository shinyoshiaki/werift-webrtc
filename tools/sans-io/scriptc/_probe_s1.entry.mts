import { createHmac } from "crypto";
import { serializeTransportWideCC } from "../../../packages/rtp/src/rtp/headerExtension.ts";
class H {
  auth: ReturnType<typeof createHmac>;
  constructor(key: Buffer) { this.auth = createHmac("sha1", key); }
}
export function tw(seq: number): Uint8Array { return serializeTransportWideCC(seq); }
export function probe(k: Uint8Array): Uint8Array { const h = new H(Buffer.from(k)); return h.auth.update(Buffer.from(k)).digest(); }
