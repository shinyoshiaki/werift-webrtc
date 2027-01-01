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
  burstCapacityOf,
  FixedEstimator,
  type LimitedWrite,
  largestBudgetExcess,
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
 * 送信キュー・ペーシングの時計と sleep を、`performance.now()` の仮想時計に載せる。
 * `advance` が進めた分だけ sleep が明ける。
 */
const sleeps = vi.hoisted(() => new Set<{ atMs: number; wake: () => void }>());
vi.mock("../../../src/utils", async (original) => ({
  ...(await original<object>()),
  milliTime: () => performance.now(),
}));
vi.mock("timers/promises", async (original) => ({
  ...(await original<object>()),
  setTimeout: (
    ms: number,
    value: unknown,
    { signal }: { signal?: AbortSignal } = {},
  ) =>
    new Promise((resolve, reject) => {
      const abort = () => {
        sleeps.delete(sleep);
        reject(signal!.reason);
      };
      const sleep = {
        atMs: performance.now() + ms,
        wake: () => {
          sleeps.delete(sleep);
          signal?.removeEventListener("abort", abort);
          resolve(value);
        },
      };
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", abort, { once: true });
      sleeps.add(sleep);
    }),
}));

/**
 * Retransmission budget property test (`retransmissionBudget.ts` and its use
 * by `RTCRtpSender`), for any input a seed draws (`generator.ts`):
 * - bucket: what is written in any period while a limit applies is at most
 *   `limit × period + burst` of the period's start (see `LimitedPeriods`),
 *   with writes delayed, in flight, cancelled or settled twice and the limit
 *   changing (a revoked reservation is never written); free and reserved
 *   bytes together never exceed the capacity; without a limit nothing is
 *   refused; and after enough quiet time one packet always passes.
 * - sender: the same bound on what a connected sender writes to DTLS (with
 *   and without RTX, FIFO and direct path, failing writes, source switch,
 *   renegotiation, estimator and transport swaps), no write past
 *   `maxPacketAgeMs`, no refusal while an expired packet holds budget, every
 *   retransmission counted once (written, expired, dropped, discarded or
 *   still waiting), and every reservation returned at the end. The send
 *   queue, pacing and expiry share one virtual clock.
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
/**
 * 上限が効いている一続きの期間ごとに、書き込みと「上限の積分」を集め、
 * `largestBudgetExcess` で判定する。失敗した書き込みは `bytes` を 0 にする。
 */
class LimitedPeriods {
  private writes?: LimitedWrite[];
  private allowedBytes = 0;
  private limit?: number;
  private lastMs: number;
  constructor(nowMs: number) {
    this.lastMs = nowMs;
  }

  /** `nowMs` から上限が `limit` になる。 */
  setLimit(limit: number | undefined, nowMs: number) {
    this.advance(nowMs);
    if (limit === this.limit) return;
    this.limit = limit;
    if (limit === undefined) {
      this.check();
      this.writes = undefined;
      return;
    }
    this.writes ??= [];
    // 変更の時点も、数え始めと「途中の最小の容量」の候補にする
    this.push(0, limit);
  }

  /** 送信側がトランスポートに渡した時点で呼ぶ。 */
  write(bytes: number, nowMs: number): LimitedWrite | undefined {
    this.advance(nowMs);
    return this.limit === undefined ? undefined : this.push(bytes, this.limit);
  }

  /** Assert: どの区間の書き込みも「上限 × 期間 + 区間の始めの容量」以内。 */
  check() {
    expect(largestBudgetExcess(this.writes ?? [])).toBeLessThanOrEqual(1e-3);
  }

  private push(bytes: number, limit: number) {
    const write = {
      allowed: this.allowedBytes,
      bytes,
      capacity: burstCapacityOf(limit),
    };
    this.writes!.push(write);
    return write;
  }

  private advance(nowMs: number) {
    if (this.limit !== undefined) {
      this.allowedBytes += ((nowMs - this.lastMs) / 8000) * this.limit;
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
    revoked: 0,
    writtenLate: 0,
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
      let pending: { r: RetransmissionReservation; write?: LimitedWrite }[] =
        [];
      const settled: RetransmissionReservation[] = [];
      const outstanding = () => pending.reduce((t, { r }) => t + r.bytes, 0);
      const periods = new LimitedPeriods(now);
      budget.update(estimate, now);
      periods.setLimit(limit, now);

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
            } else if (bytes > burstCapacityOf(limit)) {
              bucketCoverage.largerThanCapacity++;
            }
            if (reservation) pending.push({ r: reservation });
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
            const index = step.pick % pending.length;
            const item = pending[index];
            if (!item.write && step.written) {
              budget.startWrite(item.r);
              item.write = periods.write(item.r.bytes, now) ?? {
                allowed: 0,
                bytes: item.r.bytes,
                capacity: 0,
              };
              // トランスポートに渡しただけで、完了は後の step に任せる
              if (step.inFlight) continue;
            } else if (item.write) {
              bucketCoverage.writtenLate++;
              if (!step.written) item.write.bytes = 0;
            }
            pending.splice(index, 1);
            budget.settle(item.r, step.written, now);
            settled.push(item.r);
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
          periods.setLimit(limit, now);
          // Assert: 取り消されるのは、上限が下がった (または付いた) ときの、渡す前の再送だけ
          const revoked = pending.filter(({ r }) => r.revoked);
          expect(revoked.every(({ write }) => !write)).toBe(true);
          bucketCoverage.revoked += revoked.length;
          pending = pending.filter(({ r }) => !r.revoked);
        }

