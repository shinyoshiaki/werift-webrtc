// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * Send-side limits of NACK retransmissions (werift extension). Every value is
 * off by default, and an invalid one (NaN, ±Infinity, 0, negative, not a
 * number) counts as omitted.
 *
 * With `bitrateRatio` or `maxBitrateBps` the retransmissions of one sender are
 * limited by a token bucket (burst: 500 ms of the limit, at least one packet)
 * and new media leaves the paced (GCC) send queue before them. The bytes
 * counted are the RTP header and payload of the retransmission, with the 2
 * bytes RTX adds, without the SRTP tag and the lower layers' headers.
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
};

/** Werift extension: counters of the sender's retransmission budget. */
export type RetransmissionBudgetStats = {
  /**
   * Retransmissions the budget let through (0 without `bitrateRatio` /
   * `maxBitrateBps`). One dropped or failed afterwards stays counted here,
   * though its bytes return to the budget.
   */
  allowedPackets: number;
  allowedBytes: number;
  /** Retransmissions dropped because they exceeded the budget. */
  droppedPackets: number;
  droppedBytes: number;
  /** Retransmissions dropped by `maxPacketAgeMs`. */
  expiredPackets: number;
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
};

/**
 * Token bucket over the retransmissions of one sender. Times are monotonic
 * ms; the caller passes the current estimate.
 *
 * Bytes are reserved when a NACK is handled, since all of its packets are
 * handled before any is written, and settled once written or dropped. Unused
 * and reserved bytes together never exceed the burst capacity, so what is
 * *written* in any period stays within `limit × period + burst` even when
 * reserved packets wait in the send queue.
 * @see tests/pbt/retransmissionBudget/retransmissionBudgetProperty.test.ts
 */
export class RetransmissionBudget {
  private readonly bitrateRatio: number;
  private readonly maxBitrateBps: number;
  private readonly maxPacketAgeMs: number;
  /** A bitrate limit is configured (it may not apply yet: no estimate). */
  readonly limitsBitrate: boolean;
  /** `limitBps` the bucket currently refills at. */
  private rateBps: number | undefined;
  /**
   * Bytes free to reserve; `tokens + outstanding` never exceeds the capacity.
   * Negative after a packet larger than the capacity, or when the capacity
   * fell below the bytes already reserved.
   */
  private tokens = 0;
  /** Bytes reserved and not settled. */
  private outstanding = 0;
  private lastMs = 0;
  private allowedPackets = 0;
  private allowedBytes = 0;
  private droppedPackets = 0;
  private droppedBytes = 0;
  private expiredPackets = 0;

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
   * The estimate changed: the time so far refills at the old limit, then the
   * new one applies. Unused bytes are cut to the new capacity, not raised. A
   * limit that starts after an unlimited time starts with a full bucket, less
   * the bytes still waiting to be written.
   */
  update(estimateBps: number, nowMs: number) {
    this.refill(nowMs);
    const next = this.limitBps(estimateBps);
    if (next === this.rateBps) return;
    const wasUnlimited = this.rateBps === undefined;
    this.rateBps = next;
    if (next === undefined) return;
    // 予約中の分が新しい容量を超えていれば負になり、書き込んだ分を新しい上限で埋め合わせる
    const free = this.capacity(next) - this.outstanding;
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
    return { bytes, settled: false };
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

  getStats(estimateBps: number): RetransmissionBudgetStats {
    return {
      allowedPackets: this.allowedPackets,
      allowedBytes: this.allowedBytes,
      droppedPackets: this.droppedPackets,
      droppedBytes: this.droppedBytes,
      expiredPackets: this.expiredPackets,
      limitBps: this.limitBps(estimateBps),
    };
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
