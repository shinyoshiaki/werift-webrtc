import type { RtpPacket } from "../../imports/rtp";

/**
 * Bounds of the sender's NACK retransmission history (werift extension).
 * Every bound is always enforced; omitted values take the defaults below.
 * @see tests/media/retransmissionHistory.test.ts
 */
export type RetransmissionHistoryOptions = {
  /**
   * A packet sent longer ago than this (ms) is not retransmitted.
   * Default: no age limit (only the packet / byte caps apply).
   */
  durationMs?: number;
  /**
   * Max packets kept. Default 128, or 4096 when `durationMs` is set.
   * Clamped to 1..{@link MAX_RETRANSMISSION_HISTORY_PACKETS}.
   */
  maxPackets?: number;
  /**
   * Max logical bytes kept (RTP header + payload of each packet; payloads
   * shared with other senders are counted by every sender). Default
   * unlimited, or 8 MiB when `durationMs` is set.
   */
  maxBytes?: number;
  /**
   * A packet already retransmitted less than this many ms ago is not
   * retransmitted again for a repeated NACK. Default 0 (always retransmit).
   */
  minRetransmitIntervalMs?: number;
};

/** Werift extension: counters of the sender's NACK retransmission history. */
export type RetransmissionHistoryStats = {
  /** Packets currently kept. */
  packets: number;
  /** Logical bytes currently kept. */
  bytes: number;
  /** NACKed sequence numbers found in the history. */
  hits: number;
  /** NACKed sequence numbers not found (never sent, evicted, expired, cleared). */
  misses: number;
  /** NACKed sequence numbers found but skipped by `minRetransmitIntervalMs`. */
  suppressed: number;
  evictedByAge: number;
  evictedByCount: number;
  evictedByBytes: number;
};

/**
 * Hard cap of `maxPackets`: half the 16-bit sequence space, so an entry is
 * always evicted before its sequence number can come round again.
 */
export const MAX_RETRANSMISSION_HISTORY_PACKETS = 32768;
const DEFAULT_MAX_PACKETS = 128;
const DEFAULT_TIMED_MAX_PACKETS = 4096;
const DEFAULT_TIMED_MAX_BYTES = 8 * 1024 * 1024;

export type ResolvedRetransmissionHistoryOptions = {
  durationMs: number;
  maxPackets: number;
  maxBytes: number;
  minRetransmitIntervalMs: number;
};

const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * `RTCRtpSenderOptions.retransmissionHistory` → effective bounds. Invalid
 * values (NaN, negative, 0, non-numbers) fall back to the default; too large
 * `maxPackets` is clamped.
 */
export function resolveRetransmissionHistoryOptions(
  options: RetransmissionHistoryOptions | undefined,
): ResolvedRetransmissionHistoryOptions {
  const timed = positive(options?.durationMs);
  const maxPackets = positive(options?.maxPackets)
    ? Math.min(
        Math.max(1, Math.floor(options.maxPackets)),
        MAX_RETRANSMISSION_HISTORY_PACKETS,
      )
    : timed
      ? DEFAULT_TIMED_MAX_PACKETS
      : DEFAULT_MAX_PACKETS;
  return {
    durationMs: timed ? options!.durationMs! : Infinity,
    maxPackets,
    maxBytes: positive(options?.maxBytes)
      ? options.maxBytes
      : timed
        ? DEFAULT_TIMED_MAX_BYTES
        : Infinity,
    minRetransmitIntervalMs: positive(options?.minRetransmitIntervalMs)
      ? options.minRetransmitIntervalMs
      : 0,
  };
}

/**
 * Media packets as sent on the wire (after SSRC / PT / continuity rewrite),
 * looked up by sequence number for NACK.
 *
 * Slots are indexed by `seq % slotCount` (a power of two ≥ maxPackets, so
 * 65536 is a multiple and wraparound keeps slots evenly spaced) and each slot
 * keeps the full sequence number, so a lookup never returns a packet of
 * another sequence number. A send-order FIFO of (slot, token) drives the
 * count / age / byte eviction; a slot overwritten or cleared bumps its token,
 * which turns its FIFO entry into a tombstone. `put` is amortized O(1).
 */
export class RetransmissionHistory {
  readonly options: ResolvedRetransmissionHistoryOptions;
  private readonly slotMask: number;
  private readonly packets: (RtpPacket | undefined)[];
  private readonly seqs: Int32Array;
  private readonly sentAt: Float64Array;
  private readonly lastRetransmitAt: Float64Array;
  private readonly sizes: Float64Array;
  private readonly tokens: Uint32Array;
  // send-order FIFO (ring of slot / token pairs; grows only with tombstones)
  private fifoSlots: Int32Array;
  private fifoTokens: Uint32Array;
  private fifoHead = 0;
  private fifoLength = 0;
  private liveCount = 0;
  private liveBytes = 0;
  private hits = 0;
  private misses = 0;
  private suppressed = 0;
  private evictedByAge = 0;
  private evictedByCount = 0;
  private evictedByBytes = 0;

  constructor(options?: RetransmissionHistoryOptions) {
    this.options = resolveRetransmissionHistoryOptions(options);
    let slotCount = 1;
    while (slotCount < this.options.maxPackets) slotCount *= 2;
    this.slotMask = slotCount - 1;
    this.packets = new Array(slotCount).fill(undefined);
    this.seqs = new Int32Array(slotCount).fill(-1);
    this.sentAt = new Float64Array(slotCount);
    this.lastRetransmitAt = new Float64Array(slotCount).fill(-Infinity);
    this.sizes = new Float64Array(slotCount);
    this.tokens = new Uint32Array(slotCount);
    this.fifoSlots = new Int32Array(slotCount * 2);
    this.fifoTokens = new Uint32Array(slotCount * 2);
  }

