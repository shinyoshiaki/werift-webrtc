// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { RtpPacket } from "../../imports/rtpSansIo";
import "../../../../rtp/src/rtp/rtp";

/**
 * Bounds of the sender's NACK retransmission history (werift extension).
 * Every bound is always enforced; omitted values take the defaults below.
 * @see tests/pbt/retransmissionHistory/retransmissionHistoryProperty.test.ts
 */
export type RetransmissionHistoryOptions = {
  /**
   * A packet sent longer ago than this (ms) is not retransmitted.
   * Default: no age limit (only the packet / byte caps apply).
   */
  durationMs?: number;
  /**
   * Max packets kept. Default 128, or 4096 when `durationMs` is set.
   * Clamped to 1..32768 (half the 16-bit sequence space).
   */
  maxPackets?: number;
  /**
   * Max logical bytes kept: RTP header + every payload buffer an entry
   * holds (with RED, the RED payload and the payload before RED encoding).
   * A payload shared with other senders is counted by every sender. Default
   * unlimited, or 8 MiB when `durationMs` is set.
   */
  maxBytes?: number;
  /**
   * A packet whose last retransmission was written less than this many ms
   * ago, or whose retransmission is still waiting to be written, is not
   * retransmitted again for a repeated NACK. Default 0 (always retransmit,
   * except while one waits in the paced send queue of GCC).
   */
  minRetransmitIntervalMs?: number;
  /**
   * The same interval as a multiple of the round-trip time, e.g. 1. With a
   * measured RTT the longer of the two intervals applies; until the RTT is
   * measured (and after a transport change, until it is measured again) only
   * `minRetransmitIntervalMs` does. Default 0 (off).
   */
  minRetransmitIntervalRtt?: number;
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
  /** NACKed sequence numbers found but skipped by `minRetransmitIntervalMs` / `minRetransmitIntervalRtt`, or because a retransmission still waited in the paced (GCC) send queue. */
  suppressed: number;
  evictedByAge: number;
  evictedByCount: number;
  evictedByBytes: number;
};

/**
 * Hard cap of `maxPackets`: half the 16-bit sequence space, so a kept entry
 * is far from the sequence number coming round again.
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
  minRetransmitIntervalRtt: number;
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
    minRetransmitIntervalRtt: positive(options?.minRetransmitIntervalRtt)
      ? options.minRetransmitIntervalRtt
      : 0,
  };
}

interface RtpPacketRef {
  readonly header: {
    readonly sequenceNumber: number;
    readonly serializeSize: number;
  };
  readonly payload: Buffer;
}

type HistoryEntry = {
  seq: number;
  packet: RtpPacketRef;
  /** The packet before RED encoding, for an RTX retransmission (RED only). */
  primary: RtpPacketRef | undefined;
  sentAt: number;
  size: number;
  /** When the latest retransmission was actually written. */
  lastRetransmitAt: number;
  /** A retransmission handed out and not yet written / cancelled. */
  retransmitPending: boolean;
  prev: HistoryEntry | undefined;
  next: HistoryEntry | undefined;
};

/**
 * Media packets as sent on the wire (after SSRC / PT / continuity rewrite and
 * RED encoding), looked up by sequence number for NACK.
 *
 * A `Map` keyed by the full sequence number finds an entry (never one of
 * another sequence number), and a send-order doubly linked list drives the
 * count / age / byte eviction. The number of kept packets is the number of
 * entries, so gaps in the sequence numbers (a relay that lost packets
 * upstream) do not cost history. Registering a sequence number that is kept
 * replaces the old entry (not an eviction). `put` is O(1).
 */
export class RetransmissionHistory {
  readonly options: ResolvedRetransmissionHistoryOptions;
  private readonly entries = new Map<number, HistoryEntry>();
  private oldest: HistoryEntry | undefined;
  private newest: HistoryEntry | undefined;
  private liveBytes = 0;
  private hits = 0;
  private misses = 0;
  private suppressed = 0;
  private evictedByAge = 0;
  private evictedByCount = 0;
  private evictedByBytes = 0;

  constructor(options?: RetransmissionHistoryOptions) {
    this.options = resolveRetransmissionHistoryOptions(options);
  }

  /** Record a sent media packet. The history keeps `packet` as is: do not mutate it afterwards. */
  put(packet: RtpPacket, nowMs: number, primary?: RtpPacket) {
    const seq = packet.header.sequenceNumber;
    const previous = this.entries.get(seq);
    if (previous) this.remove(previous);
    const entry: HistoryEntry = {
      seq,
      packet,
      primary,
      sentAt: nowMs,
      // RED keeps two payloads (the RED-encoded copy and the primary).
      size:
        packet.header.serializeSize +
        packet.payload.length +
        (primary && primary.payload !== packet.payload
          ? primary.payload.length
          : 0),
      lastRetransmitAt: -Infinity,
      retransmitPending: false,
      prev: this.newest,
      next: undefined,
    };
    if (this.newest) this.newest.next = entry;
    else this.oldest = entry;
    this.newest = entry;
    this.entries.set(seq, entry);
    this.liveBytes += entry.size;
    this.evict(nowMs);
  }

