// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { binaryData } from "../imports/commonSansIo";

const { encode } = binaryData;

export function encodeBuffer(obj: object, spec: binaryData.Schema) {
  return encode(obj, spec);
}
