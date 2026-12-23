// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { binaryData } from "../imports/commonSansIo";

const { encode } = binaryData;

export function encodeBuffer<S extends binaryData.Schema>(
  obj: object,
  spec: S,
) {
  return encode(obj, spec);
}
