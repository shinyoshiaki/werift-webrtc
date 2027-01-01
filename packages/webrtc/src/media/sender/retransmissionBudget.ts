// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * Send-side limits of NACK retransmissions (werift extension). Every value is
 * off by default, and an invalid one (NaN, ±Infinity, 0, negative, not a
 * number) counts as omitted.
 *
 * With `bitrateRatio` or `maxBitrateBps` the retransmissions of one sender are
 * limited by a token bucket (burst: 500 ms of the limit, at least one packet;
 * a falling limit drops waiting retransmissions over the new burst), and
 * `priority` decides the order of the paced (GCC) send queue. The bytes counted
 * are the RTP header and payload of the retransmission, with the 2 bytes RTX
 * adds, without the SRTP tag and the lower layers' headers.
 * @see tests/media/retransmissionBudget.test.ts
 */
export type RetransmissionBudgetOptions = {
  /**
   * Limit as a share of the estimator's `availableBitrate`, e.g. 0.2. While
   * there is no estimate (0) this value alone does not limit.
   */
  bitrateRatio?: number;
  /**
   * Absolute limit (bps), also in effect while there is no estimate. With
   * `bitrateRatio`, the smaller limit applies.
   */
  maxBitrateBps?: number;
  /**
   * A retransmission is dropped once this many ms passed since its packet was
   * first sent, also while it waits in the send queue or for pacing. Alone it
   * does not change the send order.
   */
  maxPacketAgeMs?: number;
  /**
   * What leaves the paced (GCC) send queue first when a bitrate limit is set;
   * without one the queue keeps the arrival order. Estimators without pacing
   * (lightweight, disabled) have no queue, so it has no effect there.
   * - `"retransmission"` (default): retransmissions, as libwebrtc does for
   *   video. Lost packets arrive sooner, so more frames can be decoded in time;
   *   new media waits for about the time the pacer needs for the burst of the
   *   limit (about 100 ms with `bitrateRatio: 0.2`). While the limit does not
   *   apply (`bitrateRatio` alone without an estimate) the queue keeps the
   *   arrival order.
   * - `"media"`: new media, for the lowest send delay. Retransmissions wait as
   *   long as media fills the pacer, and may expire there.
   *
   * Another value counts as omitted.
   */
  priority?: "media" | "retransmission";
};

/** Werift extension: counters of the sender's retransmission budget. */
export type RetransmissionBudgetStats = {
  /**
   * Retransmissions the budget let through (0 without `bitrateRatio` /
   * `maxBitrateBps`). One that is not written after all stays counted here
   * and is also counted by its reason below; its bytes return to the budget.
   */
  allowedPackets: number;
  allowedBytes: number;
  /**
   * Retransmissions dropped because they exceeded the budget: when the NACK
   * arrived, or while they waited because the limit fell.
   */
  droppedPackets: number;
  droppedBytes: number;
  /** Retransmissions dropped by `maxPacketAgeMs`. */
  expiredPackets: number;
  /**
   * Retransmissions not written for another reason: an overflow of the send
   * queue, a failed write, a source switch, a renegotiation, an estimator or transport
   * swap, or stop. Counted without any limit too.
   */
  discardedPackets: number;
  /** The limit in effect now (bps), or undefined when unlimited. */
  limitBps: number | undefined;
};

/** Burst capacity of the bucket, in time at the limit (libwebrtc `kRetransmitWindowSizeMs`). */
const BURST_WINDOW_MS = 500;

const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** Bytes taken from the budget until {@link RetransmissionBudget.settle}. */
export type RetransmissionReservation = {
  readonly bytes: number;
  settled: boolean;
  /** Taken back because the limit fell: the packet must not be written. */
  revoked: boolean;
};

