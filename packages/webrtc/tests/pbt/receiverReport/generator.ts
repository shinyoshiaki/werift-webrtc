import type { SeededRandom } from "../../../../pbt/src";
import { SRTP_REPLAY_WINDOW_SIZE } from "../../../src/imports/rtp";

/**
 * Generators of the Receiver Report property tests
 * (`receiverReportProperty.test.ts`).
 */

/** Forward steps up to here are taken from a single packet. */
export const MAX_FORWARD_STEP = 0x7fff;

/** SRTP drops a packet further behind the highest number than this. */
export const MAX_LATE = SRTP_REPLAY_WINDOW_SIZE - 1;

/** Largest deviation of an arrival from its regular time. */
export const ARRIVAL_NOISE_MS = 10;

/** What a sender does; `seq` is the 16-bit sequence number. */
export type StreamStep =
  | {
      kind: "send";
      ssrc: number;
      seq: number;
      /** Numbers sent before this packet that never arrive. */
      lost: number;
      /** RTP timestamp (90 kHz). */
      timestamp: number;
      atMs: number;
      /** Build the Receiver Reports right after this packet. */
      report: boolean;
      /** The sender moved to `seq` without sending the numbers between. */
      restart?: boolean;
    }
  /** New SRTP keys (DTLS restart). */
  | { kind: "rekey" };

/**
 * About `length` steps of the senders of 1 to 100 streams: consecutive
 * packets, losses (short, over 3,000 and over half the sequence space), late
 * packets, duplicates, new SRTP keys after which a stream continues from any
 * sequence number and timestamp or where it was, and restarts more than half
 * the sequence space ahead with the same keys. The shares differ per seed, so the cumulative loss and the
 * loss between two reports both pass 2^23 in some seeds.
 */
export function randomStreamSteps(
  rng: SeededRandom,
  length: number,
): StreamStep[] {
  const streams = Array.from(
    { length: rng.pick([1, 1, 1, 2, 31, 32, rng.int(3, 101)]) },
    (_, i) => ({
      ssrc: i + 1,
      next: rng.chance(0.5) ? 0x10000 - rng.int(1, 64) : rng.int(0, 0x10000),
      timestampBase: rng.int(0, 2 ** 32),
      /** 今の鍵と位置で送った個数 */
      sent: 0,
      restarted: false,
    }),
  );
  const farJumps = rng.pick([0, 0.01, 0.9]);
  const longLosses = rng.pick([0, 0.02]);
  const rekeys = rng.pick([0, 0, 0.01]);
  const restarts = rng.pick([0, 0.01]);
  const reports = rng.pick([0.002, 0.02, 0.2]);
  const steps: StreamStep[] = [];
  let nowMs = 1_000;

  while (steps.length < length) {
    if (rng.chance(rekeys)) {
      steps.push({ kind: "rekey" });
      for (const stream of streams) {
        stream.sent = 0;
        stream.restarted = false;
        if (rng.chance(0.3)) continue;
        stream.next = rng.int(0, 0x10000);
        stream.timestampBase = rng.int(0, 2 ** 32);
      }
    }
    // 最初は全 stream が 1 個ずつ送る
    const stream = streams[steps.length] ?? rng.pick(streams);
    nowMs += 20;
    const send = (seq: number, extra: { lost?: number; restart?: boolean }) =>
      steps.push({
        kind: "send",
        ssrc: stream.ssrc,
        seq: seq & 0xffff,
        lost: 0,
        timestamp: (stream.timestampBase + nowMs * 90) % 2 ** 32,
        atMs: nowMs + rng.int(0, ARRIVAL_NOISE_MS),
        report: rng.chance(reports),
        ...extra,
      });

    if (stream.sent > 1 && rng.chance(0.05)) {
      // 遅れて届いた packet、または最新の packet の重複。続きの番号の 2 個のこともある
      const back = Math.min(
        stream.sent,
        rng.int(1, rng.chance(0.2) ? 2 * MAX_LATE : 21),
      );
      send(stream.next - back, {});
      if (back > 1 && rng.chance(0.5)) send(stream.next - back + 1, {});
      continue;
    }
    let lost = 0;
    let restart = false;
    if (stream.sent > 0 && !stream.restarted && rng.chance(restarts)) {
      // 同じ鍵のまま、番号空間の半分より先の番号と別の timestamp から続ける
      restart = stream.restarted = true;
      stream.next += rng.int(0x8001, 0x10000 - MAX_LATE - 1);
      stream.timestampBase = rng.int(0, 2 ** 32);
      stream.sent = 0;
    } else if (rng.chance(longLosses)) {
      lost = rng.int(MAX_FORWARD_STEP, 0x10000);
    } else if (rng.chance(farJumps)) {
      lost = rng.int(MAX_FORWARD_STEP - 100, MAX_FORWARD_STEP);
    } else if (rng.chance(0.1)) {
      lost = rng.chance(0.1) ? rng.int(3000, 5000) : rng.int(1, 20);
    }
    stream.next += lost;
    send(stream.next, { lost, restart });
    stream.next++;
    stream.sent += lost + 1;
  }
  return steps;
}