  /** Record a sent media packet. The history keeps `packet` as is: do not mutate it afterwards. */
  put(packet: RtpPacket, nowMs: number) {
    const seq = packet.header.sequenceNumber;
    const slot = seq & this.slotMask;
    if (this.packets[slot] !== undefined) {
      // 同じスロットの古い周回 (または同じ seq の再登録) を上書きする。
      this.release(slot);
      if (this.seqs[slot] !== seq) this.evictedByCount++;
    }
    const size = packet.header.serializeSize + packet.payload.length;
    this.packets[slot] = packet;
    this.seqs[slot] = seq;
    this.sentAt[slot] = nowMs;
    this.lastRetransmitAt[slot] = -Infinity;
    this.sizes[slot] = size;
    this.liveCount++;
    this.liveBytes += size;
    this.pushFifo(slot, this.tokens[slot]);
    this.evict(nowMs);
  }

  /**
   * The packet sent with `seq`, or undefined when it is not kept (or expired).
   * With `minRetransmitIntervalMs`, a hit marks the packet retransmitted at
   * `nowMs` and a repeated hit within the interval returns undefined.
   */
  getForRetransmission(seq: number, nowMs: number): RtpPacket | undefined {
    this.evict(nowMs);
    const slot = seq & this.slotMask;
    const packet = this.packets[slot];
    if (packet === undefined || this.seqs[slot] !== seq) {
      this.misses++;
      return undefined;
    }
    const interval = this.options.minRetransmitIntervalMs;
    if (interval > 0) {
      if (nowMs - this.lastRetransmitAt[slot] < interval) {
        this.suppressed++;
        return undefined;
      }
      this.lastRetransmitAt[slot] = nowMs;
    }
    this.hits++;
    return packet;
  }

  /** @internal The kept packet with `seq`, without eviction or counters (tests). */
  peek(seq: number): RtpPacket | undefined {
    const slot = seq & this.slotMask;
    return this.seqs[slot] === seq ? this.packets[slot] : undefined;
  }

  /** Drop every packet (source switch, stop). Counters are kept. */
  clear() {
    for (let slot = 0; slot <= this.slotMask; slot++) {
      if (this.packets[slot] !== undefined) this.release(slot);
    }
    this.fifoHead = 0;
    this.fifoLength = 0;
  }

  get size() {
    return this.liveCount;
  }

  get bytes() {
    return this.liveBytes;
  }

  getStats(): RetransmissionHistoryStats {
    return {
      packets: this.liveCount,
      bytes: this.liveBytes,
      hits: this.hits,
      misses: this.misses,
      suppressed: this.suppressed,
      evictedByAge: this.evictedByAge,
      evictedByCount: this.evictedByCount,
      evictedByBytes: this.evictedByBytes,
    };
  }

  private release(slot: number) {
    this.packets[slot] = undefined;
    this.seqs[slot] = -1;
    this.liveCount--;
    this.liveBytes -= this.sizes[slot];
    this.sizes[slot] = 0;
    this.tokens[slot] = (this.tokens[slot] + 1) >>> 0;
  }

  /** Evict from the oldest end while any bound is exceeded. */
  private evict(nowMs: number) {
    const { maxPackets, maxBytes, durationMs } = this.options;
    while (this.fifoLength > 0) {
      const index = this.fifoHead;
      const slot = this.fifoSlots[index];
      if (this.fifoTokens[index] !== this.tokens[slot]) {
        this.shiftFifo();
        continue;
      }
      if (this.liveCount > maxPackets) {
        this.evictedByCount++;
      } else if (this.liveBytes > maxBytes) {
        this.evictedByBytes++;
      } else if (nowMs - this.sentAt[slot] > durationMs) {
        this.evictedByAge++;
      } else {
        return;
      }
      this.release(slot);
      this.shiftFifo();
    }
  }

  private shiftFifo() {
    this.fifoHead = (this.fifoHead + 1) % this.fifoSlots.length;
    this.fifoLength--;
  }

  private pushFifo(slot: number, token: number) {
    if (this.fifoLength === this.fifoSlots.length) this.compactFifo();
    const index = (this.fifoHead + this.fifoLength) % this.fifoSlots.length;
    this.fifoSlots[index] = slot;
    this.fifoTokens[index] = token;
    this.fifoLength++;
  }

  /** Drop tombstones; live entries never exceed the slot count, so this frees room. */
  private compactFifo() {
    const capacity = this.fifoSlots.length;
    const slots = new Int32Array(capacity);
    const tokens = new Uint32Array(capacity);
    let length = 0;
    for (let i = 0; i < this.fifoLength; i++) {
      const index = (this.fifoHead + i) % capacity;
      const slot = this.fifoSlots[index];
      if (this.fifoTokens[index] !== this.tokens[slot]) continue;
      slots[length] = slot;
      tokens[length] = this.fifoTokens[index];
      length++;
    }
    this.fifoSlots = slots;
    this.fifoTokens = tokens;
    this.fifoHead = 0;
    this.fifoLength = length;
  }
}
