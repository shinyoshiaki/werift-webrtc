import type { Kind } from "../../types/domain";
import { milliTime } from "../../utils";

/** Average wait the drain rate keeps the queue under (libwebrtc `kMaxExpectedQueueLength` for video). */
const kMaxQueueTimeMsVideo = 2000;
const kMaxQueueTimeMsAudio = 200;
/** Memory guard only: the drain rate empties the queue long before, unless writing stalls. */
const kMaxQueueBytesVideo = 16 * 1024 * 1024;
const kMaxQueueBytesAudio = 1024 * 1024;

export type OutgoingKind = "media" | "rtx" | "padding";

/** Limits of the paced (GCC) send queue of each sender (werift extension). */
export type SendQueueOptions = {
  /**
   * Average time (ms) packets may wait. Nothing is dropped for its age: when
   * the pacing rate is too low to keep this, the queue is sent faster, above
   * the bandwidth estimate. Shorter means less delay and more bursts. Default
   * 2000 for video; audio uses the smaller of this and 200. An invalid value
   * (NaN, ±Infinity, 0, negative, not a number) counts as omitted.
   */
  maxQueueTimeMs?: number;
};

/** Werift extension: state and counters of the paced (GCC) send queue. */
export type SendQueueStats = {
  /** Media packets and retransmissions waiting now. */
  packets: number;
  bytes: number;
  /** How long the oldest of them has waited (ms). */
  oldestWaitMs: number;
  /** Time (ms) to send them at the pacing rate; 0 when nothing is paced. */
  drainMs: number;
  /** Media and retransmissions dropped because the queue hit its memory guard. */
  overflowPackets: number;
  overflowBytes: number;
};

/** What one overflow of the send queue dropped. */
export type SendQueueOverflow = { packets: number; bytes: number };

export type OutgoingMeta = {
  kind: OutgoingKind;
  bytes: number;
  /** Source epoch of a queued media packet; undefined for padding / RTX. */
  sourceEpoch?: number;
  /**
   * True once the task would do nothing (an expired or revoked
   * retransmission): it leaves the queue without running.
   */
  isCancelled?: () => boolean;
  /**
   * What a padding task is for. A new one replaces a waiting one for the same
   * purpose: only the one behind all media can send.
   */
  paddingFor?: "probe" | "loss";
};

type OutgoingQueued = OutgoingMeta & {
  enqueuedAtMs: number;
  start: () => void;
  drop: () => void;
};

export type OutgoingQueueOptions = SendQueueOptions & {
  /**
   * Which of new media and waiting RTX leaves the queue first now (a sender
   * with a retransmission bitrate limit). Media and RTX each keep their own
   * order. Undefined: plain FIFO.
   */
  first?: () => "media" | "rtx" | undefined;
  /** Media or RTX was added, taken or dropped. Not called for the first packet, which does not wait. */
  onChange?: () => void;
  /** The memory guard dropped everything that waited. */
  onOverflow?: (dropped: SendQueueOverflow) => void;
};

/**
 * GCC send FIFO of one {@link RTCRtpSender}: reservation → pacing wait →
 * seq / TSN assignment → DTLS write run one task at a time.
 *
 * Idle calls start the task in the same turn so `Event.execute()` observers
 * see the DTLS write. Concurrent callers wait in order. A dropped task settles
 * with `undefined` instead of running.
 *
 * Packets are not dropped for their number or age, which would break a large
 * key frame: {@link drainRateBps} rises instead, as in libwebrtc. Only the
 * memory guard drops, and then everything at once, since the rest of a frame
 * is of no use.
 */
export class OutgoingQueue {
  private readonly options: OutgoingQueueOptions;
  private readonly maxQueueTimeMs: number;
  private readonly maxBytes: number;
  private _running = false;
  private queue: OutgoingQueued[] = [];
  /** Totals of the waiting media and RTX. */
  private packets = 0;
  private bytes = 0;
  private enqueuedAtSumMs = 0;
  private rtxPackets = 0;
  private overflowPackets = 0;
  private overflowBytes = 0;

  /** @param kind Media kind of the sender (selects the limits). */
  constructor(kind: Kind, options: OutgoingQueueOptions = {}) {
    this.options = options;
    const given = options.maxQueueTimeMs;
    const isValid =
      typeof given === "number" && Number.isFinite(given) && given > 0;
    this.maxQueueTimeMs =
      kind === "audio"
        ? Math.min(isValid ? given : Infinity, kMaxQueueTimeMsAudio)
        : isValid
          ? given
          : kMaxQueueTimeMsVideo;
    this.maxBytes =
      kind === "audio" ? kMaxQueueBytesAudio : kMaxQueueBytesVideo;
  }

  /** True while a task runs (queued tasks keep it true until drained). */
  get running() {
    return this._running;
  }

  /** Bytes of the waiting media and RTX. */
  get queuedBytes() {
    return this.bytes;
  }

