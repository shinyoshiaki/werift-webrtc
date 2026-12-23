import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  RTCRtpHeaderExtensionParameters,
  type RTCRtpSender,
  RTP_EXTENSION_URI,
  type RtpHeader,
} from "../../../src";
import {
  RetransmissionBudget,
  type RetransmissionReservation,
} from "../../../src/media/sender/retransmissionBudget";
import { createRtpPacket, mockMonotonicClock } from "../../fixture";
import {
  budgetStateOf,
  FixedEstimator,
  largestBurst,
} from "../../media/retransmissionBudgetTestUtils";
import {
  nack,
  renegotiationCases,
} from "../../media/retransmissionHistoryTestUtils";
import {
  connectedDtlsTransport,
  prepareConnectedSender,
} from "../../media/twccTestUtils";
import { randomBudgetScript, randomBudgetSenderScript } from "./generator";

/**
 * Retransmission budget property test (`retransmissionBudget.ts` and its use
 * by `RTCRtpSender`), for any input a seed draws (`generator.ts`):
 * - bucket: what is written in any period while a limit applies is at most
 *   `limit × period + burst` (see `LimitedPeriods`), with writes delayed, cancelled or settled twice
 *   and the limit changing; free and reserved bytes together never exceed the
 *   capacity; without a limit nothing is refused; and after enough quiet
 *   time one packet always passes.
 * - sender: the same bound on what a connected sender writes to DTLS (with
 *   and without RTX, FIFO and direct path, failing writes, source switch,
 *   renegotiation, estimator and transport swaps), no write past
 *   `maxPacketAgeMs`, and every reservation returned at the end.
 *
 * CI runs `WERIFT_RETRANSMISSION_BUDGET_SEEDS` (default 20) seeds per
 * property from `WERIFT_RETRANSMISSION_BUDGET_SEED` (default 1);
 * `WERIFT_RETRANSMISSION_BUDGET_STEPS` (default 300) operations per bucket
 * seed (a fifth of them per sender seed). A failing title prints the replay
 * environment. Deterministic (mocked clock), so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_RETRANSMISSION_BUDGET",
  { seeds: 20, steps: 300 },
);

/** 仕様の表どおりの上限 (bps)。undefined は無制限。 */
const limitOf = (
  options: { bitrateRatio?: number; maxBitrateBps?: number },
  estimate: number,
) => {
  const limits = [
    ...(options.bitrateRatio !== undefined && estimate > 0
      ? [estimate * options.bitrateRatio]
      : []),
    ...(options.maxBitrateBps !== undefined ? [options.maxBitrateBps] : []),
  ];
  return limits.length > 0 ? Math.min(...limits) : undefined;
};
const capacityOf = (limitBps: number) => limitBps / 16;

/**
 * 上限が効いている一続きの期間ごとに、書き込みと「上限の積分」を集める。
 * 許されるバーストは次のとおり。
 * - 上限が一定: 容量と最大の 1 パケットの大きい方。
 * - 上限が途中で変わった: 最大の容量。容量より大きい 1 パケットは、下がった
 *   後の小さい容量が満杯なら通るので、それが加わる。
 * - 無制限の間に許した再送が期間の開始時に書き込み待ちなら、その分までは出る。
 */
class LimitedPeriods {
  private period?: {
    writes: { atMs: number; bytes: number }[];
    allowedBytes: number;
    carried: number;
    capacities: number[];
  };
  private limit?: number;
  private lastMs: number;
  constructor(nowMs: number) {
    this.lastMs = nowMs;
  }

  /** `nowMs` から上限が `limit` になる。`outstanding` は書き込み待ちの byte 数。 */
  setLimit(limit: number | undefined, outstanding: number, nowMs: number) {
    this.advance(nowMs);
    this.limit = limit;
    if (limit === undefined) {
      this.check();
      this.period = undefined;
      return;
    }
    this.period ??= {
      writes: [],
      allowedBytes: 0,
      carried: outstanding,
      capacities: [],
    };
    this.period.capacities.push(capacityOf(limit));
  }

  write(bytes: number, nowMs: number) {
    this.advance(nowMs);
    if (!this.period) return;
    // atMs には時刻の代わりに、その時点までに上限が許した byte 数を入れる
    this.period.writes.push({ atMs: this.period.allowedBytes, bytes });
  }

