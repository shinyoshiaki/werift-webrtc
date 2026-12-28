// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/** Values of header fields: stream IDs, PPIDs. */

export const UINT16_MAX = 0xffff;
export const UINT32_MAX = 0xffffffff;

/**
 * The integer a header field of 0..`max` carries for `value`, or undefined
 * when the field cannot hold it: as `Buffer.writeUInt16BE` / `writeUInt32BE`
 * always wrote it, a fraction is truncated and NaN is 0. A value those would
 * throw on must never get into a chunk: it would fail the whole packet, and
 * with it the other chunks bundled there.
 * Test: tests/sendInput.test.ts "an out-of-range %s rejects and the messages around it are all delivered (%s)"
 * Test: tests/sendInput.test.ts "a %s that develop delivered is still delivered (%s)"
 */
export function toWireUint(value: number, max: number): number | undefined {
  return value < 0 || value > max ? undefined : value >>> 0;
}

/** The keys of a map by stream ID, in ascending order. */
export function sortedKeys<T>(map: Map<number, T>): number[] {
  const keys: number[] = [];
  map.forEach((_, key) => {
    keys.push(key);
  });
  return keys.sort((a, b) => a - b);
}
