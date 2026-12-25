/**
 * The string / BigInt implementations the per-packet helpers replaced, kept
 * as oracles of `packetOracleProperty.test.ts`.
 */

export function getBitByString(bits: number, startIndex: number, length = 1) {
  let bin = bits.toString(2).split("");
  bin = [...Array(8 - bin.length).fill("0"), ...bin];
  return Number.parseInt(
    bin.slice(startIndex, startIndex + length).join(""),
    2,
  );
}

export function uint32AddByBigInt(a: number, b: number) {
  return Number((BigInt(a) + BigInt(b)) & 0xffffffffn);
}

/** Bit by bit, without tables. */
export function crc32cByBit(bytes: Uint8Array, seed = 0) {
  let crc = seed ^ -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = crc & 1 ? 0x82f63b78 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return ~crc >>> 0;
}

/** The replay window as one BigInt: bit i set = index (highest - i) received. */
export class BigIntReplayWindow {
  private highest = -1;
  private received = 0n;
  private readonly size: number;

  constructor(size: number) {
    this.size = size;
  }

  check(index: number) {
    if (this.highest < 0 || index > this.highest) return true;
    const delta = this.highest - index;
    if (delta >= this.size) return false;
    return ((this.received >> BigInt(delta)) & 1n) === 0n;
  }

  accept(index: number) {
    if (this.highest < 0) {
      this.highest = index;
      this.received = 1n;
      return;
    }
    if (index > this.highest) {
      const shift = index - this.highest;
      const mask = (1n << BigInt(this.size)) - 1n;
      this.received =
        shift >= this.size
          ? 1n
          : ((this.received << BigInt(shift)) | 1n) & mask;
      this.highest = index;
      return;
    }
    this.received |= 1n << BigInt(this.highest - index);
  }
}