/**
 * Token bucket over the retransmissions of one sender. Times are monotonic
 * ms; the caller passes the current estimate.
 *
 * Bytes are reserved when a NACK is handled, since all of its packets are
 * handled before any is written, and settled once written or dropped. Unused
 * and reserved bytes together never exceed the burst capacity (except for one
 * packet larger than it), so what is *written* in any period stays within
 * `limit × period + burst` even when reserved packets wait in the send queue.
 * When the limit falls, waiting reservations over the new capacity are revoked,
 * the newest first, so the bound holds with the new limit at once.
 * @see tests/pbt/retransmissionBudget/retransmissionBudgetProperty.test.ts
 */
export class RetransmissionBudget {
  private readonly bitrateRatio: number;
  private readonly maxBitrateBps: number;
  private readonly maxPacketAgeMs: number;
  private readonly retransmissionFirst: boolean;
  /** A bitrate limit is configured (it may not apply yet: no estimate). */
  readonly limitsBitrate: boolean;
  /** `limitBps` the bucket currently refills at. */
  private rateBps: number | undefined;
  /**
   * Bytes free to reserve; `tokens + outstanding` never exceeds the capacity.
   * Negative after a packet larger than the capacity, or when the capacity
   * fell below the bytes being written.
   */
  private tokens = 0;
  /** Bytes reserved and not settled. */
  private outstanding = 0;
  /** Reservations not yet handed to the transport, in reservation order. */
  private waiting: RetransmissionReservation[] = [];
  private lastMs = 0;
  private allowedPackets = 0;
  private allowedBytes = 0;
  private droppedPackets = 0;
  private droppedBytes = 0;
  private expiredPackets = 0;
  private discardedPackets = 0;

  constructor(options?: RetransmissionBudgetOptions) {
    this.bitrateRatio = positive(options?.bitrateRatio)
      ? options.bitrateRatio
      : 0;
    this.maxBitrateBps = positive(options?.maxBitrateBps)
      ? options.maxBitrateBps
      : Infinity;
    this.maxPacketAgeMs = positive(options?.maxPacketAgeMs)
      ? options.maxPacketAgeMs
      : Infinity;
    this.retransmissionFirst = options?.priority !== "media";
    this.limitsBitrate = this.bitrateRatio > 0 || this.maxBitrateBps < Infinity;
  }

  /** The limit (bps) with this estimate (bps, 0 = none); undefined = unlimited. */
  limitBps(estimateBps: number): number | undefined {
    const byEstimate =
      this.bitrateRatio > 0 && positive(estimateBps)
        ? estimateBps * this.bitrateRatio
        : Infinity;
    const limit = Math.min(byEstimate, this.maxBitrateBps);
    return limit < Infinity ? limit : undefined;
  }

  /**
   * What leaves the send queue first with this estimate; undefined = arrival
   * order. RTX goes first only while its amount is limited.
   */
  firstInQueue(estimateBps: number): "media" | "rtx" | undefined {
    if (!this.limitsBitrate) return undefined;
    if (!this.retransmissionFirst) return "media";
    return this.limitBps(estimateBps) === undefined ? undefined : "rtx";
  }

  /**
   * The estimate changed: the time so far refills at the old limit, then the
   * new one applies. Unused bytes are cut to the new capacity, not raised, and
   * waiting reservations over it are revoked (counted as dropped). A limit that
   * starts after an unlimited time starts with a full bucket, less the bytes
   * still reserved.
   */
  update(estimateBps: number, nowMs: number) {
    this.refill(nowMs);
    const next = this.limitBps(estimateBps);
    if (next === this.rateBps) return;
    const wasUnlimited = this.rateBps === undefined;
    this.rateBps = next;
    if (next === undefined) return;
    const capacity = this.capacity(next);
    this.revokeOver(capacity);
    // 取り消せない分 (書き込み中、または容量より大きい 1 個) が容量を超えていれば負になり、
    // その分は新しい上限で埋め合わせる
    const free = capacity - this.outstanding;
    this.tokens = wasUnlimited ? free : Math.min(this.tokens, free);
  }

