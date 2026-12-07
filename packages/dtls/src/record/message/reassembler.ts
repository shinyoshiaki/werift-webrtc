import { debug } from "../../imports/common";
import { FragmentedHandshake } from "./fragment";

const err = debug(
  "werift-dtls : packages/dtls/src/record/message/reassembler.ts : err",
);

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
  /**
   * Sources whose wire bytes {@link HandshakeReassembler.addFrom} records per
   * partial message; later sources are not recorded. Spec: "records at most
   * maxSourcesPerMessage sources per message"
   */
  maxSourcesPerMessage: number;
}

export interface HandshakeReassemblerOptions
  extends Partial<HandshakeReassemblerLimits> {
  /** Clock (ms) for `entryLifetimeMs`. */
  now?: () => number;
  /**
   * A new partial message when `maxEntries` / `maxBufferedBytes` is reached:
   * `"evict-oldest"` (default, DTLS 1.2) drops the least recently updated
   * partial message; `"refuse-new"` (DTLS 1.3) drops the new fragment, so an
   * unauthenticated source cannot push out a partial ClientHello of another
   * source. Spec: "evicts the least recently updated message first",
   * "refuse-new keeps the buffered messages and drops the new one"
   */
  onFull?: "evict-oldest" | "refuse-new";
  /**
   * Start of `entryLifetimeMs`: `"update"` (default, DTLS 1.2) counts from
   * the last fragment, `"create"` (DTLS 1.3) from the first, so a source that
   * trickles fragments cannot keep a partial message alive. Spec: "create
   * lifetime expires a partial message that keeps receiving fragments"
   */
  lifetimeFrom?: "update" | "create";
  /**
   * A fragment that contradicts received bytes or would split the message
   * into more than `maxRangesPerMessage` ranges: `"discard-message"`
   * (default, DTLS 1.2) drops the whole partial message; `"drop-fragment"`
   * (DTLS 1.3) drops only that fragment and keeps the received bytes, which
   * the peer may already consider delivered (ACKed) and will not resend.
   * Spec: "drop-fragment keeps the received bytes of a message when a fragment contradicts them or adds a range over the limit"
   */
  onInvalidFragment?: "discard-message" | "drop-fragment";
}

/** Sender of a fragment, for {@link HandshakeReassembler.addFrom}. */
export interface HandshakeFragmentSource {
  /** Source address key (e.g. `"host:port"`). */
  key: string;
  /** Wire bytes of the fragment (record + handshake headers + body). */
  wireBytes: number;
  /**
   * Reassembly partition. Fragments of different scopes never merge, and an
   * unfragmented message removes only the partial copy of its own scope. The
   * DTLS 1.3 engine sets it to the datagram source for epoch 0 on an
   * address-identified association (`"datagram-address"`), so concurrent
   * connection attempts to an unassociated server reassemble their
   * ClientHellos apart; the buffer limits stay shared. Spec: "keeps messages
   * of distinct scopes apart"
   */
  scope?: string;
  /**
   * `entryLifetimeMs` of a partial message this fragment creates (kept for
   * the message's life). The DTLS 1.3 engine gives the messages of an
   * authenticated epoch a longer lifetime than epoch 0, since their received
   * fragments were ACKed and will not be resent. Spec: "a per-message
   * lifetime keeps a partial message past entryLifetimeMs"
   */
  lifetimeMs?: number;
  /**
   * A fragment that contradicts the received bytes of its partial message
   * starts the message over from this fragment instead of applying
   * `onInvalidFragment`. The DTLS 1.3 engine sets it for epoch 0 within a
   * source scope: a contradicting fragment there is a new ClientHello of
   * that source (a new connection attempt), and epoch-0 fragments are never
   * ACKed, so the old attempt's sender resends all of them anyway. Spec:
   * "restartOnConflict starts a partial message over from a contradicting fragment"
   */
  restartOnConflict?: boolean;
}

/** Result of {@link HandshakeReassembler.addFrom}. */
export interface HandshakeReassemblyResult {
  /** The message the fragment completed, if any (one fragment at offset 0). */
  message?: FragmentedHandshake;
  /**
   * The fragment was stored in (or completed) a partial message. False for
   * an unfragmented message and for a dropped fragment.
   */
  buffered: boolean;
  /**
   * Wire bytes the source sent for the completed partial message, this
   * fragment and repeated fragments included; 0 when `message` is undefined,
   * unfragmented, or the source was not recorded. Spec: "sums the wire bytes
   * of each source, duplicates included"
   */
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
  /** Lifetime override ({@link HandshakeFragmentSource.lifetimeMs}). */
  lifetimeMs?: number;
  /** Wire bytes per source (only with {@link HandshakeReassembler.addFrom}). */
  sourceWireBytes?: Map<string, number>;
}

