// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

// Adapted from ts-crc32 (MIT): https://github.com/shahradelahi/ts-crc32
type Input = string | Buffer | Uint8Array;

const POLY_CRC32 = 0xedb88320;
const POLY_CRC32C = 0x82f63b78;

function isBufferLike(input: Input): input is Buffer | Uint8Array {
  return typeof input !== "string";
}

function generateCRCTable(polynomial: number): Int32Array {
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

function generateSliceBy16Tables(table0: Int32Array): Int32Array[] {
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

  const out: Int32Array[] = [];
  for (n = 1; n < 16; ++n) {
    out[n - 1] = table.subarray(n * 256, n * 256 + 256);
  }
  return out;
}

function crcGenericString(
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

function crcBuffer(
  value: Buffer | Uint8Array,
  seed: number,
  table0: Int32Array,
  tables16: Int32Array[],
  start = 0,
  end = value.length,
) {
  let crc = seed ^ -1;
  let i = start;
  const sliceBy16End = end - 15;

  // Small inputs (including the 8 / 4 byte parts of a split checksum) only
  // need table0; skipping the slice-by-16 table destructuring matters on
  // per-packet paths.
  if (sliceBy16End > 0) {
    const [t1, t2, t3, t4, t5, t6, t7, t8, t9, ta, tb, tc, td, te, tf] =
      tables16;
    while (i < sliceBy16End) {
      crc =
        tf[value[i++] ^ (crc & 255)] ^
        te[value[i++] ^ ((crc >>> 8) & 255)] ^
        td[value[i++] ^ ((crc >>> 16) & 255)] ^
        tc[value[i++] ^ (crc >>> 24)] ^
        tb[value[i++]] ^
        ta[value[i++]] ^
        t9[value[i++]] ^
        t8[value[i++]] ^
        t7[value[i++]] ^
        t6[value[i++]] ^
        t5[value[i++]] ^
        t4[value[i++]] ^
        t3[value[i++]] ^
        t2[value[i++]] ^
        t1[value[i++]] ^
        table0[value[i++]];
    }
  }

  for (; i < end; ) {
    crc = (crc >>> 8) ^ table0[(crc ^ value[i++]) & 0xff];
  }
  return ~crc >>> 0;
}

const table32 = generateCRCTable(POLY_CRC32);
const tables32By16 = generateSliceBy16Tables(table32);
const table32c = generateCRCTable(POLY_CRC32C);
const tables32cBy16 = generateSliceBy16Tables(table32c);

export function crc32(input: Input, seed = 0): number {
  if (isBufferLike(input)) {
    return crcBuffer(input, seed, table32, tables32By16);
  }
  return crcGenericString(input, seed, table32);
}

export function crc32c(input: Input, seed = 0): number {
  if (isBufferLike(input)) {
    return crcBuffer(input, seed, table32c, tables32cBy16);
  }
  return crcGenericString(input, seed, table32c);
}

/**
 * CRC32c of `input[start..end)` without creating a slice view.
 * @internal
 */
export function crc32cRange(
  input: Buffer | Uint8Array,
  seed = 0,
  start = 0,
  end = input.length,
): number {
  return crcBuffer(input, seed, table32c, tables32cBy16, start, end);
}