  enqueue<T>(
    task: () => Promise<T>,
    meta: OutgoingMeta,
  ): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve, reject) => {
      let settled = false;
      const settleOk = (value: T | undefined) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const settleErr = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const start = () => {
        const done = Promise.resolve(task());
        done.then(settleOk, settleErr).finally(() => {
          const next = this.takeNext();
          if (next) {
            next.start();
            return;
          }
          this._running = false;
        });
      };
      const item: OutgoingQueued = {
        kind: meta.kind,
        bytes: meta.bytes,
        enqueuedAtMs: milliTime(),
        start,
        drop: () => settleOk(undefined),
        sourceEpoch: meta.sourceEpoch,
        isCancelled: meta.isCancelled,
        paddingFor: meta.paddingFor,
      };
      if (this._running) {
        if (item.kind === "padding") {
          this.dropWhere(
            (queued) =>
              queued.kind === "padding" &&
              queued.paddingFor === item.paddingFor,
          );
        }
        this.queue.push(item);
        this.count(item, 1);
        this.dropCancelled();
        if (this.bytes > this.maxBytes) this.overflow();
        else if (item.kind !== "padding") this.options.onChange?.();
        return;
      }
      this._running = true;
      start();
    });
  }

  /**
   * Rate (bps) that keeps the average wait of the queue under its limit
   * (libwebrtc `MaybeUpdateMediaRateDueToLongQueue`). Sending slower than this
   * would let the queue grow old; 0 when nothing waits.
   */
  drainRateBps(nowMs = milliTime()): number {
    if (this.packets === 0) return 0;
    const averageWaitMs = nowMs - this.enqueuedAtSumMs / this.packets;
    const leftMs = Math.max(1, this.maxQueueTimeMs - averageWaitMs);
    return (this.bytes * 8000) / leftMs;
  }

  /** @param pacingBps Rate the queue normally drains at, 0 = not paced. */
  getStats(pacingBps: number): SendQueueStats {
    const oldest = this.queue.find(({ kind }) => kind !== "padding");
    return {
      packets: this.packets,
      bytes: this.bytes,
      oldestWaitMs: oldest ? milliTime() - oldest.enqueuedAtMs : 0,
      drainMs: pacingBps > 0 ? (this.bytes * 8000) / pacingBps : 0,
      overflowPackets: this.overflowPackets,
      overflowBytes: this.overflowBytes,
    };
  }

  /** Drop queued media accepted under a source epoch other than `sourceEpoch`. */
  dropStaleSource(sourceEpoch: number) {
    this.dropWhere(
      (queued) =>
        queued.sourceEpoch !== undefined && queued.sourceEpoch !== sourceEpoch,
    );
  }

  /** Drop the queued tasks whose {@link OutgoingMeta.isCancelled} is true. */
  dropCancelled() {
    if (this.rtxPackets === 0) return;
    this.dropWhere((queued) => queued.isCancelled?.() === true);
  }

  private dropWhere(unwanted: (queued: OutgoingQueued) => boolean) {
    const kept: OutgoingQueued[] = [];
    const dropped: OutgoingQueued[] = [];
    for (const queued of this.queue) {
      (unwanted(queued) ? dropped : kept).push(queued);
    }
    if (dropped.length === 0) return;
    this.queue = kept;
    let changed = false;
    for (const queued of dropped) {
      this.count(queued, -1);
      if (queued.kind !== "padding") changed = true;
      queued.drop();
    }
    if (changed) this.options.onChange?.();
  }

  /** Media or RTX is waiting (padding yields to it). */
  hasQueuedRealtimeMedia(): boolean {
    return this.packets > 0;
  }

  private takeNext(): OutgoingQueued | undefined {
    // 配列は到着順のまま保つ (getStats() の「最初 = 最古」)
    const first = this.options.first?.();
    const waits =
      first === "rtx"
        ? this.rtxPackets > 0
        : first === "media" && this.packets > this.rtxPackets;
    const index = waits
      ? this.queue.findIndex((queued) => queued.kind === first)
      : 0;
    const next =
      index > 0 ? this.queue.splice(index, 1)[0] : this.queue.shift();
    if (next) {
      this.count(next, -1);
      if (next.kind !== "padding") this.options.onChange?.();
    }
    return next;
  }

  private count({ kind, bytes, enqueuedAtMs }: OutgoingQueued, sign: 1 | -1) {
    if (kind === "padding") return;
    this.packets += sign;
    this.bytes += sign * bytes;
    this.enqueuedAtSumMs += sign * enqueuedAtMs;
    if (kind === "rtx") this.rtxPackets += sign;
    // 小数の時刻を足し引きした誤差を持ち越さない
    if (this.packets === 0) this.enqueuedAtSumMs = 0;
  }

  /** Drop everything that waits; what is left of its frames is of no use. */
  private overflow() {
    const dropped = { packets: this.packets, bytes: this.bytes };
    this.overflowPackets += dropped.packets;
    this.overflowBytes += dropped.bytes;
    this.dropWhere(() => true);
    this.options.onOverflow?.(dropped);
  }
}
