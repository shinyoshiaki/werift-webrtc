import { afterEach, describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { SCTP, SCTP_STATE } from "../../../src";
import {
  DataChunk,
  ForwardTsnChunk,
  parsePacket,
  ReconfigChunk,
  SackChunk,
} from "../../../src/chunk";
import { ReconfigResponseParam, reconfigResult } from "../../../src/param";
import {
  buildSack,
  createHoldableTransport,
  internalsOf,
  receiveSack,
  settle,
} from "../../utils";

/**
 * SCTP send lifecycle property: random bursts of send() (small, near-MTU and
 * fragmented messages, with lifetimes, maxRetransmits 0 / 1 and unordered
 * delivery) interleaved with lower-layer sends that are held and released,
 * time passing (lifetime expiry), T3-rtx expiry, SACKs from the peer (some
 * closing its window), SACKs owed to it, RE-CONFIG requests and wall-clock
 * jumps, on the default or a small MTU, with the Promise `send()` and the
 * callback `sendWithCallback()` DataChannel uses, ending with a close or a
 * drain, keep these claims:
 *
 * - at the moment a packet is handed to the transport, every DATA chunk in
 *   it is a committed, in-flight, not abandoned chunk with its message's
 *   bytes (never an empty or foreign payload), and the packet is within the
 *   MTU unless it is a single chunk;
 * - a send() is pending exactly while its message's last chunk waits in
 *   outboundQueue (not abandoned), or the message is held back because the
 *   reset of its stream is not answered yet: what
 *   `RTCDataChannel.bufferedAmount` subtracts on settlement;
 * - `sent` means every fragment of the message was handed over; `abandoned`
 *   means its last fragment never was;
 * - flightSize is the bookSize sum of the in-flight chunks, every in-flight
 *   chunk was handed over, and T3-rtx runs while DATA is in flight (also
 *   while its send is held);
 * - with a small MTU, control chunks owed together (SACK with gap blocks,
 *   FORWARD-TSN, RE-CONFIG request) never push a packet over it: every
 *   serialized packet is within the MTU unless it is a single chunk;
 * - every send() settles at most once (a callback is never called twice,
 *   also when close follows an out-of-order lifetime expiry);
 * - T3-rtx expires once an RTO of monotonic time has passed with DATA in
 *   flight, however the wall clock jumped meanwhile;
 * - after a close every send() is settled; after a drain (sends released,
 *   everything acknowledged) every send() is settled, none is waiting and
 *   outboundQueue is empty.
 *
 * CI runs `WERIFT_SCTP_SEND_LIFECYCLE_SEEDS` (default 40) seeds from
 * `WERIFT_SCTP_SEND_LIFECYCLE_SEED` (default 1),
 * `WERIFT_SCTP_SEND_LIFECYCLE_STEPS` (default 16) operations each. A failing
 * title prints the replay environment.
 */

type Message = {
  data: Buffer;
  size: number;
  fill: number;
  tsns: number[];
  result?: string;
  /** Every result delivered, in order (more than one is a double settlement). */
  results: string[];
  settled: number;
};

const DATA_LAST_FRAG = 0x01;
const DATA_FIRST_FRAG = 0x02;

/** `a` is after `b` in TSN serial arithmetic (RFC 1982). */
const tsnAfter = (a: number, b: number) =>
  a !== b && (a - b) >>> 0 < 0x80000000;

function drawSize(random: SeededRandom, maxPayload: number) {
  switch (random.int(0, 4)) {
    case 0:
      return Math.max(1, maxPayload - random.int(0, 30));
    case 1:
      return maxPayload + random.int(1, 2 * maxPayload);
    default:
      return random.int(1, 200);
  }
}

describe("SCTP send lifecycle (property)", propertyOptions(), () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_SCTP_SEND_LIFECYCLE",
    { seeds: 40, steps: 16 },
  );
  const coverage = {
    heldPackets: 0,
    t3WhileHeld: 0,
    expiredWhileHeld: 0,
    abandonedFragmented: 0,
    sentFragmented: 0,
    closeWithPending: 0,
    drained: 0,
    sackWhileHeld: 0,
    controlDeferred: 0,
    callbackSends: 0,
    windowClosed: 0,
    clockJumpInFlight: 0,
    rtoExpired: 0,
    closeAfterOutOfOrder: 0,
    heldForReset: 0,
    releasedByReset: 0,
    abandonedForReset: 0,
  };

  test.each(cases)(
    title(
      "settles every send() once, correctly, and never sends uncommitted DATA",
    ),
    async ({ seed }) => {
      // Arrange: 乱数で PR-SCTP の有無を決めた確立済みの SCTP と、送信を保留できる transport
      vi.useFakeTimers({
        toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
      });
      const random = seededRandom(seed);
      const messages: Message[] = [];
      const byTsn = new Map<number, { message: Message; fragment: number }>();
      const onWire = new Set<number>();
      let forwardedTo: number | undefined;
      let internal: any;
      const at = (label: string) => `${replay(seed)} ${label}`;
      let label = "start";
      let previousTypes: number[] = [];
      const checkPacket = (packet: Buffer) => {
        const chunks = parsePacket(packet)[3];
        // Assert: 実際にシリアライズしたパケットは MTU 以内か、1 チャンクだけ
        if (packet.length > internal.mtu) {
          expect(chunks.length, at(`${label} oversize packet`)).toBe(1);
        }
        const types = chunks.map((chunk) => chunk.type);
        if (
          previousTypes.includes(SackChunk.type) &&
          (types[0] === ReconfigChunk.type || types[0] === ForwardTsnChunk.type)
        ) {
          coverage.controlDeferred++;
        }
        previousTypes = types;
        for (const chunk of chunks) {
          if (chunk instanceof ForwardTsnChunk) {
            if (
              forwardedTo === undefined ||
              tsnAfter(chunk.cumulativeTsn, forwardedTo)
            ) {
              forwardedTo = chunk.cumulativeTsn;
            }
          }
          if (!(chunk instanceof DataChunk)) continue;
          const owner = byTsn.get(chunk.tsn);
          expect(owner, at(`${label} unknown TSN ${chunk.tsn}`)).toBeDefined();
          const { message, fragment } = owner!;
          const max = internal.maxPayloadSize as number;
          const expected = Math.min(max, message.size - fragment * max);
          // Assert: 渡した DATA は、そのメッセージの断片の中身そのもの
          expect(
            chunk.userData.length,
            at(`${label} payload ${chunk.tsn}`),
          ).toBe(expected);
          expect(
            chunk.userData.every((byte) => byte === message.fill),
            at(`${label} payload bytes ${chunk.tsn}`),
          ).toBe(true);
          expect(
            (chunk.flags & DATA_FIRST_FRAG) !== 0,
            at(`${label} first flag ${chunk.tsn}`),
          ).toBe(fragment === 0);
          expect(
            (chunk.flags & DATA_LAST_FRAG) !== 0,
            at(`${label} last flag ${chunk.tsn}`),
          ).toBe(fragment === message.tsns.length - 1);
          // Assert: 渡す時点で送信済みとして確定し、飛行中で、破棄されていない
          const committed = [
            ...(internal.sentQueue as Iterable<DataChunk>),
          ].find((c) => c.tsn === chunk.tsn);
          expect(
            committed,
            at(`${label} uncommitted ${chunk.tsn}`),
          ).toBeDefined();
          expect(
            committed!.abandoned,
            at(`${label} abandoned ${chunk.tsn}`),
          ).toBe(false);
          expect(
            committed!.inFlight,
            at(`${label} not in flight ${chunk.tsn}`),
          ).toBe(true);
          onWire.add(chunk.tsn);
        }
      };
      // SCTP treats an exception of transport.send as a lost packet, so a
      // failed check is kept and rethrown by checkState().
      let packetFailure: unknown;
      const wire = createHoldableTransport((packet) => {
        try {
          checkPacket(packet);
        } catch (error) {
          packetFailure ??= error;
        }
      });
      // Mostly the default MTU; sometimes one so small that the control
      // chunks owed together (SACK with gap blocks, FORWARD-TSN, RE-CONFIG)
      // do not fit in one packet.
      const mtu = random.chance(0.3) ? random.int(48, 160) : undefined;
      const sctp = SCTP.client(wire.transport, 5000, { mtu });
      sctp.setRemotePort(5001);
      internal = internalsOf(sctp);
      internal.associationState = SCTP_STATE.ESTABLISHED;
      internal.lastReceivedTsn = 100;
      sctp.remotePartialReliability = random.chance(0.8);
      const maxPayload = internal.maxPayloadSize as number;
      // Counts T3-rtx expiries, whether the timer or the "t3" step fired it.
      let t3Expiries = 0;
      const timer3Expired = internal.timer3Expired;
      internal.timer3Expired = () => {
        t3Expiries++;
        timer3Expired();
      };

      /** The TSNs the association gives to `sending`, in this order. */
      const assignTsns = (sending: Message[]) => {
        let tsn = internal.localTsn as number;
        for (const message of sending) {
          const fragments = Math.ceil(message.size / maxPayload);
          for (let fragment = 0; fragment < fragments; fragment++) {
            message.tsns.push(tsn);
            byTsn.set(tsn, { message, fragment });
            tsn = (tsn + 1) % 0x100000000;
          }
        }
      };
      const heldForReset = () =>
        messages.filter((message) =>
          internal.heldMessages.some(
            (held: any) => held.userData === message.data,
          ),
        );
      let rtoBeforeReset = 0;
      /** The peer has everything up to the boundary and performs the reset. */
      const answerReset = () => {
        const request = sctp.reconfigRequest;
        if (!request) return;
        const open = [
          ...(internal.sentQueue as Iterable<DataChunk>),
          ...(internal.outboundQueue as Iterable<DataChunk>),
        ].some((chunk) => !tsnAfter(chunk.tsn, request.lastTsn));
        if (open) return;
        // T3 keeps the time it was started with when the reset ends the backoff.
        rtoBeforeReset = Math.max(rtoBeforeReset, internal.rto);
        const released = heldForReset();
        coverage.releasedByReset += released.length;
        assignTsns(released);
        void internal.receiveReconfigParam(
          ReconfigResponseParam.type,
          new ReconfigResponseParam(
            request.requestSequence,
            reconfigResult.ReconfigResultSuccessPerformed,
          ).bytes,
        );
      };

      const send = (size: number, options: Parameters<SCTP["send"]>[3]) => {
        const fill = (messages.length % 255) + 1;
        const message: Message = {
          data: Buffer.alloc(size, fill),
          size,
          fill,
          tsns: [],
          settled: 0,
          results: [],
        };
        const stream = random.int(0, 2);
        // On a stream whose reset is not answered it gets its TSNs later.
        if (sctp.reconfigRequest?.streams.includes(stream)) {
          coverage.heldForReset++;
        } else {
          assignTsns([message]);
        }
        messages.push(message);
        const record = (result: string) => {
          message.results.push(result);
          message.result ??= result;
          message.settled++;
        };
        const { data } = message;
        if (random.chance(0.5)) {
          // The callback form DataChannel uses: a second settlement would be
          // a second call, which a Promise would hide.
          coverage.callbackSends++;
          sctp.sendWithCallback(
            stream,
            53,
            data,
            options?.expiry,
            options?.maxRetransmits,
            options?.ordered,
            record,
            () => {},
          );
        } else {
          void sctp.send(stream, 53, data, options).then(record);
        }
      };

      const checkState = () => {
        if (packetFailure) throw packetFailure;
        const queued = new Set(
          [...(internal.outboundQueue as Iterable<DataChunk>)]
            .filter((chunk) => !chunk.abandoned)
            .map((chunk) => chunk.tsn),
        );
        const held = new Set(heldForReset());
        for (const message of messages) {
          const last = message.tsns[message.tsns.length - 1];
          if (message.tsns.length === 0 && message.result === "abandoned") {
            coverage.abandonedForReset++;
          }
          // Assert: 未完了なのは、最後の断片が送信キューで待っているか、リセットの応答を待つ間だけ
          expect(
            message.settled === 0,
            at(`${label} pending <-> queued (TSN ${last})`),
          ).toBe(queued.has(last) || held.has(message));
          expect(
            message.results,
            at(`${label} settled at most once`),
          ).toHaveLength(message.settled);
          expect(
            message.settled,
            at(`${label} settled once (${message.results.join(",")})`),
          ).toBeLessThanOrEqual(1);
          // Assert: sent は全断片を渡したとき、abandoned は最後の断片を渡していないとき
          if (message.result === "sent") {
            expect(
              message.tsns.every((tsn) => onWire.has(tsn)),
              at(`${label} sent but not handed over (TSN ${last})`),
            ).toBe(true);
          } else if (message.result === "abandoned") {
            expect(onWire.has(last), at(`${label} abandoned after send`)).toBe(
              false,
            );
          }
        }
        // Assert: flightSize は飛行中チャンクの bookSize の合計で、どれも渡し済み
        const sentQueue = [...(internal.sentQueue as Iterable<DataChunk>)];
        const inFlight = sentQueue.filter((chunk) => chunk.inFlight);
        expect(internal.flightSize, at(`${label} flightSize`)).toBe(
          inFlight.reduce((sum, chunk) => sum + chunk.bookSize, 0),
        );
        for (const chunk of inFlight) {
          expect(onWire.has(chunk.tsn), at(`${label} in flight unsent`)).toBe(
            true,
          );
        }
        // Assert: DATA が飛行中なら T3 が動いている（送信の保留中も）
        if (internal.flightSize > 0) {
          expect(internal.timer3At, at(`${label} T3`)).toBeDefined();
        }
      };

      const ackable = () => {
        // The prefix of sentQueue the peer can have: handed-over chunks, and
        // abandoned ones a FORWARD-TSN has skipped.
        const prefix: DataChunk[] = [];
        for (const chunk of internal.sentQueue as Iterable<DataChunk>) {
          const skipped =
            chunk.abandoned &&
            forwardedTo !== undefined &&
            !tsnAfter(chunk.tsn, forwardedTo);
          if (!onWire.has(chunk.tsn) && !skipped) break;
          prefix.push(chunk);
        }
        return prefix;
      };
      const sack = async (all: boolean) => {
        const prefix = ackable();
        const count = all ? prefix.length : random.int(0, prefix.length);
        const cumulative =
          count === 0 ? internal.lastSackedTsn : prefix[count - 1].tsn;
        const queue = [...(internal.sentQueue as Iterable<DataChunk>)];
        const next = queue[count + 1];
        const gap =
          !all && next && onWire.has(next.tsn) && random.chance(0.4)
            ? ([[2, 2]] as [number, number][])
            : [];
        // Sometimes the peer's window closes (the next SACK opens it again).
        const rwnd = !all && random.chance(0.25) ? 0 : 1024 * 1024;
        if (rwnd === 0) coverage.windowClosed++;
        await receiveSack(sctp, buildSack(cumulative, gap, rwnd));
      };

      try {
        for (let step = 0; step < steps; step++) {
          const op = random.pick([
            "send",
            "send",
            "send",
            "hold",
            "release",
            "time",
            "time",
            "t3",
            "sack",
            "sack",
            "peerData",
            "reconfig",
            "resetAnswer",
            "clockJump",
            "rto",
          ] as const);
          label = `step ${step} ${op}`;
          const heldBefore = wire.heldCount();
          if (op === "send") {
            // Act: 同じ tick で 1〜4 件送る
            for (let i = random.int(1, 4); i > 0; i--) {
              const now = Date.now();
              send(drawSize(random, maxPayload), {
                expiry: random.pick([
                  undefined,
                  undefined,
                  now,
                  now + random.int(1, 60),
                ]),
                maxRetransmits: random.pick([undefined, undefined, 0, 1]),
                ordered: !random.chance(0.3),
              });
            }
          } else if (op === "hold") {
            // Act: 以後の transport.send を保留する
            wire.hold();
          } else if (op === "release") {
            // Act: 保留していた送信を完了させる
            wire.release();
          } else if (op === "time") {
            // Act: 時間を進める（寿命の期限切れ）
            const before = messages.filter(
              (m) => m.result === "abandoned",
            ).length;
            await vi.advanceTimersByTimeAsync(random.int(1, 60));
            if (
              heldBefore > 0 &&
              messages.filter((m) => m.result === "abandoned").length > before
            ) {
              coverage.expiredWhileHeld++;
            }
          } else if (op === "t3") {
            // Act: T3 が満了する
            if (internal.timer3At) {
              if (heldBefore > 0) coverage.t3WhileHeld++;
              internal.timer3Cancel();
              internal.timer3Expired();
            }
          } else if (op === "peerData") {
            // Act: 相手の DATA を受けた後のように、ギャップ付きの SACK を送るべき状態にする
            const base = 100 + step * 20;
            internal.lastReceivedTsn = base;
            internal.sackMisOrdered = new Set(
              Array.from(
                { length: random.int(0, 6) },
                (_, i) => base + 2 + 2 * i,
              ),
            );
            internal.sackNeeded = true;
            internal.sackImmediate = false;
            void internal.transmit();
          } else if (op === "clockJump") {
            // Act: 壁時計だけが前後に飛ぶ（時刻同期）。経過時間（単調時計）は進まない
            if (internal.flightSize > 0) coverage.clockJumpInFlight++;
            vi.setSystemTime(
              Date.now() + random.pick([-60_000, -5_000, 5_000, 60_000]),
            );
          } else if (op === "rto") {
            // Act: DATA が飛行中なら、単調時計で RTO を少し超えるまで時間を進める
            if (internal.flightSize > 0 && internal.timer3At) {
              const before = t3Expiries;
              const rto = Math.max(internal.rto, rtoBeforeReset);
              await vi.advanceTimersByTimeAsync(rto * 1000 + 1);
              // Assert: 壁時計がどう動いていても、RTO が過ぎれば T3 は満了している
              expect(
                t3Expiries,
                at(`${label} T3 expired within RTO`),
              ).toBeGreaterThan(before);
              rtoBeforeReset = 0;
              coverage.rtoExpired++;
            }
          } else if (op === "reconfig") {
            // Act: ストリームのリセットを要求する
            sctp.reconfigQueue.push(random.int(0, 2));
            void sctp.transmitReconfigRequest();
          } else if (op === "resetAnswer") {
            // Act: 境界までの DATA を確認し、リセットを受け入れる応答が届く
            void sack(true);
            await settle();
            answerReset();
          } else {
            // Act: 相手の SACK を受ける
            // (not awaited: its transmit may wait for a held send)
            if (heldBefore > 0) coverage.sackWhileHeld++;
            void sack(false);
          }
          await settle();
          if (wire.heldCount() > 0) coverage.heldPackets++;
          checkState();
        }

        if (random.chance(0.3)) {
          // Act: 送信の保留中かもしれないまま association を閉じる
          label = "close";
          if (messages.some((m) => m.settled === 0))
            coverage.closeWithPending++;
          // A message abandoned in the queue (settled out of order) while an
          // earlier one is still pending: close must not settle it again.
          if (
            messages.some(
              (m, i) =>
                m.result === "abandoned" &&
                messages.slice(0, i).some((earlier) => earlier.settled === 0),
            )
          ) {
            coverage.closeAfterOutOfOrder++;
          }
          const stopping = sctp.stop();
          wire.release();
          await stopping;
          await settle();
          // Assert: 閉じた後はすべての send() が一度だけ完了している
          for (const message of messages) {
            expect(message.settled, at("close settled")).toBe(1);
          }
          expect(internal.sendWaiters.length, at("close waiters")).toBe(0);
        } else {
          // Act: 保留を解いて、すべて確認されるまで SACK と時間を進める
          label = "drain";
          wire.release();
          for (let round = 0; round < 200; round++) {
            await settle();
            if (
              internal.outboundQueue.length === 0 &&
              internal.sendWaiters.length === 0 &&
              internal.heldMessages.length === 0 &&
              internal.flightSize === 0
            ) {
              break;
            }
            void sack(true);
            await settle();
            answerReset();
            await settle();
            await vi.advanceTimersByTimeAsync(20);
            if (internal.flightSize > 0 && internal.timer3At) {
              internal.timer3Cancel();
              internal.timer3Expired();
            }
          }
          await settle();
          checkState();
          // Assert: 送り切った後は待機も送信キューも残らず、すべて一度だけ完了している
          expect(internal.outboundQueue.length, at("drain queue")).toBe(0);
          expect(internal.sendWaiters.length, at("drain waiters")).toBe(0);
          for (const message of messages) {
            expect(message.settled, at("drain settled")).toBe(1);
          }
          coverage.drained++;
        }
        for (const message of messages) {
          if (message.tsns.length > 1 && message.result === "abandoned") {
            coverage.abandonedFragmented++;
          }
          if (message.tsns.length > 1 && message.result === "sent") {
            coverage.sentFragmented++;
          }
        }
      } finally {
        wire.release();
        await sctp.stop();
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds hold packets across T3, SACK and lifetime expiry, abandon and send fragmented messages, defer control chunks over a small MTU, use callback sends, close the window, jump the wall clock, expire T3 by RTO, close after out-of-order expiry, close with pending sends, drain, and hold, release and abandon messages behind a stream reset",
    () => {
      // Assert: 既定シードで各経路が少なくとも 1 回検査されている
      expect(coverage.heldPackets).toBeGreaterThan(0);
      expect(coverage.t3WhileHeld).toBeGreaterThan(0);
      expect(coverage.expiredWhileHeld).toBeGreaterThan(0);
      expect(coverage.sackWhileHeld).toBeGreaterThan(0);
      expect(coverage.abandonedFragmented).toBeGreaterThan(0);
      expect(coverage.sentFragmented).toBeGreaterThan(0);
      expect(coverage.closeWithPending).toBeGreaterThan(0);
      expect(coverage.drained).toBeGreaterThan(0);
      expect(coverage.controlDeferred).toBeGreaterThan(0);
      expect(coverage.callbackSends).toBeGreaterThan(0);
      expect(coverage.windowClosed).toBeGreaterThan(0);
      expect(coverage.clockJumpInFlight).toBeGreaterThan(0);
      expect(coverage.rtoExpired).toBeGreaterThan(0);
      expect(coverage.closeAfterOutOfOrder).toBeGreaterThan(0);
      expect(coverage.heldForReset).toBeGreaterThan(0);
      expect(coverage.releasedByReset).toBeGreaterThan(0);
      expect(coverage.abandonedForReset).toBeGreaterThan(0);
    },
  );
});
