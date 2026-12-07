import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { SessionType } from "../../../src/cipher/suites/abstract";
import {
  DTLS12_MAX_RECORD_SEQUENCE,
  DtlsContext,
} from "../../../src/context/dtls";

/**
 * DTLS 1.2 record sequence number property (RFC 6347 §4.1): for random
 * operation sequences on `DtlsContext` (allocate, peek, continue from a
 * number, switch the write epoch), every epoch numbers its records from 0,
 * each allocation is the next number of its epoch only, continuing from a
 * number never moves an epoch back, and the 48-bit space is never exceeded
 * (allocation past the last number throws). Checked against a model of the
 * last number sent per epoch.
 *
 * CI runs `WERIFT_DTLS_RECORD_SEQUENCE_SEEDS` (default 200) seeds from
 * `WERIFT_DTLS_RECORD_SEQUENCE_SEED` (default 1), `WERIFT_DTLS_RECORD_SEQUENCE_STEPS`
 * (default 60) operations each. A failing title prints the replay environment.
 */
describe(
  "DTLS 1.2 record sequence numbers per epoch (property)",
  propertyOptions(),
  () => {
    const { cases, seedSelected, steps, title } = propertySeeds(
      "WERIFT_DTLS_RECORD_SEQUENCE",
      { seeds: 200, steps: 60 },
    );
    const coverage = { fromZero: 0, refusedBack: 0, exhausted: 0 };

    test.each(cases)(
      title(
        "every epoch counts from 0, allocations follow the model, continuing never moves back, the 48-bit space never wraps",
      ),
      ({ seed }) => {
        // Arrange: まだ何も送っていない context と、epoch ごとの最後の番号のモデル
        const random = seededRandom(seed);
        const dtls = new DtlsContext({} as any, SessionType.CLIENT);
        const last = new Map<number, number>();
        const lastOf = (epoch: number) => last.get(epoch) ?? -1;

        for (let step = 0; step < steps; step++) {
          const epoch = random.int(0, 3);
          const op = random.int(0, 5);
          if (op === 0) {
            // Act: 書き込み epoch を切り替える
            dtls.epoch = epoch;
            // Assert: 現在の epoch の最後の番号はモデルと同じ
            expect(dtls.recordSequenceNumber).toBe(lastOf(epoch));
          } else if (op === 1) {
            // Act / Assert: 次の番号の先読みはモデルの次の番号で、何も変えない
            expect(dtls.peekNextRecordSequenceNumber(epoch)).toBe(
              lastOf(epoch) + 1,
            );
          } else if (op === 2) {
            // Act: 小さい番号・大きい番号・48 bit の末尾近くからの続番を指示する
            const next = random.pick([
              () => random.int(0, Math.max(1, lastOf(epoch) + 1)),
              () => lastOf(epoch) + 1 + random.int(0, 70_000),
              () => DTLS12_MAX_RECORD_SEQUENCE - random.int(0, 3),
            ])();
            if (next - 1 < lastOf(epoch)) coverage.refusedBack++;
            dtls.continueRecordSequenceFrom(epoch, next);
            // Assert: 番号は戻らない
            last.set(epoch, Math.max(lastOf(epoch), next - 1));
            expect(dtls.peekNextRecordSequenceNumber(epoch)).toBe(
              lastOf(epoch) + 1,
            );
          } else {
            // Act: 番号を 1 つ振る（既定の引数では現在の書き込み epoch）
            const target = op === 3 ? epoch : dtls.epoch;
            const expected = lastOf(target) + 1;
            if (expected > DTLS12_MAX_RECORD_SEQUENCE) {
              // Assert: 48 bit を使い切った epoch は番号を作らず例外になる
              coverage.exhausted++;
              expect(() =>
                op === 3
                  ? dtls.nextRecordSequenceNumber(target)
                  : dtls.nextRecordSequenceNumber(),
              ).toThrow(`record sequence numbers of epoch ${target} exhausted`);
              continue;
            }
            if (expected === 0) coverage.fromZero++;
            // Assert: その epoch の次の番号だけが振られる
            expect(
              op === 3
                ? dtls.nextRecordSequenceNumber(target)
                : dtls.nextRecordSequenceNumber(),
            ).toBe(expected);
            last.set(target, expected);
          }
        }
        // Assert: どの epoch の次の番号もモデルと一致する（epoch は互いに独立）
        for (const epoch of [0, 1, 2]) {
          expect(dtls.peekNextRecordSequenceNumber(epoch)).toBe(
            lastOf(epoch) + 1,
          );
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds exercised a first number 0, a refused move back and an exhausted epoch",
      () => {
        // Assert: 各オラクルが少なくとも 1 回は働いた
        expect(coverage.fromZero).toBeGreaterThan(0);
        expect(coverage.refusedBack).toBeGreaterThan(0);
        expect(coverage.exhausted).toBeGreaterThan(0);
      },
    );
  },
);
