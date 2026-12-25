// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

export class BitWriter {
  private bitLength: number;

  value = 0;

  constructor(bitLength: number) {
    this.bitLength = bitLength;
  }

  set(size: number, startIndex: number, value: number) {
    value &= (1 << size) - 1;
    this.value |= value << (this.bitLength - size - startIndex);

    return this;
  }

  get buffer() {
    const length = Math.ceil(this.bitLength / 8);
    const buf = Buffer.alloc(length);
    buf.writeUIntBE(this.value, 0, length);
    return buf;
  }
}

/**
 * Reads `length` bits of a byte from `startIndex`, counted from the most
 * significant bit.
 * @throws {RangeError} `bits` is not a byte, as when it was read past the end,
 * or `startIndex` is not in it
 */
export function getBit(bits: number, startIndex: number, length: number = 1) {
  if (!(bits >= 0 && bits <= 0xff)) throw new RangeError("not a byte");
  if (!(startIndex >= 0 && startIndex < 8)) {
    throw new RangeError("not a bit of a byte");
  }
  const end = Math.min(startIndex + length, 8);
  return (bits >> (8 - end)) & ((1 << (end - startIndex)) - 1);
}
