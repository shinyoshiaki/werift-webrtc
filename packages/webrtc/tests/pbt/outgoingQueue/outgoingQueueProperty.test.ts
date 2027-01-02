import { afterEach, describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  type OutgoingKind,
  OutgoingQueue,
} from "../../../src/media/sender/outgoingQueue";
import { mockMonotonicClock } from "../../fixture";
import { randomQueueScript } from "./generator";

// キューの時計 (`milliTime`) を、テストが進める `performance.now()` に載せる
vi.mock("../../../src/utils", async (original) => ({
  ...(await original<object>()),
  milliTime: () => performance.now(),
}));

/**
 * Send FIFO property test (`outgoingQueue.ts`), for any arrivals, sizes,
 * cancellations and completion times a seed draws (`generator.ts`), with media
 * first, RTX first, RTX first only at times (its limit comes and goes with the
 * estimate) and in arrival order:
 * - every task either runs or is dropped, once;
 * - a dropped one was cancelled, or a padding task replaced by a newer one, or
 *   everything that waited was dropped at once by the memory guard and reported;
 *   packets are never dropped for their number or age;
 * - the kind that goes first is never overtaken;
 * - media, RTX and padding each run in their own arrival order, and without a
 *   first kind all of them do;
 * - the drain rate, the stats and `queuedBytes` match the waiting items.
 *
 * CI runs `WERIFT_OUTGOING_QUEUE_SEEDS` (default 20) seeds from
 * `WERIFT_OUTGOING_QUEUE_SEED` (default 1), `WERIFT_OUTGOING_QUEUE_STEPS`
 * (default 300) operations each. A failing title prints the replay
 * environment. Deterministic (mocked clock), so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_OUTGOING_QUEUE",
  { seeds: 20, steps: 300 },
);

/** メモリ保護の上限と、待ち時間の目標。 */
const limits = {
  video: { bytes: 16 * 1024 * 1024, ms: 2000 },
  audio: { bytes: 1024 * 1024, ms: 200 },
};

type Item = {
  id: number;
  kind: OutgoingKind;
  bytes: number;
  atMs: number;
  cancelled: boolean;
  state: "waiting" | "ran" | "dropped";
};

const coverage = {
  waitedOver500Ms: 0,
  waitedBehind48: 0,
  overflowed: 0,
  replacedPadding: 0,
  droppedCancelled: 0,
  mediaOvertook: 0,
  rtxOvertook: 0,
  switchedWhileBothWait: 0,
};

type First = "media" | "rtx" | undefined;

