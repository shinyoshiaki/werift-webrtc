import { afterEach, describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { SCTP, SCTP_STATE } from "../../../src";
import { DataChunk, ForwardTsnChunk, parsePacket } from "../../../src/chunk";
import {
  buildSack,
  createHoldableTransport,
  findFlightSizeViolation,
  fireT3,
  internalsOf,
  receiveSack,
  sentQueueOf,
  settle,
  tsnBefore,
} from "../../utils";

/**
 * Retransmission allowance property (RFC 9260 §7.2.4): for random bursts
 * over a path that loses and reorders packets, with lower-layer sends held
 * and released, T3-rtx expiry and lifetimes running out,
 *
 * - DATA is resent while cwnd is full only as the Fast Retransmit of the
 *   SACK that entered fast recovery: a chunk that SACK left waiting, and one
 *   chunk per entry;
 * - the allowance for it never outlives the last chunk waiting to be resent
 *   (sent, acknowledged or abandoned meanwhile);
 * - once the losses stop, everything is acknowledged.
 *
 * CI runs `WERIFT_SCTP_RETRANSMIT_ALLOWANCE_SEEDS` (default 100) seeds from
 * `WERIFT_SCTP_RETRANSMIT_ALLOWANCE_SEED` (default 1),
 * `WERIFT_SCTP_RETRANSMIT_ALLOWANCE_STEPS` (default 40) operations each. A
 * failing title prints the replay environment.
 */
describe("SCTP Fast Retransmit allowance (property)", propertyOptions(), () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_SCTP_RETRANSMIT_ALLOWANCE",
    { seeds: 100, steps: 40 },
  );
  const coverage = {
    recoveries: 0,
    overCwnd: 0,
    ackedBeforeResent: 0,
    t3: 0,
    abandoned: 0,
  };

  test.each(cases)(
    title("is used once, by the chunk it was given for, and never lingers"),
    async ({ seed }) => {
      // Arrange: 送信を保留できる transport の確立済み SCTP と、受信側の模型
      vi.useFakeTimers({
        toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
      });
      const random = seededRandom(seed);
      const wire = createHoldableTransport();
      const sctp = SCTP.client(wire.transport, 5000);
      sctp.setRemotePort(5001);
      const internal = internalsOf(sctp);
      internal.associationState = SCTP_STATE.ESTABLISHED;
      internal.peerAdvertisedRwnd = 1024 * 1024;
      sctp.remotePartialReliability = true;
      let label = "start";
      const at = (claim: string) => `${replay(seed)} ${label}: ${claim}`;
      const violations: string[] = [];

      // fast recovery に入った SACK が再送待ちにしたチャンクと、許可の使用回数
      let allowed = new Set<DataChunk>();
      let used = 0;
      let exit: number | undefined;
      sctp.onSackReceived = () => {
        if (
          internal.fastRecoveryExit !== undefined &&
          internal.fastRecoveryExit !== exit
        ) {
          coverage.recoveries++;
          allowed = new Set(sentQueueOf(sctp).filter((c) => c.retransmit));
          used = 0;
        }
        exit = internal.fastRecoveryExit;
      };
      const increase = internal.flightSizeIncrease.bind(internal);
      internal.flightSizeIncrease = (chunk: DataChunk) => {
        if (chunk.retransmit && internal.flightSize >= internal.cwnd) {
          coverage.overCwnd++;
          used++;
          if (!allowed.has(chunk)) {
            violations.push(at(`tsn ${chunk.tsn} resent over cwnd`));
          }
          if (used > 1) violations.push(at(`${used} chunks resent over cwnd`));
        }
        return increase(chunk);
      };

      let cumulative = tsnBefore(internal.localTsn);
      const have = new Set<number>();
      let taken = 0;
      const inTransit: Buffer[] = [];
      const collect = () => {
        inTransit.push(...wire.sent.slice(taken));
        taken = wire.sent.length;
      };
      const offset = (tsn: number) => (tsn - cumulative) >>> 0;
      /** 1 パケットを受信側に渡し、その状態の SACK を返させる。 */
      const deliver = (packet: Buffer) => {
        for (const chunk of parsePacket(packet)[3]) {
          if (chunk instanceof DataChunk && offset(chunk.tsn) < 0x80000000) {
            have.add(chunk.tsn);
          } else if (
            chunk instanceof ForwardTsnChunk &&
            offset(chunk.cumulativeTsn) < 0x80000000
          ) {
            cumulative = chunk.cumulativeTsn;
          }
        }
        while (have.has((cumulative + 1) >>> 0)) {
          cumulative = (cumulative + 1) >>> 0;
        }
        const ahead = [...have]
          .map(offset)
          .filter((n) => n > 0 && n < 0x80000000)
          .sort((a, b) => a - b);
        const gaps: [number, number][] = [];
        for (const n of ahead) {
          const last = gaps[gaps.length - 1];
          if (last && last[1] + 1 === n) last[1] = n;
          else gaps.push([n, n]);
        }
        const waiting = sentQueueOf(sctp).filter((c) => c.retransmit);
        // 送信の保留中は transmit が終わらないので待たない
        void receiveSack(sctp, buildSack(cumulative, gaps));
        if (waiting.some((c) => c.acked)) coverage.ackedBeforeResent++;
      };
      const check = () => {
        // Assert: 許可は、割り当てられたチャンクの 1 回の再送にだけ使われる
        expect(violations, at("over cwnd")).toEqual([]);
        // Assert: 再送待ちがなくなれば、許可も残っていない
        if (internal.fastRecoveryTransmit) {
          expect(internal.retransmitCount, at("lingering")).toBeGreaterThan(0);
        }
        expect(findFlightSizeViolation(sctp), at("flightSize")).toBe(undefined);
      };

      try {
        for (let step = 0; step < steps; step++) {
          const op = random.pick([
            "send",
            "send",
            "deliver",
            "deliver",
            "late",
            "late",
            "hold",
            "release",
            "time",
            "t3",
          ] as const);
          label = `step ${step} ${op}`;
          if (op === "send") {
            // Act: MTU に近い大きさを中心に、まとめて送る
            for (let i = random.int(1, 12); i > 0; i--) {
              const size = random.chance(0.7)
                ? internal.maxPayloadSize - random.int(0, 40)
                : random.int(1, 300);
              void sctp.send(random.int(0, 2), 53, Buffer.alloc(size, 1), {
                ordered: random.chance(0.5),
                maxRetransmits: random.chance(0.1) ? 0 : undefined,
                expiry: random.chance(0.1)
                  ? Date.now() + random.int(1, 200)
                  : undefined,
              });
            }
          } else if (op === "deliver") {
            // Act: 経路上のパケットを、損失と順序の入れ替えを混ぜて届ける
            collect();
            for (let i = random.int(1, 6); i > 0 && inTransit.length > 0; i--) {
              const index = random.chance(0.3)
                ? random.int(0, inTransit.length)
                : 0;
              const [packet] = inTransit.splice(index, 1);
              if (!random.chance(0.15)) deliver(packet);
            }
          } else if (op === "late") {
            // Act: 1 パケットだけ遅れ、後ろが先に届いて Fast Retransmit を促す。
            // 遅れた分は、再送が出る前に届くこともある
            collect();
            const [late] = inTransit.splice(0, 1);
            for (const packet of inTransit.splice(0, random.int(3, 8))) {
              deliver(packet);
            }
            if (late) {
              await settle();
              check();
              if (random.chance(0.5)) deliver(late);
              else inTransit.unshift(late);
            }
          } else if (op === "hold") {
            // Act: 以後の下位層の送信を保留する
            wire.hold();
          } else if (op === "release") {
            // Act: 保留していた送信を完了させる
            wire.release();
          } else if (op === "time") {
            // Act: 寿命が切れるだけの時間を進める
            await vi.advanceTimersByTimeAsync(random.int(1, 150));
          } else if (internal.timer3At && random.chance(0.4)) {
            // Act: T3 が満了する
            coverage.t3++;
            await fireT3(sctp);
          }
          await settle();
          check();
        }

        // Act: 損失を止め、すべて確認されるまで進める
        label = "drain";
        wire.release();
        coverage.abandoned += sentQueueOf(sctp).filter(
          (c) => c.abandoned,
        ).length;
        for (
          let round = 0;
          round < 200 &&
          internal.outboundQueue.length + internal.sentQueue.length > 0;
          round++
        ) {
          await settle();
          collect();
          for (const packet of inTransit.splice(0)) deliver(packet);
          await settle();
          if (wire.sent.length === taken && internal.timer3At) {
            await fireT3(sctp);
          }
          check();
        }
        // Assert: 送信キューにも未確認のデータにも残りがない
        expect(internal.outboundQueue.length, at("queued")).toBe(0);
        expect(internal.sentQueue.length, at("unacknowledged")).toBe(0);
      } finally {
        wire.release();
        await sctp.stop();
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds enter fast recovery, resend over cwnd, acknowledge chunks before they are resent, expire T3 and abandon messages",
    () => {
      // Assert: 既定シードで各経路が少なくとも 1 回検査されている
      for (const [name, count] of Object.entries(coverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );
});
