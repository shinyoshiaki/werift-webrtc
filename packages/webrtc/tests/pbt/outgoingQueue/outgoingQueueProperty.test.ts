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
 * cancellations and completion times a seed draws (`generator.ts`), with and
 * without `mediaFirst`:
 * - every task either runs or is dropped, once;
 * - a dropped one was cancelled, waited too long itself, or left while the
 *   queue was over its packet or byte cap; afterwards no cap is exceeded;
 * - media, RTX and padding each run in their own arrival order, and without
 *   `mediaFirst` all of them do;
 * - `mediaFirst` runs at least as many media packets as the plain FIFO.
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

const caps = {
  video: { packets: 48, bytes: 512 * 1024, ms: 500 },
  audio: { packets: 250, bytes: 64 * 1024, ms: 200 },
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
  droppedStaleMedia: 0,
  droppedStaleRtx: 0,
  keptRtxBehindStaleMedia: 0,
  droppedOverPackets: 0,
  droppedOverBytes: 0,
  droppedCancelled: 0,
  overtook: 0,
};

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
    mediaFirst: boolean,
  ) {
    const virtual = mockMonotonicClock(1000);
    clock = virtual;
    const cap = caps[script.kind];
    const queue = new OutgoingQueue(script.kind, () => true, mediaFirst);
    const items: Item[] = [];
    const order: Item[] = [];
    let running: { doneAtMs: number; done: () => void } | undefined;
    const waiting = () => items.filter(({ state }) => state === "waiting");
    const isStale = ({ atMs }: Item) => virtual.nowMs - atMs > cap.ms;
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

      const left = waiting();
      // Assert: 積んだ後は、どの上限も超えていない
      expect(left.length).toBeLessThanOrEqual(cap.packets);
      expect(bytesOf(left)).toBeLessThanOrEqual(cap.bytes);
      expect(left.some((i) => i.cancelled || isStale(i))).toBe(false);

      const dropped = [...before, item].filter((i) => i.state === "dropped");
      const forced = dropped.filter((i) => {
        if (i.cancelled) coverage.droppedCancelled++;
        else if (isStale(i) && mediaFirst) {
          if (i.kind === "media") {
            coverage.droppedStaleMedia++;
            if (left.some(({ kind }) => kind === "rtx")) {
              coverage.keptRtxBehindStaleMedia++;
            }
          } else if (i.kind === "rtx") coverage.droppedStaleRtx++;
        }
        return !i.cancelled && !isStale(i);
      });
      if (forced.length > 0) {
        // Assert: 自身が古くない項目を捨てたのは、それが残ると個数・バイト数の上限を超えるときだけ。
        //         既定の FIFO では、時間超過でも padding を先に捨てる
        const justified = (i: Item) => {
          const packets = left.length + 1 > cap.packets;
          const over = bytesOf(left) + i.bytes > cap.bytes;
          if (packets) coverage.droppedOverPackets++;
          if (over) coverage.droppedOverBytes++;
          return packets || over;
        };
        const paddingOnly = forced.every(({ kind }) => kind === "padding");
        expect(
          forced.some(justified) ||
            (!mediaFirst && paddingOnly && dropped.some(isStale)) ||
            (!mediaFirst && paddingOnly && before.some(isStale)),
        ).toBe(true);
        // Assert: mediaFirst では、再送や padding が残っているのにメディアを捨てない
        if (mediaFirst && forced.some(({ kind }) => kind === "media")) {
          expect(left.every(({ kind }) => kind === "media")).toBe(true);
        }
      }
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
      } else {
        await advance(step.ms);
      }
    }
    // Act: 最後まで流す
    await advance(1e9);

    // Assert: すべて実行か破棄で終わり、キューは空く
    expect(waiting()).toEqual([]);
    expect(queue.running).toBe(false);
    // Assert: 種別ごとの順序は変わらない。既定では全体が到着順
    for (const kind of ["media", "rtx", "padding"] as const) {
      const ids = order.filter((i) => i.kind === kind).map(({ id }) => id);
      expect(ids).toEqual([...ids].sort((a, b) => a - b));
    }
    const ids = order.map(({ id }) => id);
    const inOrder = ids.every((id, i) => i === 0 || ids[i - 1] < id);
    if (!mediaFirst) expect(inOrder).toBe(true);
    else if (!inOrder) coverage.overtook++;
    virtual.restore();
    return order.filter(({ kind }) => kind === "media").length;
  }

  test.each(cases)(
    title(
      "捨てるのは無効・時間超過の項目自身か、個数・バイト数の超過を減らすときだけで、順序を保ち、mediaFirst で送れるメディアは減らない",
    ),
    async ({ seed }) => {
      // Arrange: 種別・サイズ・到着・完了の時期が混ざった列
      const script = randomQueueScript(seededRandom(seed), steps);

      // Act: 同じ列を既定の FIFO と mediaFirst に流す
      const fifo = await run(script, false);
      const first = await run(script, true);

      // Assert: mediaFirst で送れるメディアは FIFO より減らない
      expect(first).toBeGreaterThanOrEqual(fifo);
    },
  );

  test.skipIf(seedSelected)(
    "coverage: 時間超過のメディア・再送、その後ろに残る再送、個数・バイト数の超過、取り消し、追い越しを踏む",
    () => {
      // Assert: 各分岐をどれかの seed が通っている
      for (const [name, count] of Object.entries(coverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );
});
