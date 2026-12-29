// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

// Only SCTP needs CRC32c, and its tables (17 KiB) are built when this module
// loads. So it is not in the Sans-I/O barrel (sansio.ts): a native library
// without SCTP would keep them in every instance.

import {
  type CrcInput,
  crcBuffer,
  crcGenericString,
  generateCRCTable,
  generateSliceBy16Tables,
  isBufferLike,
} from "./crcCore";

const table = generateCRCTable(0x82f63b78);
const tablesBy16 = generateSliceBy16Tables(table);

export function crc32c(input: CrcInput, seed = 0): number {
  if (isBufferLike(input)) {
    return crcBuffer(input, seed, tablesBy16);
  }
  return crcGenericString(input, seed, table);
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
  return crcBuffer(input, seed, tablesBy16, start, end);
}
