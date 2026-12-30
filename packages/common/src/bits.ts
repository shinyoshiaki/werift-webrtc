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
 * Reads `length` bits of the octet `bits` from `startIndex` (0 is the most
 * significant bit), cut at the end of the octet. Parsers rely on an exception
 * when a truncated payload supplies `undefined` or a start index is outside
 * the byte.
 * @throws {RangeError} `bits` is not an octet or `startIndex` is outside it
 */
export function getBit(bits: number, startIndex: number, length: number = 1) {
  if (!(bits >= 0 && bits <= 0xff)) {
    throw new RangeError("getBit: not an octet");
  }
  if (!(startIndex >= 0 && startIndex < 8)) {
    throw new RangeError("getBit: start index is outside the octet");
  }
  const end = Math.min(startIndex + length, 8);
  return (bits >> (8 - end)) & ((1 << (end - startIndex)) - 1);
}
