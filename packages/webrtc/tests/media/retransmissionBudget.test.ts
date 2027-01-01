import { setTimeout } from "timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  RTCPeerConnection,
  type RTCRtpSender,
  RTP_EXTENSION_URI,
  type RtpHeader,
} from "../../src";
import { OutgoingQueue } from "../../src/media/sender/outgoingQueue";
import {
  RetransmissionBudget,
  type RetransmissionBudgetOptions,
  type RetransmissionReservation,
} from "../../src/media/sender/retransmissionBudget";
import type { RTCRemoteInboundRtpStreamStats } from "../../src/media/stats";
import {
  buildSenderReportAt,
  createReceiverReport,
  createRtpPacket,
  dlsrUnits,
  lsrOf,
  mockMonotonicClock,
} from "../fixture";
import {
  budgetStateOf,
  FixedEstimator,
  type WireWrite,
} from "./retransmissionBudgetTestUtils";
import {
  nack,
  renegotiationCases,
  sendMediaRange,
} from "./retransmissionHistoryTestUtils";
import {
  connectedDtlsTransport,
  prepareConnectedSender,
  type SenderSetupOptions,
} from "./twccTestUtils";

describe("RetransmissionBudget", () => {
  test.each([
    {
      name: "割合のみ・推定あり",
      bitrateRatio: 0.2,
      estimate: 1e6,
      limit: 2e5,
    },
    { name: "割合のみ・推定なし", bitrateRatio: 0.2, estimate: 0 },
    {
      name: "絶対値のみ・推定あり",
      maxBitrateBps: 3e5,
      estimate: 1e6,
      limit: 3e5,
    },
    {
      name: "絶対値のみ・推定なし",
      maxBitrateBps: 3e5,
      estimate: 0,
      limit: 3e5,
    },
    {
      name: "両方・割合の方が小さい",
      bitrateRatio: 0.2,
      maxBitrateBps: 3e5,
      estimate: 1e6,
      limit: 2e5,
    },
    {
      name: "両方・絶対値の方が小さい",
      bitrateRatio: 0.5,
      maxBitrateBps: 3e5,
      estimate: 1e6,
      limit: 3e5,
    },
    {
      name: "両方・推定なし",
      bitrateRatio: 0.2,
      maxBitrateBps: 3e5,
      estimate: 0,
      limit: 3e5,
    },
    { name: "推定が NaN", bitrateRatio: 0.2, estimate: Number.NaN },
    { name: "未指定", estimate: 1e6 },
  ])("上限の決まり方: $name", ({ estimate, limit, ...options }) => {
    // Arrange
    const budget = new RetransmissionBudget(options);

    // Act: 推定値を渡して上限を求める
    const { limitBps } = budget.getStats(estimate);

    // Assert: 表どおりの上限 (undefined は無制限)
    expect(limitBps).toBe(limit);
  });

  test.each([Number.NaN, Infinity, 0, -1, "100", null])(
    "不正値 %s は未指定として扱う",
    (value) => {
      // Arrange
      const budget = new RetransmissionBudget({
        bitrateRatio: value,
        maxBitrateBps: value,
        maxPacketAgeMs: value,
      } as RetransmissionBudgetOptions);

      // Act / Assert: 上限も期限もない
      expect(budget.limitsBitrate).toBe(false);
      expect(budget.limitBps(1e6)).toBeUndefined();
      expect(budget.isExpired(0, 1e9)).toBe(false);
    },
  );

  test("500 ms 分まで一度に許し、超過分は断り、経過時間の分だけ再び許す", () => {
    // Arrange: 上限 80 kbps = 10 B/ms、容量 5000 B
    const budget = new RetransmissionBudget({ maxBitrateBps: 80_000 });
    const take = (nowMs: number) => {
      const reservation = budget.reserve(1000, 0, nowMs);
      if (reservation) budget.settle(reservation, true, nowMs);
      return reservation !== undefined;
    };

    // Act: 同時刻に 7 個、100 ms 後に 2 個、長く空けて 7 個
    const burst = Array.from({ length: 7 }, () => take(1000));
    const later = [take(1100), take(1100)];
    const afterIdle = Array.from({ length: 7 }, () => take(60_000));

    // Assert: 5 個 → 1 個 → (貯まりすぎずに) 5 個
    expect(burst.filter(Boolean)).toHaveLength(5);
    expect(later).toEqual([true, false]);
    expect(afterIdle.filter(Boolean)).toHaveLength(5);
    expect(budget.getStats(0)).toMatchObject({
      allowedPackets: 11,
      allowedBytes: 11_000,
      droppedPackets: 5,
      droppedBytes: 5000,
    });
  });

  test("容量が 1 パケットに満たない上限でも、時間が経てば 1 個ずつ通す", () => {
    // Arrange: 800 bps = 100 B/s、容量 50 B
    const budget = new RetransmissionBudget({ maxBitrateBps: 800 });
    const write = (nowMs: number) => {
      const reservation = budget.reserve(1000, 0, nowMs);
      if (reservation) budget.settle(reservation, true, nowMs);
      return reservation !== undefined;
    };

    // Act: 満杯で 1 個、直後と 9.9 秒後、1000 B の補充に要る 10 秒を過ぎた時点で 1 個ずつ
    const results = [write(0), write(1), write(9900), write(10_001)];

    // Assert: 1 個通すたびに、その分の時間を空ける
    expect(results).toEqual([true, false, false, true]);
  });

  test("上限の変更は旧レートで補充してから適用し、余りは新しい容量に丸め、増やすときは足さない", () => {
    // Arrange: 推定の 10%。800 kbps → 上限 80 kbps (10 B/ms、容量 5000 B)
    const budget = new RetransmissionBudget({ bitrateRatio: 0.1 });
    const takeAll = (estimate: number, nowMs: number) => {
      let count = 0;
      for (let r = budget.reserve(100, estimate, nowMs); r; count++) {
        budget.settle(r, true, nowMs);
        r = budget.reserve(100, estimate, nowMs);
      }
      return count;
    };
    expect(takeAll(800_000, 0)).toBe(50);

    // Act / Assert: 100 ms 後に推定が 10 倍になっても、それまでは旧レートの 1000 B
    expect(takeAll(8_000_000, 100)).toBe(10);
    // Act / Assert: 100 ms (10,000 B) 後に 1/100 になると、新しい容量 500 B に丸まる
    expect(takeAll(80_000, 200)).toBe(5);
  });

  test("書き込み待ちの予約は容量を占め、返却は 1 回だけで容量を超えない", () => {
    // Arrange: 容量 5000 B をすべて予約したまま 10 秒経つ
    const budget = new RetransmissionBudget({ maxBitrateBps: 80_000 });
    const held = Array.from({ length: 5 }, () => budget.reserve(1000, 0, 0)!);
    const free = (nowMs: number) => {
      const taken: RetransmissionReservation[] = [];
      for (let r = budget.reserve(1000, 0, nowMs); r; ) {
        taken.push(r);
        r = budget.reserve(1000, 0, nowMs);
      }
      for (const r of taken) budget.settle(r, false, nowMs);
      return taken.length;
    };

    // Act / Assert: まだ書いていないので、時間が経っても追加は許さない
    expect(free(10_000)).toBe(0);
    // Act / Assert: 1 個の取り消しを何度通知しても、返るのは 1 個分
    budget.settle(held[0], false, 10_000);
    budget.settle(held[0], false, 10_000);
    budget.settle(held[0], true, 10_000);
    expect(free(10_000)).toBe(1);
    // Act / Assert: 残りを取り消しても容量まで
    for (const r of held) budget.settle(r, false, 10_000);
    expect(free(60_000)).toBe(5);
  });
});