const notBuffered: HandshakeReassemblyResult = {
  buffered: false,
  sourceWireBytes: 0,
};

/**
 * Reassembles fragmented DTLS handshake messages (RFC 6347 §4.2.3, RFC 9147
 * §5.5) for DTLS 1.2 (`socket.ts`) and the DTLS 1.3 engine
 * (`engine/v1_3/connection-base.ts`, with its own limits, `onFull:
 * "refuse-new"` and `lifetimeFrom: "create"`). Received byte ranges are
 * merged, so a repeated fragment does not count toward a limit. Invalid
 * fragments, inconsistent overlaps and messages over a limit are dropped
 * without an alert (RFC 6347 §4.1.2.1, RFC 9147 §4.5.2).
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
  private readonly now: () => number;
  private readonly onFull: "evict-oldest" | "refuse-new";
  private readonly lifetimeFrom: "update" | "create";
  private readonly onInvalidFragment: "discard-message" | "drop-fragment";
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
    this.now = options.now ?? (() => Date.now());
    this.onFull = options.onFull ?? "evict-oldest";
    this.lifetimeFrom = options.lifetimeFrom ?? "update";
    this.onInvalidFragment = options.onInvalidFragment ?? "discard-message";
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

  /**
   * Discard the partial messages past `entryLifetimeMs` now (also done on
   * every add). Spec: "evictExpired() discards expired partial messages"
   */
  evictExpired() {
    this.expire(this.now());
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
   * {@link add} that also records the wire bytes `source` sent for the
   * message (the DTLS 1.3 anti-amplification budget of the reply to a
   * fragmented ClientHello, RFC 9147 §5.2). Spec: "sums the wire bytes of
   * each source, duplicates included"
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
    const now = this.now();
    this.expire(now);

    const { msg_type, length, message_seq, fragment_offset, fragment_length } =
      fragment;
    const scope = source?.scope;
    const key =
      scope === undefined
        ? `${epoch}:${msg_type}:${message_seq}:${length}`
        : `${scope}|${epoch}:${msg_type}:${message_seq}:${length}`;

    if (fragment.fragment.length !== fragment_length) {
      err("drop a truncated handshake fragment", {
        key,
        fragment_length,
        actual: fragment.fragment.length,
      });
      return notBuffered;
    }
    if (fragment_offset + fragment_length > length) {
      err("drop a handshake fragment beyond its message length", {
        key,
        fragment_offset,
        fragment_length,
      });
      return notBuffered;
    }

    // Spec: "delivers an unfragmented message, and each retransmission of it, as is",
    // "an unfragmented message removes its partial copy"
    if (fragment_offset === 0 && fragment_length === length) {
      this.delete(key);
      return { message: fragment, buffered: false, sourceWireBytes: 0 };
    }

    if (length > this.limits.maxMessageLength) {
      err("drop a handshake fragment over the message length limit", {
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
        err("drop a handshake fragment over the buffer limit", { key });
        return notBuffered;
      }
      const full = () =>
        this.entries.size > 0 &&
        (this.entries.size >= this.limits.maxEntries ||
          this.buffered + length > this.limits.maxBufferedBytes);
      if (this.onFull === "refuse-new" && full()) {
        err("drop a new partial handshake message: the buffer is full", {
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
          // Spec: "restartOnConflict starts a partial message over from a contradicting fragment"
          err(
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
        err("drop a handshake fragment inconsistent with received bytes", {
          key,
          overlapStart,
          overlapEnd,
          policy: this.onInvalidFragment,
        });
        this.dropInvalid(key, entry);
        return notBuffered;
      }
    }

    const ranges = mergeRange(entry.ranges, start, end);
    if (ranges.length > this.limits.maxRangesPerMessage) {
      err(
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

  /** Apply `onInvalidFragment`; a just-created empty entry is always removed. */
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
        err("discard an expired partial handshake message", { key });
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
      err("evict a partial handshake message", { key: oldestKey });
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
