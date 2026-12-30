// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import {
  type CrcInput,
  crcBuffer,
  crcGenericString,
  generateCRCTable,
  generateSliceBy16Tables,
  isBufferLike,
} from "./crcCore";

const table = generateCRCTable(0xedb88320);
const tablesBy16 = generateSliceBy16Tables(table);

export function crc32(input: CrcInput, seed = 0): number {
  if (isBufferLike(input)) {
    return crcBuffer(input, seed, tablesBy16);
  }
  return crcGenericString(input, seed, table);
}