describe("RetransmissionBudget の上限低下", () => {
  /** 上限 (推定 × 1) で 1000 B を `count` 個予約する。 */
  function reserveAt(estimateBps: number, count: number) {
    const budget = new RetransmissionBudget({ bitrateRatio: 1 });
    const held = Array.from(
      { length: count },
      () => budget.reserve(1000, estimateBps, 0)!,
    );
    return { budget, held };
  }
  const revokedOf = (held: RetransmissionReservation[]) =>
    held.map(({ revoked }) => revoked);

  test("新しい容量を超える待機中の予約を新しい側から取り消し、droppedPackets に数える", () => {
    // Arrange: 1 Mbps (容量 62,500 B) で 10 個を予約する
    const { budget, held } = reserveAt(1_000_000, 10);

    // Act: 上限が 64 kbps (容量 4000 B) に下がる
    budget.update(64_000, 0);

    // Assert: 古い 4 個だけが残り、残りは予算超過に数える
    expect(revokedOf(held)).toEqual(held.map((_, i) => i >= 4));
    expect(budget.getStats(64_000)).toMatchObject({
      allowedPackets: 10,
      droppedPackets: 6,
      droppedBytes: 6000,
    });
    // Act / Assert: 残った 4 個を書いた直後は、空きがない
    for (const r of held) budget.settle(r, true, 0);
    expect(budget.reserve(1000, 64_000, 0)).toBeUndefined();
    expect(budget.reserve(1000, 64_000, 125)).toBeDefined();
  });

  test("書き込みを始めた再送は取り消さず、待機中の分だけを取り消す", () => {
    // Arrange: 3 個のうち先頭 2 個は、トランスポートに渡して完了を待っている
    const { budget, held } = reserveAt(1_000_000, 3);
    budget.startWrite(held[0]);
    budget.startWrite(held[1]);

    // Act: 容量が 1500 B に下がる
    budget.update(24_000, 0);

    // Assert: 渡す前の 1 個だけを取り消す
    expect(revokedOf(held)).toEqual([false, false, true]);
  });

  test("容量より大きい 1 個だけが待っていれば残し、その分は後で埋め合わせる", () => {
    // Arrange / Act: 2 個を予約した後、容量が 500 B に下がる
    const { budget, held } = reserveAt(1_000_000, 2);
    budget.update(8_000, 0);

    // Assert: 1 個は残る。書いた後は、1000 B 分の補充 (1 秒) まで次を許さない
    expect(revokedOf(held)).toEqual([false, true]);
    budget.settle(held[0], true, 0);
    expect(budget.reserve(1000, 8_000, 999)).toBeUndefined();
    expect(budget.reserve(1000, 8_000, 1001)).toBeDefined();
  });
});

