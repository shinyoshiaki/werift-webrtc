import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { HandshakeType } from "../../../src/handshake/const";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { HandshakeReassembler } from "../../../src/record/message/reassembler";
import {
  DEFAULT_LIFETIME_MS,
  drawClockStep,
  drawRange,
  drawSlots,
  LONG_LIFETIME_MS,
  randomBody,
  type Slot,
} from "./generator";

/**
 * Handshake reassembler property (the DTLS 1.3 options: `refuse-new`,
 * lifetime from the first fragment, `drop-fragment`, limits out of reach):
 * for random fragments of messages that share epoch, type, message_seq and
 * length and differ only in `scope`, cut at any boundary, repeated and
 * interleaved, with the clock jumping across the default lifetime,
 * - a message is delivered exactly when its received bytes cover it, with
 *   its bytes, and an unfragmented copy is delivered as is and removes the
 *   partial copy of its own scope only (scopes never merge);
 * - a partial message expires `lifetimeMs` (or `entryLifetimeMs`) after its
 *   first fragment, and not before;
 * - with `restartOnConflict`, a fragment contradicting the received bytes (a
 *   new attempt) starts the message over from that fragment;
 * - `size` / `bufferedBytes` equal the partial messages of the model.
 *
 * CI runs `WERIFT_DTLS_REASSEMBLER_SEEDS` (default 200) seeds from
 * `WERIFT_DTLS_REASSEMBLER_SEED` (default 1), `WERIFT_DTLS_REASSEMBLER_STEPS`
 * (default 80) fragments each. A failing title prints the replay environment.
 */
describe("handshake reassembler (property)", propertyOptions(), () => {
  const { cases, seedSelected, steps, title } = propertySeeds(
    "WERIFT_DTLS_REASSEMBLER",
    { seeds: 200, steps: 80 },
  );
  const coverage = {
    completed: 0,
    unfragmented: 0,
    expired: 0,
    outlivedDefault: 0,
    restarted: 0,
    scopesApart: 0,
  };

  test.each(cases)(
    title(
      "delivers each scope's message once its bytes are covered, expires partial messages after their lifetime, restarts on a contradicting new attempt",
    ),
    ({ seed }) => {
      // Arrange: 同じ形で scope だけが違うメッセージと、それぞれのモデル（現在の試行・受信済みバイト・作成時刻）
      const random = seededRandom(seed);
      let now = 0;
      const reassembler = new HandshakeReassembler({
        maxEntries: 1_000,
        maxBufferedBytes: 1 << 30,
        maxRangesPerMessage: 100_000,
        entryLifetimeMs: DEFAULT_LIFETIME_MS,
        onFull: "refuse-new",
        lifetimeFrom: "create",
        onInvalidFragment: "drop-fragment",
        now: () => now,
      });
      const slots = drawSlots(random);
      const models = slots.map((slot) => ({
        slot,
        body: randomBody(random, slot.length),
        received: undefined as boolean[] | undefined,
        createdAt: 0,
      }));
      type Model = (typeof models)[number];
      const add = (slot: Slot, body: Buffer, [start, end]: [number, number]) =>
        reassembler.addFrom(
          new FragmentedHandshake(
            HandshakeType.client_hello_1,
            slot.length,
            slot.messageSeq,
            start,
            end - start,
            body.subarray(start, end),
          ),
          slot.epoch,
          {
            key: slot.scope ?? "-",
            wireBytes: 25 + end - start,
            scope: slot.scope,
            lifetimeMs: slot.lifetimeMs,
            restartOnConflict: slot.restartOnConflict,
          },
        );
      const lifetimeOf = (m: Model) => m.slot.lifetimeMs ?? DEFAULT_LIFETIME_MS;

      for (let step = 0; step < steps; step++) {
        now += drawClockStep(random);
        // モデル: 寿命を過ぎた部分メッセージは次の add で消える
        for (const m of models) {
          if (!m.received) continue;
          if (now - m.createdAt > lifetimeOf(m)) {
            coverage.expired++;
            m.received = undefined;
          } else if (now - m.createdAt > DEFAULT_LIFETIME_MS) {
            coverage.outlivedDefault++;
          }
        }
        const m = random.pick(models);
        let range = drawRange(random, m.slot.length);
        // 新しい試行: 受信済みバイトと重なり、すべて食い違う断片から始める
        const covered = m.received?.flatMap((r, i) => (r ? [i] : [])) ?? [];
        if (
          m.slot.restartOnConflict &&
          covered.length > 0 &&
          random.chance(0.1)
        ) {
          m.body = Buffer.from(m.body.map((b) => b ^ 0xff));
          const at = random.pick(covered);
          range = [
            random.int(0, at + 1),
            random.int(at + 1, m.slot.length + 1),
          ];
          if (range[1] - range[0] < m.slot.length) {
            coverage.restarted++;
            m.received = new Array(m.slot.length).fill(false);
            m.createdAt = now;
          }
        }

        // Act: 断片を 1 つ渡す
        const result = add(m.slot, m.body, range);

        // Assert: 分割なしのメッセージはそのまま届き、同じ scope の部分メッセージだけが消える
        const [start, end] = range;
        if (start === 0 && end === m.slot.length) {
          coverage.unfragmented++;
          expect(result.message?.fragment.equals(m.body)).toBe(true);
          m.received = undefined;
        } else {
          if (!m.received) {
            m.received = new Array(m.slot.length).fill(false);
            m.createdAt = now;
          }
          for (let i = start; i < end; i++) m.received[i] = true;
          // Assert: 全バイトがそろったときだけ、そのバイト列で 1 回だけ届く
          if (m.received.every(Boolean)) {
            coverage.completed++;
            if (models.some((o) => o !== m && o.received)) {
              coverage.scopesApart++;
            }
            expect(result.message?.fragment.equals(m.body)).toBe(true);
            m.received = undefined;
          } else {
            expect(result.message).toBeUndefined();
          }
        }
        // Assert: 部分メッセージの数と確保バイト数がモデルと一致する
        const partial = models.filter((o) => o.received);
        expect(reassembler.size).toBe(partial.length);
        expect(reassembler.bufferedBytes).toBe(
          partial.reduce((n, o) => n + o.slot.length, 0),
        );
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds completed, delivered unfragmented, expired, outlived the default lifetime, restarted and kept scopes apart",
    () => {
      // Assert: 各オラクルが少なくとも 1 回は働いた
      for (const [name, n] of Object.entries(coverage)) {
        expect(n, name).toBeGreaterThan(0);
      }
      expect(LONG_LIFETIME_MS).toBeGreaterThan(DEFAULT_LIFETIME_MS);
    },
  );
});