        // Assert: 予約中の量は参照と一致し、空き + 予約中は容量を超えない
        expect(state.outstanding).toBe(outstanding());
        expect(budget.getStats(estimate).limitBps).toBe(limit);
        if (limit !== undefined) {
          expect(state.tokens + state.outstanding).toBeLessThanOrEqual(
            burstCapacityOf(limit) + 1e-6,
          );
        }
      }
      periods.check();

      // Act: 予約をすべて決着させ、負債 (高い上限で予約した分を含む) と容量が戻る時間だけ静かにする
      for (const { r } of pending) budget.settle(r, false, now);
      if (limit !== undefined) {
        now +=
          ((burstCapacityOf(limit) - state.tokens) / limit) * 8000 * 1.001 + 1;
      }
      // Assert: どんなに低い上限でも 1 パケットは通る
      expect(budget.reserve(1500, estimate, now)).toBeDefined();
    },
  );

  test.skipIf(seedSelected)(
    "bucket coverage: 書き込み・取消・二重の決着・拒否・無制限・容量より大きい 1 個・上限の低下/上昇/消失・取り消し・遅れた書き込みを踏む",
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
    discarded: 0,
    revoked: 0,
    stalledOver500Ms: 0,
    nackWhileExpiredWaits: 0,
    renegotiatedWhileWaiting: 0,
    rolledBackWhileWaiting: 0,
  };
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    sleeps.clear();
  });
  /** 送信経路の await (マイクロタスク) をすべて進める。 */
  const settle = async () => {
    for (let i = 0; i < 3; i++) await setImmediate();
  };
  /** 仮想時計を `ms` 進め、途中で明ける sleep を時刻順に起こす。 */
  const advance = async (
    clock: ReturnType<typeof mockMonotonicClock>,
    ms: number,
  ) => {
    const until = clock.nowMs + ms;
    for (;;) {
      const next = [...sleeps].sort((a, b) => a.atMs - b.atMs)[0];
      if (!next || next.atMs > until) break;
      clock.set(Math.max(clock.nowMs, next.atMs));
      next.wake();
      await settle();
    }
    clock.set(until);
  };

  test.each(cases)(
    title(
      "sender: DTLS に書き込んだ再送はどの期間も「上限 × 期間 + 容量」以内で、期限切れは書かれず予算も占めず、各再送は 1 回だけ数えられ、最後に予約は残らない",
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
      let baseline: ReturnType<RTCRtpSender["snapshotSendParams"]> | undefined;
      const waitingRtx = () => {
        const internal = sender as unknown as {
          waitingRetransmissions: Set<unknown>;
          outgoing: { queue: { kind: string }[] };
        };
        return {
          tracked: internal.waitingRetransmissions.size,
          queued: internal.outgoing.queue.filter(({ kind }) => kind === "rtx")
            .length,
          reserved: state.waiting.length,
        };
      };
      let paced = script.paced;
      let estimator = new FixedEstimator(script.estimate, {
        paced,
        pacingBps: paced ? script.pacingBps : 0,
      });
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
      const syncLimit = () => periods.setLimit(limit(), clock.nowMs);
      syncLimit();

      // 予約ごとの最初の送信時刻。断られた時点で、期限切れが予算を占めていないことを見る
      const { retransmissionHistory: history } = sender;
      const maxAge = script.limits.maxPacketAgeMs ?? Infinity;
      const reservedSentAt = new Map<RetransmissionReservation, number>();
      let lastSentAt = 0;
      const sentAtOf = history.sentAtOf.bind(history);
      vi.spyOn(history, "sentAtOf").mockImplementation((packet) => {
        lastSentAt = sentAtOf(packet)!;
        return lastSentAt;
      });
      const budget = state as unknown as RetransmissionBudget;
      const reserve = budget.reserve.bind(budget);
      vi.spyOn(budget, "reserve").mockImplementation((...args) => {
        const reservation = reserve(...args);
        if (reservation) reservedSentAt.set(reservation, lastSentAt);
        else {
          senderCoverage.refused++;
          for (const waiting of state.waiting) {
            // Assert: 断ったとき、待機中の予約はどれも期限内
            expect(
              clock.nowMs - reservedSentAt.get(waiting)!,
            ).toBeLessThanOrEqual(maxAge);
          }
        }
        return reservation;
      });
      // 書き込み済みメディア: (payload の通し番号) → 最初の送信時刻
      const firstSentAt = new Map<number, number>();
      const sentSeqs: number[] = [];
      let written = 0;
      let inFlight = 0;
      /** 履歴が返した再送は、書き込み・期限切れ・予算・その他の破棄・待機中のどれか 1 つ。 */
      const expectEachCountedOnce = () => {
        const stats = sender.getRetransmissionBudgetStats();
        const waiting = (
          sender as unknown as { waitingRetransmissions: Set<unknown> }
        ).waitingRetransmissions.size;
        expect(
          written +
            inFlight +
            waiting +
            stats.expiredPackets +
            stats.droppedPackets +
            stats.discardedPackets,
        ).toBe(history.getStats().hits);
      };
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
              inFlight++;
              // Assert: 期限を過ぎた再送は書かれない
              expect(clock.nowMs - sentAt).toBeLessThanOrEqual(maxAge);
              senderCoverage[isRtx ? "rtxWritten" : "sameSsrcWritten"]++;
              senderCoverage[paced ? "pacedWritten" : "directWritten"]++;
              if (limit() === undefined) senderCoverage.unlimitedWritten++;
            }
            const write =
              sentAt === undefined
                ? undefined
                : periods.write(bytes, clock.nowMs);
            const outcome = gate ? await gate : bytes;
            const failed = outcome instanceof Error || outcome <= 0;
            if (sentAt !== undefined) {
              inFlight--;
              if (!failed) written++;
              // 失敗・未書き込み (size 0) の再送は回線に出ていないので数えない
              else if (write) write.bytes = 0;
            }
            if (outcome instanceof Error) throw outcome;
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
          if (
            state.waiting.some(
              (r) => clock.nowMs - reservedSentAt.get(r)! > maxAge,
            )
          ) {
            senderCoverage.nackWhileExpiredWaits++;
          }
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
          estimator = new FixedEstimator(step.bps, {
            paced,
            pacingBps: paced ? step.pacingBps : 0,
          });
          sender.setBandwidthEstimator(estimator);
        } else if (step.type === "swapTransport") {
          const next = connectedDtlsTransport().dtls;
          install(next);
          sender.setDtlsTransport(next);
        } else if (step.type === "switch") {
          inputSeq = step.seq;
          sender.replaceRTP({ sequenceNumber: step.seq, timestamp: 0 });
        } else if (step.type === "renegotiate") {
          if (waitingRtx().tracked > 0) {
            senderCoverage.renegotiatedWhileWaiting++;
          }
          baseline = sender.snapshotSendParams();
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
          // Assert: 旧形式の再送は書けないので、キューにも予算にもすぐ残らない
          expect(waitingRtx()).toEqual({ tracked: 0, queued: 0, reserved: 0 });
        } else if (step.type === "rollback") {
          if (!baseline) continue;
          if (waitingRtx().tracked > 0) senderCoverage.rolledBackWhileWaiting++;
          // Act: 直前の再交渉を取り消す
          sender.restoreSendParams(baseline);
          baseline = undefined;
          format = 1 - format;
          // Assert: 取り消した形式の再送も残らない
          expect(waitingRtx()).toEqual({ tracked: 0, queued: 0, reserved: 0 });
        } else {
          await advance(clock, step.ms);
          const oldest = (
            sender as unknown as {
              outgoing: { queue: { enqueuedAtMs: number }[] };
            }
          ).outgoing.queue[0];
          if (oldest && clock.nowMs - oldest.enqueuedAtMs > 500) {
            senderCoverage.stalledOver500Ms++;
          }
        }
        syncLimit();
        await settle();
        expectEachCountedOnce();
        // Assert: 統計の上限は、常に今の推定器から表どおりに決まる
        expect(sender.getRetransmissionBudgetStats().limitBps).toBe(limit());
        if (limit() !== undefined) {
          expect(state.tokens + state.outstanding).toBeLessThanOrEqual(
            burstCapacityOf(limit()!) + 1e-6,
          );
        }
      }

      // Act: 保留中の書き込みを終え、キューを空にする
      open(Infinity);
      for (let i = 0; i < 1000 && state.outstanding > 0; i++) {
        await advance(clock, 100);
        await settle();
      }

      // Assert: 予約は残らず、すべての再送が数えられ、どの期間も上限以内
      expect(state.outstanding).toBe(0);
      expectEachCountedOnce();
      periods.check();
      const stats = sender.getRetransmissionBudgetStats();
      senderCoverage.expired += stats.expiredPackets;
      senderCoverage.discarded += stats.discardedPackets;
      senderCoverage.revoked += [...reservedSentAt.keys()].filter(
        ({ revoked }) => revoked,
      ).length;
      expectStopReturnsAll(sender);
    },
  );

  function expectStopReturnsAll(sender: RTCRtpSender) {
    sender.stop();
    expect(budgetStateOf(sender).outstanding).toBe(0);
  }

  test.skipIf(seedSelected)(
    "sender coverage: RTX あり・なし、キュー経路・直接経路、無制限の期間、拒否・期限切れ・書き込み失敗・破棄・取り消し・500 ms 超の滞留・期限切れが待つ間の NACK・再送が待つ間の再交渉と rollback を踏む",
    () => {
      // Assert: 各分岐をどれかの seed が通っている
      for (const [name, count] of Object.entries(senderCoverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );
});