describe("RetransmissionBudget の優先順位", () => {
  test.each([
    { name: "上限の指定なし", options: {}, limited: undefined },
    {
      name: "media",
      options: { bitrateRatio: 0.2, priority: "media" as const },
      limited: "media",
      unlimited: "media",
    },
    {
      name: "retransmission",
      options: { bitrateRatio: 0.2, priority: "retransmission" as const },
      limited: "rtx",
    },
    {
      name: "retransmission・期限のみ",
      options: { maxPacketAgeMs: 100, priority: "retransmission" as const },
      limited: undefined,
    },
  ])(
    "$name: 推定があるときとないときに先に出す種別",
    ({ options, limited, unlimited }) => {
      // Arrange
      const budget = new RetransmissionBudget(options);
      // Act / Assert: 推定 1 Mbps と、推定なし
      expect(budget.firstInQueue(1_000_000)).toBe(limited);
      expect(budget.firstInQueue(0)).toBe(unlimited);
    },
  );

  test("不正な値は省略と同じに扱う", () => {
    // Arrange
    const firstWith = (priority?: string) =>
      new RetransmissionBudget({
        bitrateRatio: 0.2,
        priority,
      } as RetransmissionBudgetOptions).firstInQueue(1_000_000);
    // Act / Assert: 既定は再送優先
    for (const value of [undefined, "rtx", "", "MEDIA"]) {
      expect(firstWith(value)).toBe("rtx");
    }
  });
});

describe("OutgoingQueue の優先順位", () => {
  /** 1 つ目を実行中のまま `kinds` を積み、解放後の実行順と破棄された番号を返す。 */
  async function drain(
    first: "media" | "rtx" | undefined,
    kinds: ("media" | "rtx" | "padding")[],
  ) {
    const queue = new OutgoingQueue("video", { first: () => first });
    let release!: () => void;
    const running = queue.enqueue(
      () => new Promise<void>((resolve) => (release = resolve)),
      { kind: "media", bytes: 100 },
    );
    const started: string[] = [];
    const results = kinds.map((kind, i) =>
      queue.enqueue(
        async () => {
          started.push(`${kind}${i}`);
          return true;
        },
        { kind, bytes: 100 },
      ),
    );
    release();
    await running;
    const dropped = (await Promise.all(results)).flatMap((ran, i) =>
      ran ? [] : [`${kinds[i]}${i}`],
    );
    return { started, dropped };
  }

  test("優先する種別を先に出し、それぞれの中の順序は変えない", async () => {
    // Act: 同じ列を、メディア優先・再送優先・指定なしのキューに流す
    const kinds = ["rtx", "media", "rtx", "media", "padding"] as const;
    const mediaFirst = await drain("media", [...kinds]);
    const rtxFirst = await drain("rtx", [...kinds]);
    const fifo = await drain(undefined, [...kinds]);

    // Assert: 優先する種別が先。指定なしは到着順のまま
    expect(rtxFirst.started).toEqual([
      "rtx0",
      "rtx2",
      "media1",
      "media3",
      "padding4",
    ]);
    expect(mediaFirst.started).toEqual([
      "media1",
      "media3",
      "rtx0",
      "rtx2",
      "padding4",
    ]);
    expect(fifo.started).toEqual([
      "rtx0",
      "media1",
      "rtx2",
      "media3",
      "padding4",
    ]);
  });

  test("48 個を超えて待っても、どの種別も捨てない。同じ目的の padding は最後の 1 個だけ残す", async () => {
    // Arrange: 以前の上限 (48 個) を超える列
    const kinds = [
      "media",
      "rtx",
      "padding",
      ...Array.from({ length: 100 }, () => "media" as const),
      "padding",
    ] as ("media" | "rtx" | "padding")[];

    for (const first of ["media", "rtx", undefined] as const) {
      // Act: 104 個を積み、キューが空になるまで流す
      const { dropped, started } = await drain(first, kinds);

      // Assert: 消えるのは、後ろの padding に置き換わった 1 個だけ
      expect(dropped).toEqual(["padding2"]);
      expect(started).toHaveLength(kinds.length - 1);
    }
  });
});