describe("outgoing queue property", propertyOptions(), () => {
  let clock: ReturnType<typeof mockMonotonicClock> | undefined;
  afterEach(() => clock?.restore());
  /** 完了 → 次の開始、破棄の通知 (マイクロタスク) をすべて進める。 */
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  /** 同じ列を流し、項目ごとの結末と実行順を返す。途中の不変条件もここで調べる。 */
  async function run(
    script: ReturnType<typeof randomQueueScript>,
    /** 先に出す種別。`"sometimes"` は、列の `limit` に従って再送優先と到着順を切り替える。 */
    mode: First | "sometimes",
  ) {
    const virtual = mockMonotonicClock(1000);
    clock = virtual;
    const limit = limits[script.kind];
    let first: First = mode === "sometimes" ? undefined : mode;
    const overflows: { packets: number; bytes: number }[] = [];
    const queue = new OutgoingQueue(script.kind, {
      first: () => first,
      onOverflow: (dropped) => overflows.push(dropped),
    });
    const items: Item[] = [];
    const order: Item[] = [];
    let running: { doneAtMs: number; done: () => void } | undefined;
    const waiting = () => items.filter(({ state }) => state === "waiting");
    const realtime = () => waiting().filter(({ kind }) => kind !== "padding");
    const bytesOf = (list: Item[]) => list.reduce((t, i) => t + i.bytes, 0);

    const enqueue = async (kind: OutgoingKind, bytes: number) => {
      const item: Item = {
        id: items.length,
        kind,
        bytes,
        atMs: virtual.nowMs,
        cancelled: false,
        state: "waiting",
      };
      const before = waiting();
      items.push(item);
      const settled = queue.enqueue(
        () => {
          // Assert: 実行は 1 回だけで、破棄した項目は実行しない
          expect(item.state).toBe("waiting");
          item.state = "ran";
          if (kind !== "padding" && virtual.nowMs - item.atMs > 500) {
            coverage.waitedOver500Ms++;
          }
          // Assert: 優先する種別が待っている間、ほかの種別は出ない
          if (first && kind !== first) {
            expect(waiting().some((i) => i.kind === first)).toBe(false);
          }
          order.push(item);
          return new Promise<true>((resolve) => {
            running = {
              doneAtMs: virtual.nowMs + bytes / script.bytesPerMs,
              done: () => resolve(true),
            };
          });
        },
        { kind, bytes, isCancelled: () => item.cancelled },
      );
      void settled.then((ran) => {
        if (ran) return;
        // Assert: 破棄は 1 回だけで、実行した項目は破棄しない
        expect(item.state).toBe("waiting");
        item.state = "dropped";
      });
      await flush();

      const dropped = [...before, item].filter((i) => i.state === "dropped");
      const forced = dropped.filter((i) => !i.cancelled);
      coverage.droppedCancelled += dropped.length - forced.length;
      const overflow = overflows.shift();
      if (overflow) {
        coverage.overflowed++;
        // Assert: 上限を超えたときだけ、待っていたものをすべて捨てて、その量を 1 回だけ通知する
        const lost = forced.filter((i) => i.kind !== "padding");
        expect(overflow.bytes).toBeGreaterThan(limit.bytes);
        expect(overflow).toEqual({
          packets: lost.length,
          bytes: bytesOf(lost),
        });
        expect(waiting()).toEqual([]);
      } else {
        // Assert: それ以外で消えるのは、新しい padding に置き換わった padding だけ
        coverage.replacedPadding += forced.length;
        expect(forced.length).toBeLessThanOrEqual(kind === "padding" ? 1 : 0);
        expect(forced.every((i) => i.kind === "padding")).toBe(true);
      }
      expect(overflows).toEqual([]);
      expect(waiting().some((i) => i.cancelled)).toBe(false);
      if (waiting().length > 48) coverage.waitedBehind48++;
      check();
    };

    /** 集計値は、待っている項目から計算し直した値と同じ。 */
    const check = () => {
      const left = realtime();
      const waits = left.map(({ atMs }) => virtual.nowMs - atMs);
      const average =
        waits.reduce((sum, ms) => sum + ms, 0) / Math.max(1, waits.length);
      const bytes = bytesOf(left);
      // Assert: 個数・バイト数・最古の待ち時間・流し切る時間
      expect(queue.queuedBytes).toBe(bytes);
      expect(queue.getStats(80_000)).toMatchObject({
        packets: left.length,
        bytes,
        oldestWaitMs: Math.max(0, ...waits),
        drainMs: bytes / 10,
      });
      // Assert: 平均の待ちが目標に収まるレート
      const rate = (bytes * 8000) / Math.max(1, limit.ms - average);
      expect(queue.drainRateBps() / Math.max(1, rate)).toBeCloseTo(
        rate > 0 ? 1 : 0,
        6,
      );
    };

    const advance = async (ms: number) => {
      const until = virtual.nowMs + ms;
      while (running && running.doneAtMs <= until) {
        const { doneAtMs, done } = running;
        virtual.set(doneAtMs);
        running = undefined;
        done();
        await flush();
      }
      virtual.set(until);
    };

    for (const step of script.steps) {
      if (step.type === "enqueue") {
        // Act: パケットを積む
        for (const { kind, bytes } of step.items) await enqueue(kind, bytes);
      } else if (step.type === "cancel") {
        // Act: 待っている再送を無効にする (期限切れ・予約の取り消し)
        for (const pick of step.picks) {
          const rtx = waiting().filter(({ kind }) => kind === "rtx");
          if (rtx.length > 0) rtx[pick % rtx.length].cancelled = true;
        }
        if (step.drop) {
          queue.dropCancelled();
          await flush();
          // Assert: 無効な再送だけが、すぐにキューから消える
          expect(waiting().some(({ cancelled }) => cancelled)).toBe(false);
        }
      } else if (step.type === "limit") {
        // Act: 再送の上限が効き始める・効かなくなる
        if (mode === "sometimes") {
          const kinds = new Set(waiting().map(({ kind }) => kind));
          if (kinds.has("media") && kinds.has("rtx")) {
            coverage.switchedWhileBothWait++;
          }
          first = step.applies ? "rtx" : undefined;
        }
      } else {
        await advance(step.ms);
      }
    }
    // Act: 最後まで流す
    await advance(1e9);

    // Assert: すべて実行か破棄で終わり、キューは空く
    expect(waiting()).toEqual([]);
    check();
    expect(queue.running).toBe(false);
    // Assert: 種別ごとの順序は変わらない。既定では全体が到着順
    for (const kind of ["media", "rtx", "padding"] as const) {
      const ids = order.filter((i) => i.kind === kind).map(({ id }) => id);
      expect(ids).toEqual([...ids].sort((a, b) => a - b));
    }
    const ids = order.map(({ id }) => id);
    const inOrder = ids.every((id, i) => i === 0 || ids[i - 1] < id);
    if (!mode) expect(inOrder).toBe(true);
    else if (!inOrder && mode === "media") coverage.mediaOvertook++;
    else if (!inOrder) coverage.rtxOvertook++;
    virtual.restore();
  }

  test.each(cases)(
    title(
      "個数や待ち時間では捨てず、消えるのは無効な再送・置き換わった padding・上限超過時の全部だけで、種別ごとの順序と集計が正しい",
    ),
    async ({ seed }) => {
      // Arrange: 種別・サイズ・到着・完了の時期が混ざった列
      const script = randomQueueScript(seededRandom(seed), steps);

      // Act / Assert: 同じ列を、到着順・メディア優先・再送優先・切り替えありのキューに流す
      for (const mode of [undefined, "media", "rtx", "sometimes"] as const) {
        await run(script, mode);
      }
    },
  );

  test.skipIf(seedSelected)(
    "coverage: 500 ms・48 個を超える待ち、上限超過、padding の置き換え、取り消し、追い越し、待機中の切り替えを踏む",
    () => {
      // Assert: 各分岐をどれかの seed が通っている
      for (const [name, count] of Object.entries(coverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );
});
