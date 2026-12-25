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
 * `length` bits of the octet `bits` from `startIndex` (0 is the most
 * significant bit), cut at the end of the octet.
 *
 * Throws unless `bits` is an octet: parsers read past the end of a truncated
 * payload as `undefined` and rely on the exception.
 * @throws RangeError
 */
export function getBit(bits: number, startIndex: number, length: number = 1) {
  if (!(bits >= 0 && bits <= 0xff)) {
    throw new RangeError("getBit: not an octet");
  }
  const end = Math.min(8, startIndex + length);
  return (bits >> (8 - end)) & ((1 << (end - startIndex)) - 1);
}
