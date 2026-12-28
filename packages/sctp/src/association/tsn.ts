// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/** Transmission Sequence Numbers: 32-bit serial numbers (RFC 1982). */

import { uint32Gt } from "../imports/commonSansIo";

export const SCTP_TSN_MODULO = 2 ** 32;

export function tsnMinusOne(a: number) {
  return (a - 1 + SCTP_TSN_MODULO) % SCTP_TSN_MODULO;
}

export function tsnPlusOne(a: number) {
  return (a + 1) % SCTP_TSN_MODULO;
}

/** Serial-number distance from `base` to `tsn` (RFC 1982), 0..2^32-1. */
export function tsnDistance(base: number, tsn: number) {
  return (tsn - base + SCTP_TSN_MODULO) % SCTP_TSN_MODULO;
}

/** Sorts TSNs in serial-number order after `base`, so the order holds across a wrap. */
export function sortTsns(tsns: Set<number>, base: number): number[] {
  const sorted: number[] = [];
  for (const tsn of tsns) sorted.push(tsn);
  return sorted.sort((a, b) => tsnDistance(base, a) - tsnDistance(base, b));
}

/** The TSNs of `tsns` after `last`. */
export function tsnsAfter(tsns: Set<number>, last: number): Set<number> {
  const after = new Set<number>();
  for (const tsn of tsns) {
    if (uint32Gt(tsn, last)) after.add(tsn);
  }
  return after;
}
