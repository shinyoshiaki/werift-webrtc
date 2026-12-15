// scriptc --lib facade for the Sans-I/O modules of packages/common.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import { encodeDerOid } from "../../../packages/common/src/asn1.ts";
import {
  decode,
  encode,
  types,
} from "../../../packages/common/src/binaryData.ts";
import { uint16Add, uint32Gt } from "../../../packages/common/src/number.ts";

export function add16(a: number, b: number): number {
  return uint16Add(a, b);
}

export function gt32(a: number, b: number): boolean {
  return uint32Gt(a, b);
}

export function derOid(oid: string): Uint8Array {
  return encodeDerOid(oid);
}

export function uint32RoundTrip(data: Uint8Array): Uint8Array {
  const value = decode(Buffer.from(data), types.uint32be) as number;
  return encode(value, types.uint32be);
}
