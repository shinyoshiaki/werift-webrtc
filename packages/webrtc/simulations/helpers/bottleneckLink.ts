/**
 * 仮想ボトルネックリンク。
 * 2 peer の ICE `send` を横取りし、上限帯域・遅延・キュー溢れによるロスを再現する。
 * werift peer 間（`packages/webrtc/simulations`）と werift ↔ Chrome
 * （`e2e/server/simulations`）の両方のシミュレーションで共有する。
 */

export type BottleneckDirection = "a2b" | "b2a";

export type BottleneckOptions = {
  /** 方向ごとの上限帯域 (bps)。0 以下は無制限。 */
  capacityBps: number;
  /** 片道のベース遅延 (ms)。 */
  baseDelayMs: number;
  /** キュー上限 (bytes)。超過分はドロップ。 */
  maxQueueBytes: number;
  /** a→b の RTP に加える、輻輳と無関係な損失。省略時はなし。 */
  loss?: BottleneckLoss;
  /** ICE send に渡されたデータグラムの結末 (キュー溢れ / 損失 / 配送)。 */
  onOutcome?: (
    direction: BottleneckDirection,
    data: Buffer,
    outcome: "overflow" | "lost" | "delivered",
  ) => void;
};

/** シードで再現できる損失。random と burst は併用できる。 */
export type BottleneckLoss = {
  seed: number;
  /** パケットごとの独立な損失率 (0..1)。 */
  randomRate?: number;
  /** 1 パケットごとに確率 `startRate` で始まり、`length` 個続けて失う。 */
  burst?: { startRate: number; length: number };
};