describe("RTCRtpSender retransmissionBudget", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.restoreAllMocks();
  });

  /** 書き込みを種別つきで記録する sender。 */
  async function arrange(
    options: SenderSetupOptions & {
      estimateBps?: number;
      paced?: boolean;
      pacingBps?: number;
    } = {},
  ) {
    const estimator = new FixedEstimator(options.estimateBps ?? 0, options);
    const setup = await prepareConnectedSender(estimator, options);
    const { sender, dtls } = setup;
    cleanups.push(() => sender.stop());
    const writes: WireWrite[] = [];
    const inner = dtls.sendRtp;
    let highestMedia = -1;
    dtls.sendRtp = vi.fn(async (payload: Buffer, header: RtpHeader) => {
      const isRtx =
        header.ssrc === sender.rtxSsrc || header.sequenceNumber <= highestMedia;
      if (!isRtx) highestMedia = header.sequenceNumber;
      writes.push({
        atMs: performance.now(),
        bytes: header.serializeSize + payload.length,
        kind: isRtx ? "rtx" : "media",
        header: { sequenceNumber: header.sequenceNumber, ssrc: header.ssrc },
      });
      return inner(payload, header);
    }) as typeof dtls.sendRtp;
    return { ...setup, estimator, writes };
  }
  const seqs = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => from + i);
  const mediaPacket = (seq: number) =>
    createRtpPacket(seq, seq * 3000, Buffer.alloc(1168, 1));

  test.each([
    { path: "GCC 相当 (600 kbps ペーシング)", paced: true, rtx: true },
    { path: "GCC 相当 (600 kbps ペーシング)", paced: true, rtx: false },
    { path: "lightweight 相当", paced: false, rtx: true },
    { path: "lightweight 相当", paced: false, rtx: false },
  ])(
    "$path・RTX $rtx: 20 個の NACK 直後の新規メディアが待つ再送は、上限があれば容量内、新規優先なら最大 1 個に収まる",
    async ({ paced, rtx }) => {
      const run = async (
        retransmissionBudget?: RetransmissionBudgetOptions,
      ) => {
        // Arrange: 1200 B のメディアを 30 個送ってから、ペーシングを 600 kbps にする
        const { sender, estimator, writes } = await arrange({
          paced,
          rtx,
          estimateBps: 600_000,
          retransmissionBudget,
          retransmissionHistory: { minRetransmitIntervalMs: 80 },
        });
        await sendMediaRange(sender, 0, 30, 1168);
        writes.length = 0;
        estimator.pacingBps = paced ? 600_000 : 0;

        // Act: 別々の 20 個を 1 回で NACK し、直後に新規メディアを 1 個送る
        nack(sender, seqs(5, 20));
        await sender.sendRtp(mediaPacket(30));
        await setTimeout(paced ? 400 : 10);
        const media = writes.findIndex(({ kind }) => kind === "media");
        return {
          sender,
          before: media,
          resent: writes.filter(({ kind }) => kind === "rtx"),
        };
      };

      // Assert: 未指定では従来どおり、20 個すべてが新規メディアより先に出る
      const unlimited = await run();
      expect(unlimited.before).toBe(20);
      expect(unlimited.resent).toHaveLength(20);
      expect(unlimited.sender.getRetransmissionBudgetStats()).toEqual({
        allowedPackets: 0,
        allowedBytes: 0,
        droppedPackets: 0,
        droppedBytes: 0,
        expiredPackets: 0,
        discardedPackets: 0,
        limitBps: undefined,
      });

      // Assert: 推定の 20% = 120 kbps → 容量 7500 B に収まる 6 個だけを許し、残りは捨てる
      const limited = await run({ bitrateRatio: 0.2, priority: "media" });
      expect(limited.resent).toHaveLength(6);
      const bytes = limited.resent.reduce((sum, w) => sum + w.bytes, 0);
      expect(bytes).toBeLessThanOrEqual(7500);
      const stats = limited.sender.getRetransmissionBudgetStats();
      expect(stats).toMatchObject({
        allowedPackets: 6,
        // 計上するのは、実際に書いた RTP ヘッダ + ペイロードと同じバイト数
        allowedBytes: bytes,
        droppedPackets: 14,
        limitBps: 120_000,
      });
      // Assert: ペーシングする経路では、新規メディアより先に出る再送は最大 1 個
      if (paced) expect(limited.before).toBeLessThanOrEqual(1);
      // Assert: 既定 (再送優先) でも、先に出る再送は容量に収まる 6 個まで
      const byDefault = await run({ bitrateRatio: 0.2 });
      expect(byDefault.resent).toHaveLength(6);
      expect(byDefault.before).toBe(6);
      expect(budgetStateOf(limited.sender).outstanding).toBe(0);
    },
  );

  test.each([
    {
      name: "media",
      options: { bitrateRatio: 0.2, priority: "media" as const },
      order: ["media", "media", "rtx", "rtx"],
    },
    {
      name: "retransmission",
      options: { bitrateRatio: 0.2, priority: "retransmission" as const },
      order: ["media", "rtx", "rtx", "media"],
    },
    {
      name: "省略 (既定は retransmission)",
      options: { bitrateRatio: 0.2 },
      order: ["media", "rtx", "rtx", "media"],
    },
    {
      name: "retransmission・割合のみで推定なし (上限が効かない)",
      options: { bitrateRatio: 0.2, priority: "retransmission" as const },
      estimateBps: 0,
      order: ["media", "rtx", "media", "rtx"],
    },
    {
      name: "retransmission・絶対値ありで推定なし",
      options: { maxBitrateBps: 120_000, priority: "retransmission" as const },
      estimateBps: 0,
      order: ["media", "rtx", "rtx", "media"],
    },
    {
      name: "retransmission・上限の指定なし",
      options: { maxPacketAgeMs: 5000, priority: "retransmission" as const },
      order: ["media", "rtx", "media", "rtx"],
    },
  ])(
    "priority $name: ペーシングを待つキューから出る順",
    async ({ options, order, estimateBps = 600_000 }) => {
      // Arrange: 5 個を送ってから 600 kbps でペーシングし、書き込みを 1 個止める
      const { sender, dtls, estimator, writes } = await arrange({
        paced: true,
        estimateBps,
        retransmissionBudget: options,
      });
      await sendMediaRange(sender, 0, 5, 1168);
      writes.length = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const write = dtls.sendRtp;
      dtls.sendRtp = vi.fn(async (...args: Parameters<typeof write>) => {
        await gate;
        return write(...args);
      }) as typeof write;
      estimator.pacingBps = 600_000;

      // Act: 実行中のメディアの後ろに、再送・メディア・再送の順で積んで流す
      const sending = [sender.sendRtp(mediaPacket(5))];
      nack(sender, [1]);
      sending.push(sender.sendRtp(mediaPacket(6)));
      nack(sender, [2]);
      release();
      await Promise.all(sending);
      await vi.waitFor(() => expect(writes).toHaveLength(4), { timeout: 4000 });

      // Assert: 書かれた順が、priority ごとに期待する順と一致する
      expect(writes.map(({ kind }) => kind)).toEqual(order);
    },
  );

  test("予算超過の再送は RTX の番号を使わず、minRetransmitIntervalMs があっても次の NACK で再判定する", async () => {
    // Arrange: 容量 2500 B (1200 B の再送 2 個分)
    const clock = mockMonotonicClock();
    cleanups.push(clock.restore);
    const { sender, writes } = await arrange({
      retransmissionBudget: { maxBitrateBps: 40_000 },
      retransmissionHistory: { minRetransmitIntervalMs: 10_000 },
    });
    await sendMediaRange(sender, 0, 5, 1168);
    writes.length = 0;

    // Act: 4 個を NACK し、容量が戻った後に同じ 4 個を NACK する
    nack(sender, [0, 1, 2, 3]);
    await setTimeout(0);
    clock.advance(500);
    nack(sender, [0, 1, 2, 3]);
    await setTimeout(0);

    // Assert: 1 回目は先頭 2 個、2 回目は断られた 2 個で、RTX の番号は連続する
    expect(writes).toHaveLength(4);
    const [first] = writes;
    expect(writes.map((w) => w.header.sequenceNumber)).toEqual(
      seqs(0, 4).map((i) => (first.header.sequenceNumber + i) & 0xffff),
    );
    expect(sender.getRetransmissionHistoryStats().suppressed).toBe(2);
    expect(sender.getRetransmissionBudgetStats().droppedPackets).toBe(2);
  });

  test("推定の変化・推定器の交換・トランスポート交換で、上限がその時点の推定に従う", async () => {
    // Arrange: 割合と絶対値の両方を指定し、推定は 1 Mbps
    const { sender, estimator } = await arrange({
      estimateBps: 1_000_000,
      retransmissionBudget: { bitrateRatio: 0.1, maxBitrateBps: 300_000 },
    });
    const limit = () => sender.getRetransmissionBudgetStats().limitBps;
    expect(limit()).toBe(100_000);

    // Act / Assert: 推定が変わる
    estimator.set(500_000);
    expect(limit()).toBe(50_000);
    // Act / Assert: 推定が 0 の推定器に交換すると絶対値だけ
    const next = new FixedEstimator(0, {});
    sender.setBandwidthEstimator(next);
    expect(limit()).toBe(300_000);
    // Act / Assert: 以前の推定器は影響せず、新しい推定器の値を使う
    estimator.set(100_000);
    next.set(2_000_000);
    expect(limit()).toBe(200_000);
    // Act / Assert: トランスポート交換で推定器が 0 に戻ると絶対値だけ
    vi.spyOn(next, "reset").mockImplementation(() => {
      next._availableBitrate = 0;
    });
    sender.setDtlsTransport(connectedDtlsTransport().dtls);
    expect(limit()).toBe(300_000);
  });

  test("推定が下がると、キューで待つ再送のうち新しい容量を超える分は書き込まれない", async () => {
    // Arrange: 上限 1 Mbps (容量 62,500 B) で 48 個を予約し、1 Mbps のペーシングで待たせる
    const clock = mockMonotonicClock();
    cleanups.push(clock.restore);
    const { sender, estimator, writes } = await arrange({
      paced: true,
      estimateBps: 1_000_000,
      retransmissionBudget: { bitrateRatio: 1 },
    });
    await sendMediaRange(sender, 0, 48, 1168);
    writes.length = 0;
    estimator.pacingBps = 1_000_000;
    nack(sender, seqs(0, 48));
    expect(sender.getRetransmissionBudgetStats().allowedPackets).toBe(48);

    // Act: 直後に推定が 80 kbps (容量 5000 B) に下がる
    estimator.set(80_000);
    await vi.waitFor(
      () => {
        // ペーシングも止めた時計を見るので、残る 4 個が流れる分だけ少しずつ進める
        clock.advance(10);
        expect(budgetStateOf(sender).outstanding).toBe(0);
      },
      { timeout: 4000 },
    );

    // Assert: 容量に収まる 4 個だけを書き、残りは予算超過に数える
    expect(writes).toHaveLength(4);
    expect(writes.reduce((sum, w) => sum + w.bytes, 0)).toBeLessThanOrEqual(
      5000,
    );
    expect(sender.getRetransmissionBudgetStats()).toMatchObject({
      droppedPackets: 44,
      discardedPackets: 0,
    });
  });

  test("期限切れになった待機中の再送は、次の NACK の時点で予算を返す", async () => {
    // Arrange: 容量 5000 B・期限 100 ms。4 個を予約してペーシングで待たせ、200 ms 経つ
    const clock = mockMonotonicClock();
    cleanups.push(clock.restore);
    const { sender, estimator, writes } = await arrange({
      paced: true,
      retransmissionBudget: { maxBitrateBps: 80_000, maxPacketAgeMs: 100 },
    });
    await sendMediaRange(sender, 0, 4, 1168);
    estimator.pacingBps = 8_000;
    nack(sender, [0, 1, 2, 3]);
    clock.advance(200);
    // 予約済みの再送を待たせたまま、書いたばかりのパケットを履歴に置く
    sender.retransmissionHistory.put(mediaPacket(4), clock.nowMs);
    writes.length = 0;

    // Act: 新しいパケットを NACK し、ペーシングを外す
    nack(sender, [4]);
    const { droppedPackets, expiredPackets } =
      sender.getRetransmissionBudgetStats();
    estimator.pacingBps = 0;
    await vi.waitFor(() => expect(writes).toHaveLength(1), { timeout: 4000 });

    // Assert: 期限切れの 4 個は数えられて予算を返し、新しい 1 個は断られずに書かれる
    expect({ droppedPackets, expiredPackets }).toEqual({
      droppedPackets: 0,
      expiredPackets: 4,
    });
  });

  describe("再交渉で送れなくなった待機中の再送", () => {
    const h264 = renegotiationCases(true).cases.find(
      ({ name }) => name === "H.264 に切替",
    )!.codecs;
    const applyH264 = (sender: RTCRtpSender) =>
      sender.prepareSend({
        codecs: h264,
        // TWCC がないとペーシングを通らず、最初の再送がすぐ書き込み中になる
        headerExtensions: [{ id: 3, uri: RTP_EXTENSION_URI.transportWideCC }],
        muxId: "0",
      });

    test.each([
      { priority: undefined, change: "再交渉" },
      { priority: "media", change: "再交渉" },
      { priority: undefined, change: "rollback" },
      { priority: "media", change: "rollback" },
    ] as const)(
      "$change (priority: $priority) すぐにキューと予算から外れ、新しい形式のメディアと再送を待たせない",
      async ({ priority, change }) => {
        // Arrange: 容量 5000 B、ペーシング 100 kbps (1 個 約 96 ms)。4 個の再送を待たせる
        const { sender, estimator, writes } = await arrange({
          paced: true,
          estimateBps: 600_000,
          retransmissionBudget: { maxBitrateBps: 80_000, priority },
        });
        const baseline = sender.snapshotSendParams();
        if (change === "rollback") applyH264(sender);
        estimator.pacingBps = 50_000_000;
        await sendMediaRange(sender, 0, 4, 1168);
        // ペーサーの余りを捨て、最初の再送から待たせる
        (sender as unknown as { pacer: { reset(): void } }).pacer.reset();
        estimator.pacingBps = 100_000;
        nack(sender, [0, 1, 2, 3]);
        expect(budgetStateOf(sender).outstanding).toBeGreaterThan(4000);
        writes.length = 0;

        // Act: 送信形式を変える
        if (change === "rollback") sender.restoreSendParams(baseline);
        else applyH264(sender);

        // Assert: 同じターンのうちに、キューにも予算にも残らない
        expect(budgetStateOf(sender).outstanding).toBe(0);
        expect(sender.getSendQueueStats().packets).toBe(0);
        expect(sender.getRetransmissionBudgetStats()).toMatchObject({
          discardedPackets: 4,
          droppedPackets: 0,
          expiredPackets: 0,
        });

        // Act: 新しい形式のメディアを送り、すぐに NACK する
        const startedAt = performance.now();
        await sendMediaRange(sender, 4, 1, 1168);
        const waitedMs = performance.now() - startedAt;
        nack(sender, [4]);
        await vi.waitFor(() => expect(writes).toHaveLength(2), {
          timeout: 4000,
        });

        // Assert: 待つのはペーシング待ちだった 1 個が抜けるまで (最長 100 ms) と自分の分だけで、
        // 再送は断られずに書かれる
        expect(waitedMs).toBeLessThan(400);
        expect(writes.map(({ kind }) => kind)).toEqual(["media", "rtx"]);
        expect(sender.getRetransmissionBudgetStats().droppedPackets).toBe(0);
      },
    );
  });

  test("maxPacketAgeMs: 期限を過ぎた再送は NACK 時・キュー待ち後・ペーシング待ち後のどこでも書き込まれない", async () => {
    // Arrange: 期限 100 ms。上限は指定しない (送信順は到着順のまま)
    const { sender, estimator, writes } = await arrange({
      paced: true,
      retransmissionBudget: { maxPacketAgeMs: 100 },
    });
    await sendMediaRange(sender, 0, 3, 1168);
    writes.length = 0;

    // Act: 60 kbps (1200 B に 160 ms) に絞り、期限内に 3 個を NACK する
    estimator.pacingBps = 60_000;
    nack(sender, [0, 1, 2]);
    await setTimeout(400);

    // Assert: 1 個目はペーシング待ちの間、残りはキュー待ちの間に期限が切れ、何も書かれない
    expect(writes).toEqual([]);
    expect(sender.getRetransmissionBudgetStats().expiredPackets).toBe(3);

    // Act: 期限を過ぎてから、ペーシングなしで NACK する
    estimator.pacingBps = 0;
    nack(sender, [0, 1, 2]);
    await setTimeout(10);

    // Assert: NACK 時点で捨てる。履歴のヒットとしては数える
    expect(writes).toEqual([]);
    expect(sender.getRetransmissionBudgetStats()).toMatchObject({
      expiredPackets: 6,
      allowedPackets: 0,
      droppedPackets: 0,
    });
    expect(sender.getRetransmissionHistoryStats().hits).toBe(6);

    // Act / Assert: 期限内なら再送される
    await sender.sendRtp(mediaPacket(3));
    nack(sender, [3]);
    await setTimeout(10);
    expect(writes.map(({ kind }) => kind)).toEqual(["media", "rtx"]);
  });

  describe("送れなかった再送の予約は 1 回だけ返る", () => {
    const failures: {
      name: string;
      paced: boolean;
      /** 失敗させた後に書き込まれる再送の数 (既定 0)。 */
      written?: number;
      fail: (
        setup: Awaited<ReturnType<typeof arrange>>,
      ) => void | Promise<void>;
    }[] = [
      {
        name: "書き込み失敗",
        paced: false,
        fail: ({ dtls }) => {
          dtls.sendRtp = vi.fn().mockRejectedValue(new Error("write failed"));
        },
      },
      {
        name: "size 0 (未書き込み)",
        paced: false,
        fail: ({ dtls }) => {
          dtls.sendRtp = vi.fn().mockResolvedValue(0);
        },
      },
      {
        name: "ソース切替",
        paced: true,
        fail: ({ sender }) =>
          sender.replaceRTP({ sequenceNumber: 9000, timestamp: 0 }),
      },
      {
        name: "再交渉",
        paced: true,
        fail: ({ sender, estimator }) => {
          sender.prepareSend({
            codecs: renegotiationCases(true).cases.find(
              ({ name }) => name === "H.264 に切替",
            )!.codecs,
            headerExtensions: [],
            muxId: "0",
          });
          estimator.pacingBps = 0;
        },
      },
      {
        // ペーシング待ちの 1 個だけが捨てられ、キューの 3 個は新しい推定器で送られる
        name: "推定器の交換",
        paced: true,
        written: 3,
        fail: ({ sender }) =>
          sender.setBandwidthEstimator(new FixedEstimator(0, { paced: true })),
      },
      {
        name: "キューのメモリ保護の上限での破棄",
        paced: true,
        fail: async ({ sender }) => {
          (
            sender as unknown as { outgoing: { maxBytes: number } }
          ).outgoing.maxBytes = 10_000;
          for (let i = 0; i < 60; i++) void sender.sendRtp(mediaPacket(10 + i));
          expect(sender.getSendQueueStats().overflowPackets).toBeGreaterThan(0);
          await setTimeout(0);
          // ペーシング待ちの 1 個はソース切替で放す
          sender.replaceRTP({ sequenceNumber: 9000, timestamp: 0 });
        },
      },
      { name: "停止", paced: true, fail: ({ sender }) => sender.stop() },
    ];

    test.each(failures)("$name", async ({ paced, fail, written = 0 }) => {
      // Arrange: 容量 5000 B。ペーシングする経路では再送を長く待たせる
      const clock = mockMonotonicClock();
      cleanups.push(clock.restore);
      const setup = await arrange({
        paced,
        retransmissionBudget: { maxBitrateBps: 80_000 },
      });
      const { sender, estimator, writes } = setup;
      await sendMediaRange(sender, 0, 5, 1168);
      writes.length = 0;
      if (paced) estimator.pacingBps = 8_000;
      if (!paced) await fail(setup);

      // Act: 4 個を予約させてから失敗させる
      nack(sender, [0, 1, 2, 3]);
      const { outstanding } = budgetStateOf(sender);
      if (paced) await fail(setup);
      await vi.waitFor(
        () => {
          // ペーシング待ちは時計が進まないと解けない。何も書かれないケースは、
          // 残量が容量で頭打ちになるので時計を進めても下の残量は変わらない
          if (paced && written === 0) clock.advance(500);
          expect(budgetStateOf(sender).outstanding).toBe(0);
        },
        { timeout: 4000 },
      );

      // Assert: 書き込みがあるケースは時計を進めていないので、残量は満杯から書き込めた分だけを引いた値に戻る
      expect(outstanding).toBeGreaterThan(4 * 1168);
      const resent = writes.filter(({ kind }) => kind === "rtx");
      expect(resent).toHaveLength(written);
      // Assert: 書けなかった再送は、上限や期限とは別に数える
      expect(sender.getRetransmissionBudgetStats()).toMatchObject({
        discardedPackets: 4 - written,
        droppedPackets: 0,
        expiredPackets: 0,
      });
      expect(budgetStateOf(sender).tokens).toBe(
        5000 - resent.reduce((sum, { bytes }) => sum + bytes, 0),
      );
    });
  });

  describe("minRetransmitIntervalRtt", () => {
    test.each([
      { ms: undefined, rttMs: undefined, interval: 0 },
      { ms: 30, rttMs: undefined, interval: 30 },
      { ms: undefined, rttMs: 100, interval: 100 },
      { ms: 30, rttMs: 100, interval: 100 },
      { ms: 150, rttMs: 100, interval: 150 },
    ])(
      "固定 $ms ms・RTT $rttMs ms (倍率 1): 書き込みから $interval ms の間は再送しない",
      async ({ ms, rttMs, interval }) => {
        // Arrange: RR で RTT を計測させた (またはさせない) sender で、seq 0 を再送する
        const clock = mockMonotonicClock();
        cleanups.push(clock.restore);
        const { sender, writes } = await arrange({
          retransmissionHistory: {
            minRetransmitIntervalMs: ms,
            minRetransmitIntervalRtt: 1,
          },
        });
        await sendMediaRange(sender, 0, 1);
        if (rttMs !== undefined) report(sender, clock.nowMs - rttMs);
        writes.length = 0;
        nack(sender, [0]);
        // 書き込み待ちの間に届いた同じ NACK は、RTT が未計測でも重ねない
        nack(sender, [0]);
        await setTimeout(0);
        expect(writes).toHaveLength(1);

        // Act: 間隔の直前と、ちょうど経過した時点で NACK する
        if (interval > 0) {
          clock.advance(interval - 1);
          nack(sender, [0]);
          await setTimeout(0);
          expect(writes).toHaveLength(1);
          clock.advance(1.01);
        }
        nack(sender, [0]);
        await setTimeout(0);

        // Assert: 経過後だけ再送し、抑制は既存の suppressed に数える
        expect(writes).toHaveLength(2);
        expect(sender.getRetransmissionHistoryStats().suppressed).toBe(
          interval > 0 ? 2 : 1,
        );
      },
    );

    test("トランスポート交換後は、新しい経路で送った SR への RR が届くまで RTT を抑制に使わず、統計は残す", async () => {
      // Arrange: RTT 200 ms を計測した後、別の DTLS トランスポートへ移る
      const clock = mockMonotonicClock(10_000);
      cleanups.push(clock.restore);
      const { sender } = await arrange({
        retransmissionHistory: { minRetransmitIntervalRtt: 1 },
      });
      const { dtls } = connectedDtlsTransport();
      const suppressed = async () => {
        const { suppressed: before } = sender.getRetransmissionHistoryStats();
        nack(sender, [0]);
        await setTimeout(0);
        clock.advance(50);
        nack(sender, [0]);
        await setTimeout(0);
        const { suppressed: after } = sender.getRetransmissionHistoryStats();
        clock.advance(1000);
        return after - before;
      };
      await sendMediaRange(sender, 0, 1);
      const oldReport = buildSenderReportAt(sender, clock.nowMs - 200);
      report(sender, clock.nowMs - 200);
      expect(await suppressed()).toBe(1);

      // Act / Assert: 交換直後は未計測なので、50 ms 後の NACK にも再送する
      sender.setDtlsTransport(dtls);
      expect(await suppressed()).toBe(0);
      // Act / Assert: 旧経路の SR への RR が遅れて届いても使わない
      sender.handleRtcpPacket(
        createReceiverReport({
          ssrc: sender.ssrc,
          lsr: lsrOf(oldReport),
          dlsr: dlsrUnits(2),
        }),
      );
      expect(await suppressed()).toBe(0);
      // Act / Assert: 新しい経路の計測からは使う
      report(sender, clock.nowMs - 100);
      expect(await suppressed()).toBe(1);
      // Assert: getStats の累積値は交換で消えない
      const stats = [...(await sender.getStats()).values()].find(
        (s) => s.type === "remote-inbound-rtp",
      ) as RTCRemoteInboundRtpStreamStats;
      expect(stats.roundTripTimeMeasurements).toBe(3);
    });

    /** `sentAtMs` に送った SR への RR (DLSR 0) を今受け取る。 */
    function report(sender: RTCRtpSender, sentAtMs: number) {
      const sr = buildSenderReportAt(sender, sentAtMs);
      sender.handleRtcpPacket(
        createReceiverReport({ ssrc: sender.ssrc, lsr: lsrOf(sr), dlsr: 0 }),
      );
    }
  });
});

