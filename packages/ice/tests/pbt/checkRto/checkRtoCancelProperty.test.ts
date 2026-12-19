import { afterEach, describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  connectivityCheckLifetimeMs,
  connectivityCheckTransactionOptions,
} from "../../../src/connectivityCheck";
import { TransactionCancelled } from "../../../src/exceptions";
import { classes, methods } from "../../../src/stun/const";
import { Message } from "../../../src/stun/message";
import { Transaction } from "../../../src/stun/transaction";

/**
 * Seeded cancellation property of a connectivity check transaction: with a
 * random RTO config and cancel time drawn from the seed, no retransmission
 * is sent after cancel and the transaction settles with
 * `TransactionCancelled` (fake timers).
 *
 * CI runs `WERIFT_ICE_CHECK_RTO_CANCEL_SEEDS` (default 8) seeds from
 * `WERIFT_ICE_CHECK_RTO_CANCEL_SEED` (default 1). A failing title prints the
 * replay environment.
 */
afterEach(() => {
  vi.useRealTimers();
});

describe(
  "connectivity check transaction cancellation property",
  propertyOptions(),
  () => {
    const { cases, replay, title } = propertySeeds(
      "WERIFT_ICE_CHECK_RTO_CANCEL",
      { seeds: 8 },
    );

    test.each(cases)(
      title(
        "no retransmission is sent after a transaction is cancelled at a seeded time",
      ),
      async ({ seed }) => {
        vi.useFakeTimers();
        // Arrange: seed から RTO と cancel 時刻を引く。
        const random = seededRandom(seed);
        const options = connectivityCheckTransactionOptions({
          transport: "udp",
          load: random.int(0, 10),
          pairRtt: random.chance(0.5)
            ? Math.round(random.between(0.05, 3) * 1000) / 1000
            : undefined,
          config: {
            initialMs: random.int(100, 500),
            maxMs: random.int(500, 2000),
            retransmissions: random.int(1, 5),
          },
        });
        const lifetime = connectivityCheckLifetimeMs(options);
        const cancelAt = random.int(1, Math.max(1, lifetime - 1));
        const sentAt: number[] = [];
        const protocol = {
          sendStun: async () => {},
          sendData: async () => {},
        };
        protocol.sendStun = async () => {
          sentAt.push(Date.now());
        };
        const transaction = new Transaction(
          new Message(methods.BINDING, classes.REQUEST),
          ["127.0.0.1", 9],
          protocol as any,
          options,
        );

        // Act: transaction を開始し、seed の時刻で cancel する。
        const running = transaction.run();
        const rejection = running.catch((error) => error);
        await vi.advanceTimersByTimeAsync(cancelAt);
        const beforeCancel = sentAt.length;
        transaction.cancel();
        await vi.advanceTimersByTimeAsync(lifetime + 1000);

        // Assert: cancel 後に送信は増えず、TransactionCancelled で終わる。
        expect(sentAt.length, replay(seed)).toBe(beforeCancel);
        expect(
          sentAt.every((at) => at <= sentAt[0]! + cancelAt),
          replay(seed),
        ).toBe(true);
        expect(await rejection).toBeInstanceOf(TransactionCancelled);
      },
    );
  },
);