/** One step of a sender whose real losses are known (`randomRestartSteps`). */
export type RestartStep =
  /** New SRTP keys (DTLS restart). */
  | { kind: "rekey" }
  | {
      kind: "run";
      /** `behind`: goes back with the same keys, so SRTP drops every packet. */
      restart: "newKeys" | "ahead" | "behind";
      /** 16-bit numbers the sender sends, in sending order. */
      sent: number[];
      /** The ones that arrive, in arrival order. */
      arrivals: { seq: number; report: boolean }[];
    };

/**
 * Runs of consecutive packets on one stream. Each key starts with a run at a
 * low number, or shortly after the last one; with the same keys the sender may
 * then jump ahead by half the number space or more (SRTP delivers that in
 * the first cycle), and go back behind the replay window by up to half the
 * number space from where SRTP counts (it drops that; further back is the same
 * as ahead into the next cycle).
 * Packets of a run get lost and overtake each other, also its first ones. Half
 * of the seeds lose nothing. A Receiver Report may follow any packet.
 */
export function randomRestartSteps(
  rng: SeededRandom,
  length: number,
): RestartStep[] {
  const lossRate = rng.pick([0, 0, 0.1, 0.5]);
  const lateRate = rng.pick([0, 0.1, 0.5]);
  const reports = rng.pick([0.05, 0.5, 1]);
  const steps: RestartStep[] = [];
  let packets = 0;
  /** `start` から `count` 個送り、次の番号を返す。最後の番号は必ず届く */
  const run = (
    restart: "newKeys" | "ahead" | "behind",
    start: number,
    count: number,
  ) => {
    const sent = Array.from({ length: count }, (_, i) => start + i);
    const arrivals = sent
      .filter((_, i) => i === count - 1 || !rng.chance(lossRate))
      // 送った順の位置に遅れを足して並べ替える
      .map((seq, i) => ({
        seq,
        at: i + (rng.chance(lateRate) ? rng.int(1, 6) : 0),
      }))
      .sort((a, b) => a.at - b.at)
      .map(({ seq }) => ({ seq, report: rng.chance(reports) }));
    steps.push({ kind: "run", restart, sent, arrivals });
    packets += count;
    return start + count;
  };
  let next = 0;
  while (packets < length) {
    if (packets > 0) steps.push({ kind: "rekey" });
    const continued = packets > 0 && next < 0x4000 && rng.chance(0.4);
    next = run(
      "newKeys",
      continued ? next + rng.int(0, 20) : rng.int(0, 0x4000),
      rng.int(1, 30),
    );
    let highest = next - 1;
    let lowest = 0;
    if (rng.chance(0.6)) {
      // 最後の番号からちょうど半分、または半分より先
      const skipped = rng.pick([0x7fff, rng.int(0x8000, 0xb000)]);
      highest =
        run("ahead", next + skipped, rng.pick([1, 2, 3, rng.int(4, 30)])) - 1;
      // ちょうど半分の前進では SRTP の基準 (s_l) も進む。そこから半分を超えて戻る
      // 番号は、16 bit では次の周への前進と同じで、SRTP も通す
      if (skipped === 0x7fff) lowest = highest - 0x8000;
    }
    const count = rng.int(1, 30);
    const room = highest - MAX_LATE - count;
    if (room > lowest && rng.chance(0.4)) {
      run("behind", rng.int(lowest, room), count);
    }
  }
  return steps;
}

/** One step of the DLSR property. */
export type SenderReportStep =
  | { kind: "sr"; ssrc: number }
  /** Time passes. */
  | { kind: "wait"; ms: number }
  /** The system clock is corrected by `ms`. */
  | { kind: "correct"; ms: number }
  | { kind: "report" };

/** Sender Reports, waits, system clock corrections and reports; ends in one. */
export function randomSenderReportSteps(
  rng: SeededRandom,
  length: number,
  streams: number,
): SenderReportStep[] {
  const steps: SenderReportStep[] = [];
  while (steps.length < length) {
    steps.push(
      rng.pick<() => SenderReportStep>([
        () => ({ kind: "sr", ssrc: rng.int(1, streams + 1) }),
        () => ({ kind: "wait", ms: rng.pick([1, 700, 5_000, 600_000]) }),
        () => ({
          kind: "correct",
          ms: rng.pick([-1, 1]) * rng.int(1, 86_400_000),
        }),
        () => ({ kind: "report" }),
      ])(),
    );
  }
  steps.push({ kind: "report" });
  return steps;
}
