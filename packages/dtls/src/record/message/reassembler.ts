// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { FragmentedHandshake } from "./fragment";

type Log = (message: string, detail?: unknown) => void;

/**
 * Limits on the bytes buffered from untrusted handshake fragments.
 * Spec: `tests/record/message/reassembler.test.ts` › "limits".
 */
export interface HandshakeReassemblerLimits {
  /** Spec: "drops a fragment of a message longer than maxMessageLength" */
  maxMessageLength: number;
  /** Spec: "keeps at most maxEntries partial messages" */
  maxEntries: number;
  /**
   * Spec: "keeps at most maxBufferedBytes of partial messages",
   * "drops a message longer than maxBufferedBytes on its own"
   */
  maxBufferedBytes: number;
  /** Spec: "discards a message split into more than maxRangesPerMessage ranges" */
  maxRangesPerMessage: number;
  /**
   * Spec: "discards a partial message not updated for entryLifetimeMs",
   * "evaluates entryLifetimeMs only when the next fragment is added, not on a timer"
   */
  entryLifetimeMs: number;
  /** Spec: "records at most maxSourcesPerMessage sources per message" */
  maxSourcesPerMessage: number;
}

export interface HandshakeReassemblerOptions
  extends Partial<HandshakeReassemblerLimits> {
  /** Clock (ms) for `entryLifetimeMs`. */
  now?: () => number;
  /**
   * Spec: "evicts the least recently updated message first" (default),
   * "refuse-new keeps the buffered messages and drops the new one"
   */
  onFull?: "evict-oldest" | "refuse-new";
  /**
   * Spec: "discards a partial message not updated for entryLifetimeMs" (default),
   * `tests/pbt/reassembler/reassemblerProperty.test.ts` ("create")
   */
  lifetimeFrom?: "update" | "create";
  /**
   * Spec: "discards a partial message whose already received bytes would change" (default),
   * "drop-fragment keeps the received bytes of a message when a fragment contradicts them or adds a range over the limit"
   */
  onInvalidFragment?: "discard-message" | "drop-fragment";
  /** Receives diagnostic messages instead of logging directly (Sans-I/O). */
  log?: Log;
}

export interface HandshakeFragmentSource {
  key: string;
  wireBytes: number;
  /** Spec: `tests/pbt/reassembler/reassemblerProperty.test.ts` */
  scope?: string;
  /** Spec: `tests/pbt/reassembler/reassemblerProperty.test.ts` */
  lifetimeMs?: number;
  /** Spec: `tests/pbt/reassembler/reassemblerProperty.test.ts` */
  restartOnConflict?: boolean;
}

export interface HandshakeReassemblyResult {
  message?: FragmentedHandshake;
  buffered: boolean;
  /** Spec: "sums the wire bytes of each source, duplicates included" */
  sourceWireBytes: number;
}

interface Entry {
  msg_type: number;
  message_seq: number;
  buffer: Buffer;
  /**
   * Received byte ranges `[start, end)`. Spec: "merges adjacent and
   * overlapping ranges, so contiguous fragments count as one range"
   */
  ranges: [number, number][];
  createdAt: number;
  updatedAt: number;
  lifetimeMs?: number;
  sourceWireBytes?: Map<string, number>;
}

const notBuffered: HandshakeReassemblyResult = {
  buffered: false,
  sourceWireBytes: 0,
};

/**
 * Reassembles fragmented DTLS 1.2 / 1.3 handshake messages (RFC 6347 §4.2.3,
 * RFC 9147 §5.5).
 * Spec: `tests/record/message/reassembler.test.ts`, `tests/server.test.ts`
 * › "drops invalid and inconsistent handshake fragments without an alert",
 * `tests/handshake/tls13/fragment_reassembly.test.ts`.
 */
export class HandshakeReassembler {
  static MaxMessageLength = 0x10000;
  static MaxEntries = 16;
  static MaxBufferedBytes = 0x40000;
  static MaxRangesPerMessage = 256;
  static EntryLifetimeMs = 60_000;
  static MaxSourcesPerMessage = 64;

  private readonly limits: HandshakeReassemblerLimits;
  private readonly clock?: () => number;
  private readonly onFull: "evict-oldest" | "refuse-new";
  private readonly lifetimeFrom: "update" | "create";
  private readonly onInvalidFragment: "discard-message" | "drop-fragment";
  private readonly log?: Log;
  private readonly entries = new Map<string, Entry>();
  private buffered = 0;