  /**
   * Take `bytes` for one retransmission, or undefined (counted as dropped)
   * when they exceed the budget. A packet larger than the capacity passes
   * when the bucket is full, so any limit lets one packet through in time.
   */
  reserve(
    bytes: number,
    estimateBps: number,
    nowMs: number,
  ): RetransmissionReservation | undefined {
    this.update(estimateBps, nowMs);
    if (this.rateBps !== undefined) {
      const capacity = this.capacity(this.rateBps);
      const fits =
        this.tokens >= bytes ||
        (bytes > capacity && this.outstanding === 0 && this.tokens >= capacity);
      if (!fits) {
        this.droppedPackets++;
        this.droppedBytes += bytes;
        return undefined;
      }
      this.tokens -= bytes;
    }
    this.outstanding += bytes;
    this.allowedPackets++;
    this.allowedBytes += bytes;
    const reservation = { bytes, settled: false, revoked: false };
    this.waiting.push(reservation);
    return reservation;
  }

  /** The reserved packet goes to the transport now: it is no longer revoked. */
  startWrite(reservation: RetransmissionReservation) {
    const index = this.waiting.indexOf(reservation);
    if (index >= 0) this.waiting.splice(index, 1);
  }

  /**
   * The reserved packet was written, or it will not be and its bytes return
   * to the budget (never above the capacity). Later calls do nothing.
   */
  settle(
    reservation: RetransmissionReservation,
    written: boolean,
    nowMs: number,
  ) {
    if (reservation.settled) return;
    reservation.settled = true;
    this.startWrite(reservation);
    // 書き込み前の経過時間は、予約中の分を含めた容量までしか補充しない
    this.refill(nowMs);
    this.outstanding -= reservation.bytes;
    if (!written) this.credit(reservation.bytes);
  }

  /** Whether a packet first sent at `sentAtMs` is too old to retransmit. */
  isExpired(sentAtMs: number, nowMs: number): boolean {
    return nowMs - sentAtMs > this.maxPacketAgeMs;
  }

  /** Count a retransmission dropped by {@link isExpired}. */
  recordExpired() {
    this.expiredPackets++;
  }

  /** Count a retransmission not written for a reason other than the limits. */
  recordDiscarded() {
    this.discardedPackets++;
  }

  getStats(estimateBps: number): RetransmissionBudgetStats {
    return {
      allowedPackets: this.allowedPackets,
      allowedBytes: this.allowedBytes,
      droppedPackets: this.droppedPackets,
      droppedBytes: this.droppedBytes,
      expiredPackets: this.expiredPackets,
      discardedPackets: this.discardedPackets,
      limitBps: this.limitBps(estimateBps),
    };
  }

  /**
   * Revoke the newest waiting reservations until the reserved bytes fit
   * `capacity`. The only packet left may be larger, as in {@link reserve}.
   */
  private revokeOver(capacity: number) {
    while (this.outstanding > capacity && this.waiting.length > 0) {
      const newest = this.waiting[this.waiting.length - 1];
      if (newest.bytes === this.outstanding) return;
      this.waiting.pop();
      newest.settled = true;
      newest.revoked = true;
      this.outstanding -= newest.bytes;
      this.tokens += newest.bytes;
      this.droppedPackets++;
      this.droppedBytes += newest.bytes;
    }
  }

  private capacity(rateBps: number) {
    return (rateBps / 8) * (BURST_WINDOW_MS / 1000);
  }

  private refill(nowMs: number) {
    const elapsedMs = Math.max(0, nowMs - this.lastMs);
    this.lastMs = nowMs;
    if (this.rateBps !== undefined) {
      this.credit((this.rateBps / 8) * (elapsedMs / 1000));
    }
  }

  /** Add bytes, keeping unused + reserved within the capacity. */
  private credit(bytes: number) {
    if (this.rateBps === undefined) return;
    const free = this.capacity(this.rateBps) - this.outstanding;
    this.tokens = Math.min(this.tokens + bytes, free);
  }
}
