import { serializeTransportWideCC } from "../../../packages/rtp/src/rtp/headerExtension.ts";
export function tw(seq: number): Uint8Array { return serializeTransportWideCC(seq); }
class K {
  masterSalt: Buffer;
  key: Buffer;
  constructor(salt: Buffer) {
    this.masterSalt = salt;
    const diff = 14 - salt.length;
    if (diff > 0) this.masterSalt = Buffer.concat([salt, Buffer.alloc(diff)]);
    this.key = this.kdfBlock(0, 0);
  }
  private kdfBlock(label: number, counter: number): Buffer {
    const block = Buffer.alloc(this.masterSalt.length + 2);
    this.masterSalt.copy(block, 0);
    block[this.masterSalt.length - 7] ^= label;
    block.writeUInt16BE(counter, this.masterSalt.length);
    return block;
  }
}
export function probe(k: Uint8Array): Uint8Array { return new K(Buffer.from(k)).key; }