  constructor(options: HandshakeReassemblerOptions = {}) {
    this.limits = {
      maxMessageLength:
        options.maxMessageLength ?? HandshakeReassembler.MaxMessageLength,
      maxEntries: options.maxEntries ?? HandshakeReassembler.MaxEntries,
      maxBufferedBytes:
        options.maxBufferedBytes ?? HandshakeReassembler.MaxBufferedBytes,
      maxRangesPerMessage:
        options.maxRangesPerMessage ?? HandshakeReassembler.MaxRangesPerMessage,
      entryLifetimeMs:
        options.entryLifetimeMs ?? HandshakeReassembler.EntryLifetimeMs,
      maxSourcesPerMessage:
        options.maxSourcesPerMessage ??
        HandshakeReassembler.MaxSourcesPerMessage,
    };
    this.clock = options.now;
    this.onFull = options.onFull ?? "evict-oldest";
    this.lifetimeFrom = options.lifetimeFrom ?? "update";
    this.onInvalidFragment = options.onInvalidFragment ?? "discard-message";
    this.log = options.log;
  }

  /** Partially received messages currently buffered. */
  get size() {
    return this.entries.size;
  }

  /** Bytes currently allocated for partially received messages. */
  get bufferedBytes() {
    return this.buffered;
  }

  /** Spec: "clear() discards every partial message" */
  clear() {
    this.entries.clear();
    this.buffered = 0;
  }

  /** Spec: "evictExpired() discards expired partial messages" */
  evictExpired() {
    this.expire(this.clock?.() ?? Date.now());
  }

  /**
   * Add one handshake fragment received in a record of `epoch`; returns the
   * message it completes, if any. Spec: "delivers a message only once every
   * byte was received, as one fragment at offset 0", "keeps messages of
   * distinct sequence, type and length apart", "keeps fragments of distinct
   * epochs apart"
   */
  add(
    fragment: FragmentedHandshake,
    epoch = 0,
  ): FragmentedHandshake | undefined {
    return this.addInternal(fragment, epoch).message;
  }

  /**
   * {@link add} that also records the wire bytes `source` sent for the message.
   * Spec: "sums the wire bytes of each source, duplicates included"
   */
  addFrom(
    fragment: FragmentedHandshake,
    epoch: number,
    source: HandshakeFragmentSource,
  ): HandshakeReassemblyResult {
    return this.addInternal(fragment, epoch, source);
  }