  /**
   * The packet sent with `seq`, or undefined when it is not kept (or expired).
   * With `minRetransmitIntervalMs` or `minRetransmitIntervalRtt`, a hit marks
   * the packet's retransmission as pending; a repeated hit while it is
   * pending, or within the interval after it was written, returns undefined.
   * @param rttMs Round-trip time (ms), undefined while it is not measured.
   * @param waitsInQueue The retransmission may wait in a send queue: a pending
   *   one is not repeated even without an interval, or every NACK for a waiting
   *   packet would add another copy.
   */
  getForRetransmission(
    seq: number,
    nowMs: number,
    rttMs?: number,
    waitsInQueue = false,
  ): RtpPacket | undefined {
    this.evict(nowMs);
    const entry = this.entries.get(seq);
    if (entry === undefined) {
      this.misses++;
      return undefined;
    }
    const { minRetransmitIntervalMs, minRetransmitIntervalRtt } = this.options;
    const hasInterval =
      minRetransmitIntervalMs > 0 || minRetransmitIntervalRtt > 0;
    if (hasInterval || waitsInQueue) {
      const interval = Math.max(
        minRetransmitIntervalMs,
        minRetransmitIntervalRtt * (rttMs ?? 0),
      );
      // 保留中の再送、または最後に実際に書き込んだ再送から間隔内なら送らない。
      if (
        entry.retransmitPending ||
        (hasInterval && nowMs - entry.lastRetransmitAt < interval)
      ) {
        this.suppressed++;
        return undefined;
      }
      entry.retransmitPending = true;
    }
    this.hits++;
    return entry.packet as RtpPacket;
  }

  /**
   * The retransmission of `packet` (as returned by
   * {@link getForRetransmission}) was written at `nowMs`: the retransmit
   * interval counts from here.
   */
  retransmissionWritten(packet: RtpPacket, nowMs: number) {
    const entry = this.entries.get(packet.header.sequenceNumber);
    if (entry?.packet !== packet) return;
    entry.lastRetransmitAt = nowMs;
    entry.retransmitPending = false;
  }

  /**
   * The retransmission of `packet` was not written (send failed, dropped or
   * cancelled): the next NACK may retransmit again. A written retransmission
   * keeps its time.
   */
  cancelRetransmission(packet: RtpPacket) {
    const entry = this.entries.get(packet.header.sequenceNumber);
    if (entry?.packet !== packet) return;
    entry.retransmitPending = false;
  }

  /**
   * What an RTX retransmission of `packet` (from {@link getForRetransmission})
   * carries: RTX is bound to the primary codec (apt), so a RED packet goes as
   * its payload before RED encoding.
   */
  rtxSourceOf(packet: RtpPacket): RtpPacket {
    const entry = this.entries.get(packet.header.sequenceNumber);
    return entry?.packet === packet && entry.primary
      ? (entry.primary as RtpPacket)
      : packet;
  }

  /** When `packet` (from {@link getForRetransmission}) was first sent. */
  sentAtOf(packet: RtpPacket): number | undefined {
    const entry = this.entries.get(packet.header.sequenceNumber);
    return entry?.packet === packet ? entry.sentAt : undefined;
  }

  /** @internal The kept packet with `seq`, without eviction or counters (tests). */
  peek(seq: number): RtpPacket | undefined {
    return this.entries.get(seq)?.packet as RtpPacket | undefined;
  }

  /** Drop every packet (source switch, stop). Counters are kept. */
  clear() {
    this.entries.clear();
    this.oldest = undefined;
    this.newest = undefined;
    this.liveBytes = 0;
  }

  get size() {
    return this.entries.size;
  }

  get bytes() {
    return this.liveBytes;
  }

  getStats(): RetransmissionHistoryStats {
    return {
      packets: this.entries.size,
      bytes: this.liveBytes,
      hits: this.hits,
      misses: this.misses,
      suppressed: this.suppressed,
      evictedByAge: this.evictedByAge,
      evictedByCount: this.evictedByCount,
      evictedByBytes: this.evictedByBytes,
    };
  }

  private remove(entry: HistoryEntry) {
    this.entries.delete(entry.seq);
    if (entry.prev) entry.prev.next = entry.next;
    else this.oldest = entry.next;
    if (entry.next) entry.next.prev = entry.prev;
    else this.newest = entry.prev;
    entry.prev = undefined;
    entry.next = undefined;
    this.liveBytes -= entry.size;
  }

  /** Evict from the oldest end while any bound is exceeded. */
  private evict(nowMs: number) {
    const { maxPackets, maxBytes, durationMs } = this.options;
    while (this.oldest) {
      const entry = this.oldest;
      if (this.entries.size > maxPackets) {
        this.evictedByCount++;
      } else if (this.liveBytes > maxBytes) {
        this.evictedByBytes++;
      } else if (nowMs - entry.sentAt > durationMs) {
        this.evictedByAge++;
      } else {
        return;
      }
      this.remove(entry);
    }
  }
}