/** 0 以上 1 未満の乱数列 (mulberry32)。 */
export function seededUniform(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type IcePayloadKind = "rtp" | "rtcp" | "stun" | "dtls" | "other";

export type BottleneckKindStats = {
  enqueued: number;
  forwarded: number;
  dropped: number;
  bytesEnqueued: number;
};

export type BottleneckStats = {
  enqueued: number;
  forwarded: number;
  dropped: number;
  bytesEnqueued: number;
  bytesForwarded: number;
  bytesDropped: number;
  /** `loss` で失った数 (キュー溢れの `dropped` には含めない)。 */
  lost: number;
  peakQueueBytes: number;
  /** ICE send を STUN / DTLS / RTP / RTCP に分けた統計。 */
  byKind: Record<IcePayloadKind, BottleneckKindStats>;
};

type Queued = {
  data: Buffer;
  deliverAtMs: number;
  originalSend: (data: Buffer) => Promise<void>;
};

type DirState = {
  queue: Queued[];
  queueBytes: number;
  tokens: number;
  lastRefillMs: number;
  timer?: ReturnType<typeof setTimeout>;
  stats: BottleneckStats;
};

function emptyKindStats(): BottleneckKindStats {
  return {
    enqueued: 0,
    forwarded: 0,
    dropped: 0,
    bytesEnqueued: 0,
  };
}

function emptyByKind(): Record<IcePayloadKind, BottleneckKindStats> {
  return {
    rtp: emptyKindStats(),
    rtcp: emptyKindStats(),
    stun: emptyKindStats(),
    dtls: emptyKindStats(),
    other: emptyKindStats(),
  };
}

function emptyStats(): BottleneckStats {
  return {
    enqueued: 0,
    forwarded: 0,
    dropped: 0,
    bytesEnqueued: 0,
    bytesForwarded: 0,
    bytesDropped: 0,
    lost: 0,
    peakQueueBytes: 0,
    byKind: emptyByKind(),
  };
}

/**
 * RFC 5764 demux on the first bytes of an ICE application datagram
 * (post-DTLS-handshake SRTP still exposes the RTP/RTCP header).
 */
export function classifyIcePayload(data: Buffer): IcePayloadKind {
  if (!data.length) return "other";
  const b0 = data[0]!;
  if (b0 <= 3) return "stun";
  if (b0 >= 20 && b0 <= 63) return "dtls";
  if (b0 >= 128 && b0 <= 191) {
    const pt = data.length > 1 ? data[1]! : 0;
    if (pt >= 200 && pt <= 211) return "rtcp";
    return "rtp";
  }
  return "other";
}

/**
 * トークンバケツ + 遅延キューによる片方向ボトルネック。
 * ICE 接続完了後に `connection.send` をラップして取り付ける。
 */
export class BottleneckLink {
  private readonly opts: BottleneckOptions;
  private readonly dirs: Record<BottleneckDirection, DirState> = {
    a2b: {
      queue: [],
      queueBytes: 0,
      tokens: 0,
      lastRefillMs: Date.now(),
      stats: emptyStats(),
    },
    b2a: {
      queue: [],
      queueBytes: 0,
      tokens: 0,
      lastRefillMs: Date.now(),
      stats: emptyStats(),
    },
  };
  private closed = false;
  private readonly uniform: () => number;
  private burstLeft = 0;

  constructor(opts: Partial<BottleneckOptions> = {}) {
    this.opts = {
      capacityBps: opts.capacityBps ?? 250_000,
      baseDelayMs: opts.baseDelayMs ?? 30,
      maxQueueBytes: opts.maxQueueBytes ?? 40_000,
      loss: opts.loss,
      onOutcome: opts.onOutcome,
    };
    this.uniform = seededUniform(opts.loss?.seed ?? 0);
    // 初期バースト: 容量の 50ms 分
    const burst = (this.opts.capacityBps / 8) * 0.05;
    this.dirs.a2b.tokens = burst;
    this.dirs.b2a.tokens = burst;
  }

  get capacityBps() {
    return this.opts.capacityBps;
  }

  stats(dir: BottleneckDirection): BottleneckStats {
    const s = this.dirs[dir].stats;
    const byKind = emptyByKind();
    for (const kind of Object.keys(byKind) as IcePayloadKind[]) {
      byKind[kind] = { ...s.byKind[kind] };
    }
    return { ...s, byKind };
  }

  /**
   * Reset counters for a direction (or both). Queue contents are kept so a
   * drain can still be observed after the snapshot.
   */
  resetStats(dir?: BottleneckDirection): void {
    if (dir) {
      this.dirs[dir].stats = emptyStats();
      return;
    }
    this.dirs.a2b.stats = emptyStats();
    this.dirs.b2a.stats = emptyStats();
  }

  totalStats(): BottleneckStats {
    const a = this.dirs.a2b.stats;
    const b = this.dirs.b2a.stats;
    const byKind = emptyByKind();
    for (const kind of Object.keys(byKind) as IcePayloadKind[]) {
      byKind[kind] = {
        enqueued: a.byKind[kind].enqueued + b.byKind[kind].enqueued,
        forwarded: a.byKind[kind].forwarded + b.byKind[kind].forwarded,
        dropped: a.byKind[kind].dropped + b.byKind[kind].dropped,
        bytesEnqueued:
          a.byKind[kind].bytesEnqueued + b.byKind[kind].bytesEnqueued,
      };
    }
    return {
      enqueued: a.enqueued + b.enqueued,
      forwarded: a.forwarded + b.forwarded,
      dropped: a.dropped + b.dropped,
      bytesEnqueued: a.bytesEnqueued + b.bytesEnqueued,
      bytesForwarded: a.bytesForwarded + b.bytesForwarded,
      bytesDropped: a.bytesDropped + b.bytesDropped,
      lost: a.lost + b.lost,
      peakQueueBytes: Math.max(a.peakQueueBytes, b.peakQueueBytes),
      byKind,
    };
  }

  queueBytes(dir: BottleneckDirection) {
    return this.dirs[dir].queueBytes;
  }

  /**
   * ICE 接続の send をボトルネック経由に差し替える。
   * `connection` は `RTCIceTransport.connection`（IceConnection）を想定。
   * 同一オブジェクトへの再装着は無視する（二重カウント防止）。
   */
  install(
    connection: { send: (data: Buffer) => Promise<void> },
    direction: BottleneckDirection,
  ): boolean {
    if (this.wrapped.has(connection)) return false;
    this.wrapped.add(connection);
    const originalSend = connection.send.bind(connection);
    connection.send = async (data: Buffer) => {
      await this.enqueue(direction, data, originalSend);
    };
    return true;
  }

  private readonly wrapped = new WeakSet<object>();

  close() {
    this.closed = true;
    for (const dir of Object.values(this.dirs)) {
      if (dir.timer) clearTimeout(dir.timer);
      dir.timer = undefined;
      dir.queue.length = 0;
      dir.queueBytes = 0;
    }
  }

  private async enqueue(
    direction: BottleneckDirection,
    data: Buffer,
    originalSend: (data: Buffer) => Promise<void>,
  ) {
    if (this.closed) return;
    const state = this.dirs[direction];
    const size = data.length;
    const kind = classifyIcePayload(data);
    state.stats.enqueued++;
    state.stats.bytesEnqueued += size;
    state.stats.byKind[kind].enqueued++;
    state.stats.byKind[kind].bytesEnqueued += size;

    // キュー上限超過 → ロス（輻輳）
    if (state.queueBytes + size > this.opts.maxQueueBytes) {
      state.stats.dropped++;
      state.stats.bytesDropped += size;
      state.stats.byKind[kind].dropped++;
      this.opts.onOutcome?.(direction, data, "overflow");
      return;
    }
    if (direction === "a2b" && kind === "rtp" && this.isLost()) {
      state.stats.lost++;
      this.opts.onOutcome?.(direction, data, "lost");
      return;
    }

    const now = Date.now();
    state.queue.push({
      data: Buffer.from(data),
      deliverAtMs: now + this.opts.baseDelayMs,
      originalSend,
    });
    state.queueBytes += size;
    if (state.queueBytes > state.stats.peakQueueBytes) {
      state.stats.peakQueueBytes = state.queueBytes;
    }
    this.schedule(direction);
  }

  private isLost(): boolean {
    const { loss } = this.opts;
    if (!loss) return false;
    if (this.burstLeft > 0) {
      this.burstLeft--;
      return true;
    }
    if (loss.burst && this.uniform() < loss.burst.startRate) {
      this.burstLeft = loss.burst.length - 1;
      return true;
    }
    return this.uniform() < (loss.randomRate ?? 0);
  }

  /** 上限帯域 (bps) を途中で変える。溜まっているパケットにも効く。 */
  setCapacity(capacityBps: number) {
    this.opts.capacityBps = capacityBps;
  }

  private refill(state: DirState, nowMs: number) {
    if (this.opts.capacityBps <= 0) {
      state.tokens = Number.POSITIVE_INFINITY;
      state.lastRefillMs = nowMs;
      return;
    }
    const elapsed = Math.max(0, nowMs - state.lastRefillMs) / 1000;
    state.tokens += elapsed * (this.opts.capacityBps / 8);
    // 最大 100ms 分まで蓄積
    const cap = (this.opts.capacityBps / 8) * 0.1;
    if (state.tokens > cap) state.tokens = cap;
    state.lastRefillMs = nowMs;
  }

  private schedule(direction: BottleneckDirection) {
    const state = this.dirs[direction];
    if (state.timer || this.closed) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.pump(direction);
    }, 1);
  }

  private async pump(direction: BottleneckDirection) {
    if (this.closed) return;
    const state = this.dirs[direction];
    const now = Date.now();
    this.refill(state, now);

    while (state.queue.length > 0) {
      const head = state.queue[0];
      if (head.deliverAtMs > now) {
        // ベース遅延待ち
        state.timer = setTimeout(() => {
          state.timer = undefined;
          void this.pump(direction);
        }, head.deliverAtMs - now);
        return;
      }
      if (state.tokens < head.data.length && this.opts.capacityBps > 0) {
        // トークン不足: 必要量分だけ待つ
        const need = head.data.length - state.tokens;
        const waitMs = Math.max(
          1,
          Math.ceil((need * 8 * 1000) / this.opts.capacityBps),
        );
        state.timer = setTimeout(
          () => {
            state.timer = undefined;
            void this.pump(direction);
          },
          Math.min(waitMs, 20),
        );
        return;
      }

      state.queue.shift();
      state.queueBytes -= head.data.length;
      if (this.opts.capacityBps > 0) {
        state.tokens -= head.data.length;
      }
      state.stats.forwarded++;
      state.stats.bytesForwarded += head.data.length;
      state.stats.byKind[classifyIcePayload(head.data)].forwarded++;
      this.opts.onOutcome?.(direction, head.data, "delivered");
      try {
        await head.originalSend(head.data);
      } catch {
        // 切断後などは無視
      }
    }
  }
}
