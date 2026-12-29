// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

// Adapted from ts-crc32 (MIT): https://github.com/shahradelahi/ts-crc32
// Shared by crc.ts and crc32c.ts, which hold the tables. Internal: no barrel
// re-exports it.

export type CrcInput = string | Buffer | Uint8Array;

export function isBufferLike(input: CrcInput): input is Buffer | Uint8Array {
  return typeof input !== "string";
}

export function generateCRCTable(polynomial: number): Int32Array {
  const table = new Int32Array(256);
  let c = 0;
  for (let n = 0; n < 256; ++n) {
    c = n;
    c = c & 1 ? polynomial ^ (c >>> 1) : c >>> 1;
    c = c & 1 ? polynomial ^ (c >>> 1) : c >>> 1;
    c = c & 1 ? polynomial ^ (c >>> 1) : c >>> 1;
    c = c & 1 ? polynomial ^ (c >>> 1) : c >>> 1;
    c = c & 1 ? polynomial ^ (c >>> 1) : c >>> 1;
    c = c & 1 ? polynomial ^ (c >>> 1) : c >>> 1;
    c = c & 1 ? polynomial ^ (c >>> 1) : c >>> 1;
    c = c & 1 ? polynomial ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
}

/**
 * The 16 slice-by-16 tables in one array (table k at `k * 256`; table 0 is
 * `table0`), so a checksum reads them without looking up 16 arrays first.
 */
export function generateSliceBy16Tables(table0: Int32Array): Int32Array {
  const table = new Int32Array(4096);
  let c = 0;
  let v = 0;
  let n = 0;

  for (n = 0; n < 256; ++n) table[n] = table0[n];
  for (n = 0; n < 256; ++n) {
    v = table0[n];
    for (c = 256 + n; c < 4096; c += 256) {
      v = table[c] = (v >>> 8) ^ table0[v & 0xff];
    }
  }
  return table;
}

export function crcGenericString(
  value: string,
  seed: number,
  table0: Int32Array,
): number {
  let crc = seed ^ -1;
  let i = 0;
  const len = value.length;
  let c = 0;
  let d = 0;

  while (i < len) {
    c = value.charCodeAt(i++);
    if (c < 0x80) {
      crc = (crc >>> 8) ^ table0[(crc ^ c) & 0xff];
    } else if (c < 0x800) {
      crc = (crc >>> 8) ^ table0[(crc ^ (192 | ((c >> 6) & 31))) & 0xff];
      crc = (crc >>> 8) ^ table0[(crc ^ (128 | (c & 63))) & 0xff];
    } else if (c >= 0xd800 && c < 0xe000) {
      c = (c & 1023) + 64;
      d = value.charCodeAt(i++) & 1023;
      crc = (crc >>> 8) ^ table0[(crc ^ (240 | ((c >> 8) & 7))) & 0xff];
      crc = (crc >>> 8) ^ table0[(crc ^ (128 | ((c >> 2) & 63))) & 0xff];
      crc =
        (crc >>> 8) ^
        table0[(crc ^ (128 | ((d >> 6) & 15) | ((c & 3) << 4))) & 0xff];
      crc = (crc >>> 8) ^ table0[(crc ^ (128 | (d & 63))) & 0xff];
    } else {
      crc = (crc >>> 8) ^ table0[(crc ^ (224 | ((c >> 12) & 15))) & 0xff];
      crc = (crc >>> 8) ^ table0[(crc ^ (128 | ((c >> 6) & 63))) & 0xff];
      crc = (crc >>> 8) ^ table0[(crc ^ (128 | (c & 63))) & 0xff];
    }
  }
  return ~crc >>> 0;
}

export function crcBuffer(
  value: Buffer | Uint8Array,
  seed: number,
  t: Int32Array,
  start = 0,
  end = value.length,
) {
  let crc = seed ^ -1;
  let i = start;
  const sliceBy16End = end - 15;

  while (i < sliceBy16End) {
    crc =
      t[0xf00 | (value[i] ^ (crc & 255))] ^
      t[0xe00 | (value[i + 1] ^ ((crc >>> 8) & 255))] ^
      t[0xd00 | (value[i + 2] ^ ((crc >>> 16) & 255))] ^
      t[0xc00 | (value[i + 3] ^ (crc >>> 24))] ^
      t[0xb00 | value[i + 4]] ^
      t[0xa00 | value[i + 5]] ^
      t[0x900 | value[i + 6]] ^
      t[0x800 | value[i + 7]] ^
      t[0x700 | value[i + 8]] ^
      t[0x600 | value[i + 9]] ^
      t[0x500 | value[i + 10]] ^
      t[0x400 | value[i + 11]] ^
      t[0x300 | value[i + 12]] ^
      t[0x200 | value[i + 13]] ^
      t[0x100 | value[i + 14]] ^
      t[value[i + 15]];
    i += 16;
  }

  for (; i < end; ) {
    crc = (crc >>> 8) ^ t[(crc ^ value[i++]) & 0xff];
  }
  return ~crc >>> 0;
}
