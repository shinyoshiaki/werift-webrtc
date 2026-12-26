import type { Kind } from "../../types/domain";
import { milliTime } from "../../utils";

/** Per-sender send FIFO caps. Video drops stale frames; audio is looser on count. */
const kOutgoingQueueMaxPacketsVideo = 48;
const kOutgoingQueueMaxPacketsAudio = 250;
const kOutgoingQueueMaxBytesVideo = 512 * 1024;
const kOutgoingQueueMaxBytesAudio = 64 * 1024;
const kOutgoingQueueMaxDurationMsVideo = 500;
const kOutgoingQueueMaxDurationMsAudio = 200;

export type OutgoingKind = "media" | "rtx" | "padding";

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
};

type OutgoingQueued = OutgoingMeta & {
  enqueuedAtMs: number;
  start: () => void;
  drop: () => void;
};

/**
 * GCC send FIFO of one {@link RTCRtpSender}: reservation → pacing wait →
 * seq / TSN assignment → DTLS write run one task at a time.
 *
 * Idle calls start the task in the same turn so `Event.execute()` observers
 * see the DTLS write. Concurrent callers wait in order. A dropped task settles
 * with `undefined` instead of running.
 */
export class OutgoingQueue {
  private readonly kind: Kind;
  private readonly isBounded: () => boolean;
  private readonly first: () => "media" | "rtx" | undefined;
  private _running = false;
  private queue: OutgoingQueued[] = [];

  /**
   * @param kind Media kind of the sender (selects the queue caps).
   * @param isBounded Whether the caps apply now. Only a pacing estimator (GCC)
   *   can stall the FIFO; with lightweight / disabled, dropping queued media left
   *   over from a previous pacing estimator would corrupt frames without any
   *   congestion signal.
   * @param first Which of new media and waiting RTX leaves the queue first now
   *   (a sender with a retransmission bitrate limit); over the packet or byte
   *   cap the other one is dropped before it. Media and RTX each keep their own
   *   order. Undefined: plain FIFO.
   */
  constructor(
    kind: Kind,
    isBounded: () => boolean,
    first: () => "media" | "rtx" | undefined = () => undefined,
  ) {
    this.kind = kind;
    this.isBounded = isBounded;
    this.first = first;
  }

  /** True while a task runs (queued tasks keep it true until drained). */
  get running() {
    return this._running;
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
      };
      if (this._running) {
        this.queue.push(item);
        this.dropCancelled();
        this.trim();
        return;
      }
      this._running = true;
      start();
    });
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
    this.dropWhere((queued) => queued.isCancelled?.() === true);
  }

  private dropWhere(unwanted: (queued: OutgoingQueued) => boolean) {
    const dropped = this.queue.filter(unwanted);
    if (dropped.length === 0) return;
    this.queue = this.queue.filter((queued) => !dropped.includes(queued));
    for (const queued of dropped) {
      queued.drop();
    }
  }

  /** Media or RTX is waiting (padding yields to it). */
  hasQueuedRealtimeMedia(): boolean {
    return this.queue.some(
      (queued) => queued.kind === "media" || queued.kind === "rtx",
    );
  }

  private takeNext(): OutgoingQueued | undefined {
    // 配列は到着順のまま保つ (trim() の「先頭 = 最古」)
    const first = this.first();
    const index = first ? this.indexOfKind(first) : -1;
    return index > 0 ? this.queue.splice(index, 1)[0] : this.queue.shift();
  }

  private indexOfKind(kind: OutgoingKind) {
    return this.queue.findIndex((queued) => queued.kind === kind);
  }

  private limits() {
    if (this.kind === "audio") {
      return {
        maxPackets: kOutgoingQueueMaxPacketsAudio,
        maxBytes: kOutgoingQueueMaxBytesAudio,
        maxDurationMs: kOutgoingQueueMaxDurationMsAudio,
      };
    }
    return {
      maxPackets: kOutgoingQueueMaxPacketsVideo,
      maxBytes: kOutgoingQueueMaxBytesVideo,
      maxDurationMs: kOutgoingQueueMaxDurationMsVideo,
    };
  }

  /**
   * Over a cap: drop queued padding first, then the oldest packet.
   *
   * While media or RTX goes first, a packet that waited too long is dropped
   * itself (another one in its place would not make it younger), and over the
   * packet or byte cap the oldest packet of the other kind goes before it.
   * @see tests/pbt/outgoingQueue/outgoingQueueProperty.test.ts
   */
  private trim() {
    if (!this.isBounded()) {
      return;
    }
    const { maxPackets, maxBytes, maxDurationMs } = this.limits();
    const now = milliTime();
    const isStale = (queued: OutgoingQueued) =>
      now - queued.enqueuedAtMs > maxDurationMs;
    const queueBytes = () =>
      this.queue.reduce((sum, queued) => sum + queued.bytes, 0);
    const overLimit = () => {
      if (this.queue.length === 0) return false;
      return (
        isStale(this.queue[0]) ||
        this.queue.length > maxPackets ||
        queueBytes() > maxBytes
      );
    };
    const first = this.first();
    if (first) {
      while (this.queue.length > 0 && isStale(this.queue[0])) {
        this.queue.shift()?.drop();
      }
    }
    while (overLimit()) {
      let idx = this.indexOfKind("padding");
      if (idx < 0 && first) {
        idx = this.indexOfKind(first === "media" ? "rtx" : "media");
      }
      if (idx < 0) idx = 0;
      const [dropped] = this.queue.splice(idx, 1);
      dropped.drop();
    }
  }
}
