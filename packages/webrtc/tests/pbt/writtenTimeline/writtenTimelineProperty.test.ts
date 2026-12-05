import { setTimeout } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { WrittenRtpTimeline } from "../../../src/media/sender/writtenTimeline";
import {
  attachPacedFifoEstimator,
  createConnectedRtpSender,
  createRtpPacket,
} from "../../fixture";

/**
 * `MediaStreamTrack.notifySourceChanged(header, { timestampStep })` through a
 * connected `RTCRtpSender` (`media/sender/writtenTimeline.ts`), for any
 * script a seed draws: packets written on the writer's own clock, source
 * switches whose step is the writer-clock gap, and drops (direction not
 * sending, packets queued behind a held DTLS write and dropped by the next
 * switch). Every sent packet keeps `output − first output ≡ writer clock −
 * first writer clock (mod 2^32)`; the sequence number follows the input
 * within a source (a dropped write is a gap) and goes up by one at a switch.
 *
 * CI runs `WERIFT_WRITTEN_TIMELINE_SEEDS` (default 20) seeds from
 * `WERIFT_WRITTEN_TIMELINE_SEED` (default 1), `WERIFT_WRITTEN_TIMELINE_STEPS`
 * (default 60) operations each. Deterministic (no clock), so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_WRITTEN_TIMELINE",
  { seeds: 20, steps: 60 },
);

const exercised = { switches: 0, suppressedWrites: 0, heldWrites: 0 };

describe("written timeline property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "送信したパケットの RTP timestamp は、捨てた書き込みがあっても書き手の時計どおりに進み、seq は切り替えで 1 だけ進む",
    ),
    async ({ seed }) => {
      // Arrange: 送信キューを使う接続済み sender と、DTLS 書き込みを止められる送信先。
      const rng = seededRandom(seed);
      const { sender, track, sendRtp } = createConnectedRtpSender();
      attachPacedFifoEstimator(sender);
      let gate: Promise<void> | undefined;
      let open = () => {};
      const sent: { index: number; seq: number; ts: number }[] = [];
      sendRtp.mockImplementation(async (payload, header) => {
        sent.push({
          index: payload.readUInt32BE(0),
          seq: header.sequenceNumber,
          ts: header.timestamp,
        });
        await gate;
        return 12;
      });
      const clockOf: number[] = [];
      const inputSeqOf: number[] = [];
      const sourceOf: number[] = [];
      let source = 0;
      let clock = 0;
      let base = rng.int(0, 0xffff_ffff);
      let inputSeq = rng.int(0, 0xffff);
      let nextAdvance: number | undefined;
      let suppressed = false;
      try {
        for (let step = 0; step < steps; step++) {
          // Act: 書き込み / 切り替え / 送信方向の抑止 / DTLS 書き込みの保留を順に起こす。
          const op = rng.pick([
            "write",
            "write",
            "write",
            "switch",
            "suppress",
            "hold",
          ] as const);
          if (op === "write") {
            clock += nextAdvance ?? rng.int(1, 3_000);
            nextAdvance = undefined;
            const payload = Buffer.alloc(4);
            payload.writeUInt32BE(clockOf.length);
            clockOf.push(clock);
            inputSeqOf.push(inputSeq & 0xffff);
            sourceOf.push(source);
            if (suppressed) exercised.suppressedWrites += 1;
            if (gate) exercised.heldWrites += 1;
            track.onReceiveRtp.execute(
              createRtpPacket(
                inputSeq++ & 0xffff,
                (base + clock) >>> 0,
                payload,
              ),
            );
          } else if (op === "switch") {
            exercised.switches += 1;
            source += 1;
            nextAdvance = rng.int(0, 48_000);
            base = rng.int(0, 0xffff_ffff);
            inputSeq = rng.int(0, 0xffff);
            track.notifySourceChanged(
              { sequenceNumber: 0, timestamp: 0 },
              { timestampStep: nextAdvance },
            );
          } else if (op === "suppress") {
            suppressed = !suppressed;
            sender.setSendSuppressed(suppressed);
          } else if (gate) {
            gate = undefined;
            open();
          } else {
            gate = new Promise<void>((resolve) => {
              open = resolve;
            });
          }
          await setTimeout(0);
        }
        gate = undefined;
        open();
        await setTimeout(10);

        // Assert: 送ったパケットは、最初の送信からの書き手の時計の差だけ timestamp が進む。
        // seq は同じソースの中では入力の差だけ進み (捨てた書き込みは欠番)、切り替え後の最初の送信は 1 だけ進む。
        for (let i = 1; i < sent.length; i++) {
          const [a, b] = [sent[i - 1].index, sent[i].index];
          expect((sent[i].ts - sent[0].ts) >>> 0).toBe(
            (clockOf[b] - clockOf[sent[0].index]) >>> 0,
          );
          const seqStep =
            sourceOf[a] === sourceOf[b]
              ? (inputSeqOf[b] - inputSeqOf[a]) & 0xffff
              : 1;
          expect(sent[i].seq).toBe((sent[i - 1].seq + seqStep) & 0xffff);
        }
      } finally {
        open();
        sender.stop();
      }
    },
  );

  test.skipIf(seedSelected)(
    "seeds exercised switches and both kinds of drops",
    () => {
      // Assert: 切り替え、抑止中の書き込み、保留中の書き込みがどれも起きた。
      expect(exercised.switches).toBeGreaterThan(0);
      expect(exercised.suppressedWrites).toBeGreaterThan(0);
      expect(exercised.heldWrites).toBeGreaterThan(0);
    },
  );
});

describe("written timeline fixed cases (WrittenRtpTimeline)", () => {
  test("送信前は基準が分からず、最初の送信で出力との差を学ぶ", () => {
    // Arrange
    const timeline = new WrittenRtpTimeline();

    // Act / Assert: 書き込みだけでは最後の出力は分からない。
    timeline.written(1000);
    expect(timeline.lastOutput()).toBeUndefined();

    // Act / Assert: 送信で offset (5000 - 1000) を学び、以後の書き込みにも使う。
    timeline.sent(1000, 5000);
    timeline.written(1960);
    expect(timeline.lastOutput()).toBe(5960);
  });

  test("切り替え直後の 1 件目が送信前に落ちたら、実際に最初に送ったパケットで offset を確定する", () => {
    // Arrange: 出力 5000 から step 960 で切り替える。
    const timeline = new WrittenRtpTimeline();
    timeline.switchFrom(5000, 960);

    // Act: 1 件目 (入力 50000) は書き込まれたが落ち、2 件目 (50960) が最初に送られる。
    timeline.written(50_000);
    const provisional = timeline.lastOutput();
    timeline.written(50_960);
    const rewrite = timeline.rewriteFor(50_960);
    timeline.sent(50_960, 6920);

    // Assert: 送信前は 1 件目からの暫定値で、最初の送信は 1 件目を from + step に置く位置 (5000 + 1920) に書き換える。
    expect(provisional).toBe(5960);
    expect(rewrite).toEqual({ from: 5000, step: 1920 });
    // Assert: 送信後は実際の送信が基準になり、書き換えは終わる。
    expect(timeline.lastOutput()).toBe(6920);
    expect(timeline.rewriteFor(51_920)).toBeUndefined();
  });

  test("2 つの切り替えの間に何も送られなければ、書き込んだパケットの暫定の出力から続ける", () => {
    // Arrange: 出力 5000 から step 960 で切り替え、新ソースを 2 件書き込む (どちらも送られない)。
    const timeline = new WrittenRtpTimeline();
    timeline.switchFrom(5000, 960);
    timeline.written(50_000);
    timeline.written(50_960);

    // Act: 次の切り替えの基準を求める。
    const from = timeline.lastOutput();

    // Assert: 1 件目 = 5960、2 件目 = 6920 として続ける。
    expect(from).toBe(6920);
  });

  test("書き込みのない切り替えが続けば、前の切り替えの基準を引き継ぐ", () => {
    // Arrange
    const timeline = new WrittenRtpTimeline();
    timeline.switchFrom(5000, 960);

    // Act / Assert: 何も書き込まれていないので、基準は 5000 のまま。
    expect(timeline.lastOutput()).toBe(5000);
  });

  test("reset の後は次の送信まで基準が分からない", () => {
    // Arrange
    const timeline = new WrittenRtpTimeline();
    timeline.sent(1000, 5000);

    // Act
    timeline.reset();
    timeline.written(2000);

    // Assert
    expect(timeline.lastOutput()).toBeUndefined();
  });
});