  /** Assert: どの区間の書き込みも「上限 × 期間 + バースト」以内。 */
  check() {
    if (!this.period) return;
    const { writes, carried, capacities } = this.period;
    const highest = Math.max(...capacities);
    const lowest = Math.min(...capacities);
    const largest = Math.max(0, ...writes.map(({ bytes }) => bytes));
    const burst =
      highest === lowest
        ? Math.max(highest, largest, carried)
        : Math.max(highest, carried) + (largest > lowest ? largest : 0);
    expect(largestBurst(writes, (allowed) => allowed)).toBeLessThanOrEqual(
      burst + 1e-3,
    );
  }

  private advance(nowMs: number) {
    if (this.period && this.limit !== undefined) {
      this.period.allowedBytes += ((nowMs - this.lastMs) / 8000) * this.limit;
    }
    this.lastMs = nowMs;
  }
}

describe("retransmission budget property", propertyOptions(), () => {
  const bucketCoverage = {
    written: 0,
    cancelled: 0,
    settledAgain: 0,
    refused: 0,
    unlimited: 0,
    largerThanCapacity: 0,
    limitLowered: 0,
    limitRaised: 0,
    limitLost: 0,
  };

  test.each(cases)(
    title(
      "bucket: どの期間に書いた量も「上限 × 期間 + 容量」以内で、返却は 1 回だけ・容量まで、静かな時間の後は必ず 1 個通る",
    ),
    ({ seed }) => {
      // Arrange: ランダムな上限と、NACK・書き込み成否・推定の変化・時間経過の列
      const script = randomBudgetScript(seededRandom(seed), steps);
      const budget = new RetransmissionBudget(script.options);
      const state = budget as unknown as {
        tokens: number;
        outstanding: number;
      };
      let now = 1000;
      let estimate = script.estimate;
      let limit = limitOf(script.options, estimate);
      const pending: RetransmissionReservation[] = [];
      const settled: RetransmissionReservation[] = [];
      const outstanding = () => pending.reduce((t, r) => t + r.bytes, 0);
      const periods = new LimitedPeriods(now);
      budget.update(estimate, now);
      periods.setLimit(limit, 0, now);

      for (const step of script.steps) {
        now += step.advanceMs;
        if (step.type === "nack") {
          for (const bytes of step.bytes) {
            // Act: 再送 1 個を予約する
            const reservation = budget.reserve(bytes, estimate, now);
            if (limit === undefined) {
              // Assert: 上限がなければ断らない
              expect(reservation).toBeDefined();
              bucketCoverage.unlimited++;
            } else if (!reservation) {
              bucketCoverage.refused++;
            } else if (bytes > capacityOf(limit)) {
              bucketCoverage.largerThanCapacity++;
            }
            if (reservation) pending.push(reservation);
          }
        } else if (step.type === "settle") {
          if (step.again && settled.length > 0) {
            // Act: 決着済みの予約をもう一度決着させる / Assert: 予約中の量は変わらない
            const reservation = settled[step.pick % settled.length];
            const before = state.outstanding;
            budget.settle(reservation, step.written, now);
            expect(state.outstanding).toBe(before);
            bucketCoverage.settledAgain++;
          } else if (pending.length > 0) {
            // Act: 予約のどれかを書き込む、または取り消す
            const [reservation] = pending.splice(step.pick % pending.length, 1);
            if (step.written) periods.write(reservation.bytes, now);
            budget.settle(reservation, step.written, now);
            settled.push(reservation);
            bucketCoverage[step.written ? "written" : "cancelled"]++;
          }
        } else if (step.type === "estimate") {
          // Act: 推定が変わる (0 は推定器・トランスポートの交換)
          estimate = step.bps;
          budget.update(estimate, now);
          const next = limitOf(script.options, estimate);
          if (limit !== undefined) {
            if (next === undefined) bucketCoverage.limitLost++;
            else if (next < limit) bucketCoverage.limitLowered++;
            else if (next > limit) bucketCoverage.limitRaised++;
          }
          limit = next;
          periods.setLimit(limit, outstanding(), now);
        }

        // Assert: 予約中の量は参照と一致し、空き + 予約中は容量を超えない
        expect(state.outstanding).toBe(outstanding());
        expect(budget.getStats(estimate).limitBps).toBe(limit);
        if (limit !== undefined) {
          expect(state.tokens + state.outstanding).toBeLessThanOrEqual(
            capacityOf(limit) + 1e-6,
          );
        }
      }
      periods.check();

      // Act: 予約をすべて決着させ、負債 (高い上限で予約した分を含む) と容量が戻る時間だけ静かにする
      for (const reservation of pending) budget.settle(reservation, false, now);
      if (limit !== undefined) {
        now += ((capacityOf(limit) - state.tokens) / limit) * 8000 * 1.001 + 1;
      }
      // Assert: どんなに低い上限でも 1 パケットは通る
      expect(budget.reserve(1500, estimate, now)).toBeDefined();
    },
  );

  test.skipIf(seedSelected)(
    "bucket coverage: 書き込み・取消・二重の決着・拒否・無制限・容量より大きい 1 個・上限の低下/上昇/消失を踏む",
    () => {
      // Assert: 各分岐をどれかの seed が通っている
      for (const [name, count] of Object.entries(bucketCoverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );

  const senderCoverage = {
    rtxWritten: 0,
    sameSsrcWritten: 0,
    pacedWritten: 0,
    directWritten: 0,
    unlimitedWritten: 0,
    refused: 0,
    expired: 0,
    failedWrite: 0,
    droppedBeforeWrite: 0,
  };
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });
  /** 送信経路の await (マイクロタスク) をすべて進める。 */
  const settle = async () => {
    for (let i = 0; i < 3; i++) await setImmediate();
  };

  test.each(cases)(
    title(
      "sender: DTLS に書き込んだ再送はどの期間も「上限 × 期間 + 容量」以内で、期限切れは書かれず、最後に予約は残らない",
    ),
    async ({ seed }) => {
      // Arrange: ランダムな上限・経路の sender と、送信・NACK・書き込みの保留/失敗・交換・時間経過の列
      const script = randomBudgetSenderScript(
        seededRandom(seed),
        Math.ceil(steps / 5),
      );
      const clock = mockMonotonicClock(1000);
      cleanups.push(clock.restore);
      const renegotiation = renegotiationCases(script.rtx);
      const formats = [
        renegotiation.base,
        renegotiation.cases.find((c) => c.name === "H.264 に切替")!.codecs,
      ];
      let format = 0;
      let paced = script.paced;
      let estimator = new FixedEstimator(script.estimate, { paced });
      const { sender, dtls } = await prepareConnectedSender(estimator, {
        codecs: formats[0],
        retransmissionBudget: script.limits,
        retransmissionHistory: {
          minRetransmitIntervalMs: script.minRetransmitIntervalMs,
        },
      });
      cleanups.push(() => sender.stop());

      const state = budgetStateOf(sender);
      const limit = () => limitOf(script.limits, estimator.availableBitrate);
      const periods = new LimitedPeriods(clock.nowMs);
      const syncLimit = () =>
        periods.setLimit(limit(), state.outstanding, clock.nowMs);
      syncLimit();
      // 書き込み済みメディア: (payload の通し番号) → 最初の送信時刻
      const firstSentAt = new Map<number, number>();
      const sentSeqs: number[] = [];
      let handedToDtls = 0;
      let release: ((size: number | Error) => void) | undefined;
      let gate: Promise<number | Error> | undefined;
      const install = (transport: typeof dtls) => {
        transport.sendRtp = vi.fn(
          async (payload: Buffer, header: RtpHeader) => {
            const isRtx = header.ssrc === sender.rtxSsrc;
            const tag = payload.readUInt32BE(isRtx ? 2 : 0);
            const bytes = header.serializeSize + payload.length;
            const sentAt = firstSentAt.get(tag);
            if (sentAt === undefined) {
              firstSentAt.set(tag, clock.nowMs);
              sentSeqs.push(header.sequenceNumber);
            } else {
              handedToDtls++;
              // Assert: 期限を過ぎた再送は書かれない
              expect(clock.nowMs - sentAt).toBeLessThanOrEqual(
                script.limits.maxPacketAgeMs ?? Infinity,
              );
              senderCoverage[isRtx ? "rtxWritten" : "sameSsrcWritten"]++;
              senderCoverage[paced ? "pacedWritten" : "directWritten"]++;
              if (limit() === undefined) senderCoverage.unlimitedWritten++;
            }
            const outcome = gate ? await gate : bytes;
            if (outcome instanceof Error) throw outcome;
            // 失敗・未書き込み (size 0) の再送は回線に出ていないので数えない
            if (sentAt !== undefined && outcome > 0) {
              periods.write(bytes, clock.nowMs);
            }
            return Math.min(outcome, bytes);
          },
        ) as typeof transport.sendRtp;
      };
      install(dtls);
      const open = (outcome: number | Error) => {
        if (outcome !== Infinity && release) senderCoverage.failedWrite++;
        release?.(outcome);
        release = undefined;
        gate = undefined;
      };

      let inputSeq = 0;
      let tag = 0;
      for (const step of script.steps) {
        if (step.type === "send") {
          // Act: 通し番号つきのメディアを送る (書き込みは保留中かもしれない)
          for (let i = 0; i < step.count; i++) {
            const payload = Buffer.alloc(step.payloadBytes);
            payload.writeUInt32BE(tag++, 0);
            sender
              .sendRtp(
                createRtpPacket(inputSeq & 0xffff, inputSeq * 3000, payload),
              )
              .catch(() => {});
            inputSeq++;
          }
        } else if (step.type === "nack") {
          // Act: 送信済みメディアをまとめて NACK する
          const lost = step.backs.flatMap(
            (back) => sentSeqs[sentSeqs.length - 1 - back] ?? [],
          );
          if (lost.length > 0) nack(sender, lost);
        } else if (step.type === "hold") {
          gate ??= new Promise((resolve) => {
            release = resolve;
          });
        } else if (step.type === "release") {
          // Act: 保留した書き込みを成功・失敗・未書き込みのどれかで終える
          open(
            step.outcome === "written"
              ? Infinity
              : step.outcome === "failed"
                ? new Error("write failed")
                : 0,
          );
        } else if (step.type === "estimate") {
          estimator.set(step.bps);
        } else if (step.type === "swapEstimator") {
          paced = step.paced;
          estimator = new FixedEstimator(step.bps, { paced });
          sender.setBandwidthEstimator(estimator);
        } else if (step.type === "swapTransport") {
          const next = connectedDtlsTransport().dtls;
          install(next);
          sender.setDtlsTransport(next);
        } else if (step.type === "switch") {
          inputSeq = step.seq;
          sender.replaceRTP({ sequenceNumber: step.seq, timestamp: 0 });
        } else if (step.type === "renegotiate") {
          format = 1 - format;
          sender.prepareSend({
            codecs: formats[format],
            headerExtensions: [
              new RTCRtpHeaderExtensionParameters({
                id: 3,
                uri: RTP_EXTENSION_URI.transportWideCC,
              }),
            ],
            muxId: "0",
          });
        } else {
          clock.advance(step.ms);
        }
        syncLimit();
        await settle();
        // Assert: 統計の上限は、常に今の推定器から表どおりに決まる
        expect(sender.getRetransmissionBudgetStats().limitBps).toBe(limit());
        if (limit() !== undefined) {
          expect(state.tokens + state.outstanding).toBeLessThanOrEqual(
            capacityOf(limit()!) + 1e-6,
          );
        }
      }

      // Act: 保留中の書き込みを終え、キューを空にする
      open(Infinity);
      await vi.waitFor(() => expect(state.outstanding).toBe(0));

      // Assert: 許可した再送は、DTLS に渡ったか、期限切れ・破棄で返された
      periods.check();
      const stats = sender.getRetransmissionBudgetStats();
      expect(stats.allowedPackets).toBeGreaterThanOrEqual(handedToDtls);
      senderCoverage.droppedBeforeWrite += stats.allowedPackets - handedToDtls;
      senderCoverage.refused += stats.droppedPackets;
      senderCoverage.expired += stats.expiredPackets;
      expectStopReturnsAll(sender);
    },
  );

  function expectStopReturnsAll(sender: RTCRtpSender) {
    sender.stop();
    expect(budgetStateOf(sender).outstanding).toBe(0);
  }

  test.skipIf(seedSelected)(
    "sender coverage: RTX あり・なし、キュー経路・直接経路、無制限の期間、拒否・期限切れ・書き込み失敗・書き込み前の破棄を踏む",
    () => {
      // Assert: 各分岐をどれかの seed が通っている
      for (const [name, count] of Object.entries(senderCoverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );
});