  private addInternal(
    fragment: FragmentedHandshake,
    epoch: number,
    source?: HandshakeFragmentSource,
  ): HandshakeReassemblyResult {
    const now = this.clock?.() ?? Date.now();
    this.expire(now);

    const { msg_type, length, message_seq, fragment_offset, fragment_length } =
      fragment;
    const scope = source?.scope;
    const key =
      scope === undefined
        ? `${epoch}:${msg_type}:${message_seq}:${length}`
        : `${scope}|${epoch}:${msg_type}:${message_seq}:${length}`;

    if (fragment.fragment.length !== fragment_length) {
      this.log?.("drop a truncated handshake fragment", {
        key,
        fragment_length,
        actual: fragment.fragment.length,
      });
      return notBuffered;
    }
    if (fragment_offset + fragment_length > length) {
      this.log?.("drop a handshake fragment beyond its message length", {
        key,
        fragment_offset,
        fragment_length,
      });
      return notBuffered;
    }

    // Spec: "delivers an unfragmented message, and each retransmission of it, as is",
    // `tests/pbt/reassembler/reassemblerProperty.test.ts`
    if (fragment_offset === 0 && fragment_length === length) {
      this.delete(key);
      return { message: fragment, buffered: false, sourceWireBytes: 0 };
    }

    if (length > this.limits.maxMessageLength) {
      this.log?.("drop a handshake fragment over the message length limit", {
        key,
        limit: this.limits.maxMessageLength,
      });
      return notBuffered;
    }
    // Spec: "ignores an empty fragment"
    if (fragment_length === 0) return notBuffered;

    let entry = this.entries.get(key);
    if (!entry) {
      if (length > this.limits.maxBufferedBytes) {
        this.log?.("drop a handshake fragment over the buffer limit", { key });
        return notBuffered;
      }
      const full = () =>
        this.entries.size > 0 &&
        (this.entries.size >= this.limits.maxEntries ||
          this.buffered + length > this.limits.maxBufferedBytes);
      if (this.onFull === "refuse-new" && full()) {
        this.log?.("drop a new partial handshake message: the buffer is full", {
          key,
          entries: this.entries.size,
          bufferedBytes: this.buffered,
        });
        return notBuffered;
      }
      while (full()) {
        this.evictOldest();
      }
      entry = {
        msg_type,
        message_seq,
        buffer: Buffer.alloc(length),
        ranges: [],
        createdAt: now,
        updatedAt: now,
        lifetimeMs: source?.lifetimeMs,
      };
      this.entries.set(key, entry);
      this.buffered += length;
    }

    const start = fragment_offset;
    const end = fragment_offset + fragment_length;

    // Spec: "discards a partial message whose already received bytes would change"
    for (const [rangeStart, rangeEnd] of entry.ranges) {
      if (rangeEnd <= start) continue;
      if (rangeStart >= end) break;
      const overlapStart = Math.max(start, rangeStart);
      const overlapEnd = Math.min(end, rangeEnd);
      const received = entry.buffer.subarray(overlapStart, overlapEnd);
      const incoming = fragment.fragment.subarray(
        overlapStart - start,
        overlapEnd - start,
      );
      if (!received.equals(incoming)) {
        if (source?.restartOnConflict) {
          this.log?.(
            "restart a partial handshake message from a contradicting fragment",
            {
              key,
              overlapStart,
              overlapEnd,
            },
          );
          entry.buffer.fill(0);
          entry.ranges = [];
          entry.createdAt = now;
          entry.sourceWireBytes = undefined;
          break;
        }
        this.log?.(
          "drop a handshake fragment inconsistent with received bytes",
          {
            key,
            overlapStart,
            overlapEnd,
            policy: this.onInvalidFragment,
          },
        );
        this.dropInvalid(key, entry);
        return notBuffered;
      }
    }

    const ranges = mergeRange(entry.ranges, start, end);
    if (ranges.length > this.limits.maxRangesPerMessage) {
      this.log?.(
        "drop a handshake fragment that splits its message into too many ranges",
        {
          key,
          policy: this.onInvalidFragment,
        },
      );
      this.dropInvalid(key, entry);
      return notBuffered;
    }
    fragment.fragment.copy(entry.buffer, start);
    entry.ranges = ranges;
    entry.updatedAt = now;

    let sourceWireBytes = 0;
    if (source) {
      entry.sourceWireBytes ??= new Map();
      const prior = entry.sourceWireBytes.get(source.key);
      // Spec: "records at most maxSourcesPerMessage sources per message"
      if (
        prior !== undefined ||
        entry.sourceWireBytes.size < this.limits.maxSourcesPerMessage
      ) {
        sourceWireBytes = (prior ?? 0) + source.wireBytes;
        entry.sourceWireBytes.set(source.key, sourceWireBytes);
      }
    }

    const [first] = entry.ranges;
    if (entry.ranges.length === 1 && first[0] === 0 && first[1] === length) {
      this.delete(key);
      return {
        message: new FragmentedHandshake(
          entry.msg_type,
          length,
          entry.message_seq,
          0,
          length,
          entry.buffer,
        ),
        buffered: true,
        sourceWireBytes,
      };
    }
    return { buffered: true, sourceWireBytes: 0 };
  }

  private dropInvalid(key: string, entry: Entry) {
    if (
      this.onInvalidFragment === "discard-message" ||
      entry.ranges.length === 0
    ) {
      this.delete(key);
    }
  }

  private delete(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.buffered -= entry.buffer.length;
  }

  private expire(now: number) {
    for (const [key, entry] of this.entries) {
      const since =
        this.lifetimeFrom === "create" ? entry.createdAt : entry.updatedAt;
      if (now - since > (entry.lifetimeMs ?? this.limits.entryLifetimeMs)) {
        this.log?.("discard an expired partial handshake message", { key });
        this.delete(key);
      }
    }
  }

  private evictOldest() {
    let oldestKey: string | undefined;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.entries) {
      if (entry.updatedAt < oldest) {
        oldest = entry.updatedAt;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) {
      this.log?.("evict a partial handshake message", { key: oldestKey });
      this.delete(oldestKey);
    }
  }
}

/**
 * Insert `[start, end)` into the received ranges. Spec: "merges adjacent and
 * overlapping ranges, so contiguous fragments count as one range"
 */
const mergeRange = (
  ranges: [number, number][],
  start: number,
  end: number,
): [number, number][] => {
  const merged: [number, number][] = [];
  let inserted = false;
  for (const [rangeStart, rangeEnd] of ranges) {
    if (rangeEnd < start) {
      merged.push([rangeStart, rangeEnd]);
    } else if (rangeStart > end) {
      if (!inserted) {
        merged.push([start, end]);
        inserted = true;
      }
      merged.push([rangeStart, rangeEnd]);
    } else {
      start = Math.min(start, rangeStart);
      end = Math.max(end, rangeEnd);
    }
  }
  if (!inserted) merged.push([start, end]);
  return merged;
};
