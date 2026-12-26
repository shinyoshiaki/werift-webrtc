// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * SCTP chunk bundling (RFC 9260 §6.10): which chunks of one transmission go
 * into which packet. Pure and independent of the chunk classes of `chunk.ts`
 * (`chunk.ts` is not Sans-I/O yet), so it only sees what it needs of a chunk:
 * its type and its length on the wire. Serializing the packets stays with
 * `serializePacket`.
 *
 * The layout follows libwebrtc's dcsctp (`TransmissionControlBlock::
 * SendBufferedPackets`): the control chunks of the transmission go into the
 * first packet in the order COOKIE ECHO / COOKIE ACK, SACK, FORWARD TSN,
 * RE-CONFIG, then the DATA chunks fill packets up to the size limit in the
 * order given. pion/sctp packs DATA chunks the same way
 * (`bundleDataChunksIntoPackets`).
 */

/** What the bundler needs of a chunk. */
export interface BundleChunk {
  /** Chunk type (RFC 9260 §3.2). */
  readonly type: number;
  /** Length on the wire, padding included (the length of `chunk.bytes`). */
  readonly size: number;
}

/**
 * The control chunks of a transmission, one of each kind at most. Their
 * order in the packet is decided by `bundleChunks`, not by the caller.
 */
export interface BundleControl<T extends BundleChunk> {
  /** COOKIE ECHO (initiator) or COOKIE ACK (responder): always first (RFC 9260 §5.1). */
  readonly cookie?: T;
  readonly sack?: T;
  readonly forwardTsn?: T;
  /** A new RE-CONFIG request (RFC 6525). */
  readonly reconfig?: T;
}

export interface BundleInput<T extends BundleChunk> {
  /** Bytes of chunks one packet may hold: the MTU minus the common header. */
  readonly capacity: number;
  readonly control?: BundleControl<T>;
  /** DATA chunks in the order they are to be sent. */
  readonly data: readonly T[];
  /**
   * Build the first packet only and return the chunks that did not fit in
   * `rest` (COOKIE ECHO: no other packet until the COOKIE ACK, RFC 9260 §5.1).
   */
  readonly firstPacketOnly?: boolean;
}

export interface BundleResult<T extends BundleChunk> {
  /** Packets in sending order, each a non-empty list of chunks. */
  readonly packets: T[][];
  /** With `firstPacketOnly`: the DATA chunks left for later, in order. */
  readonly rest: T[];
  /**
   * The control chunks that did not fit next to the earlier ones in the
   * first packet, in packet order; the caller sends them later.
   */
  readonly deferredControl: T[];
}

/** INIT (1), INIT ACK (2) and SHUTDOWN COMPLETE (14) MUST NOT be bundled (RFC 9260 §6.10). */
export function isUnbundledChunkType(type: number): boolean {
  return type === 1 || type === 2 || type === 14;
}

/** The control chunks of `control` in packet order. */
export function orderedControlChunks<T extends BundleChunk>(
  control: BundleControl<T> | undefined,
): T[] {
  const ordered: T[] = [];
  if (!control) return ordered;
  if (control.cookie) ordered.push(control.cookie);
  if (control.sack) ordered.push(control.sack);
  if (control.forwardTsn) ordered.push(control.forwardTsn);
  if (control.reconfig) ordered.push(control.reconfig);
  return ordered;
}

/**
 * Whether a chunk of `size` bytes goes into a packet that already holds
 * `used` bytes of chunks: when it fits in `capacity`, or when the packet is
 * still empty (a chunk larger than `capacity` gets a packet of its own).
 */
export function fitsInPacket(
  used: number,
  size: number,
  capacity: number,
): boolean {
  return used === 0 || used + size <= capacity;
}

/**
 * The control chunks of `control` that go into the first packet, in packet
 * order (`orderedControlChunks`), and those left for a later transmission.
 * A control chunk is taken while it fits in `capacity` next to the ones
 * taken before it; the first one is always taken, alone when it is larger
 * than `capacity`. A chunk that does not fit is deferred and the ones after
 * it are still tried, so the packet never holds more than `capacity` bytes
 * unless it is that single first chunk.
 *
 * An unbundled chunk type (`isUnbundledChunkType`) among them is a
 * programming error (throws).
 */
export function selectControlChunks<T extends BundleChunk>(
  control: BundleControl<T> | undefined,
  capacity: number,
): { chunks: T[]; deferred: T[]; used: number } {
  const chunks: T[] = [];
  const deferred: T[] = [];
  let used = 0;
  for (const chunk of orderedControlChunks(control)) {
    if (isUnbundledChunkType(chunk.type)) {
      throw new Error(
        `chunk type ${chunk.type} is not a bundled control chunk`,
      );
    }
    if (fitsInPacket(used, chunk.size, capacity)) {
      chunks.push(chunk);
      used += chunk.size;
    } else {
      deferred.push(chunk);
    }
  }
  return { chunks, deferred, used };
}

/**
 * Splits one transmission into packets.
 *
 * - The control chunks go into the first packet, in the order of
 *   `orderedControlChunks`, as far as they fit (`selectControlChunks`); the
 *   ones that do not fit are returned in `deferredControl` for the next
 *   transmission instead of pushing the packet over `capacity`.
 * - DATA chunks follow in the given order, filling each packet up to
 *   `capacity`; a chunk that does not fit starts the next packet. A chunk
 *   larger than `capacity` gets a packet of its own.
 * - A DATA-list chunk of an unbundled type (`isUnbundledChunkType`) gets a
 *   packet of its own; such a control chunk is a programming error (throws).
 * - With `firstPacketOnly`, only the first packet is built and the chunks
 *   after it are returned in `rest`.
 *
 * Every input chunk appears exactly once, in input order, across `packets`,
 * `deferredControl` and `rest`; no packet is empty, and a packet holds more
 * than `capacity` bytes only when it is a single chunk.
 */
export function bundleChunks<T extends BundleChunk>(
  input: BundleInput<T>,
): BundleResult<T> {
  const packets: T[][] = [];
  const rest: T[] = [];
  const selected = selectControlChunks(input.control, input.capacity);
  let current: T[] = selected.chunks;
  let used = selected.used;

  const close = () => {
    if (current.length > 0) packets.push(current);
    current = [];
    used = 0;
  };

  for (let i = 0; i < input.data.length; i++) {
    const chunk = input.data[i];
    const unbundled = isUnbundledChunkType(chunk.type);
    const fits = !unbundled && used + chunk.size <= input.capacity;
    if (!fits && current.length > 0) {
      close();
    }
    if (input.firstPacketOnly && packets.length > 0) {
      for (let j = i; j < input.data.length; j++) rest.push(input.data[j]);
      break;
    }
    current.push(chunk);
    used += chunk.size;
    if (unbundled) close();
  }
  close();
  return { packets, rest, deferredControl: selected.deferred };
}