describe("PeerConfig.retransmissionBudget", () => {
  test("既定は {}、指定値は複製され、setConfiguration 後に作る sender から反映される", async () => {
    // Arrange: 予算を指定した PC を作り、元のオブジェクトを書き換える
    const options = { maxBitrateBps: 100_000 };
    const pc = new RTCPeerConnection({ retransmissionBudget: options });
    options.maxBitrateBps = 1;
    const defaultPc = new RTCPeerConnection();
    const limitOf = (sender: RTCRtpSender) =>
      sender.getRetransmissionBudgetStats().limitBps;

    try {
      // Act: 設定変更の前後に transceiver を作る
      const before = pc.addTransceiver("video").sender;
      pc.setConfiguration({ retransmissionBudget: { maxBitrateBps: 200_000 } });
      const after = pc.addTransceiver("video").sender;

      // Assert: 既定は無制限
      expect(defaultPc.config.retransmissionBudget).toEqual({});
      expect(limitOf(defaultPc.addTransceiver("video").sender)).toBeUndefined();
      // Assert: 構築時の値は複製され、既存 sender は setConfiguration で変わらない
      expect(limitOf(before)).toBe(100_000);
      expect(limitOf(after)).toBe(200_000);
    } finally {
      await pc.close();
      await defaultPc.close();
    }
  });
});
