import { describe, expect, test, vi } from "vitest";

import { RtpReceivePacketType } from "../../../src";
import { connectVideoRelay } from "../retransmissionHistoryTestUtils";

/**
 * Acceptance test of ticket 75b344eb: with `retransmissionHistory` set on the
 * PeerConfig, a burst of video lost on the path is retransmitted over RTX and
 * reaches the receiving track even when the receiver's NACK arrives 400
 * packets later (past the old 128-packet cache); without it the behavior is
 * unchanged (not recovered). Two real werift peers over ICE / DTLS / SRTP and
 * the receiver's own NACK; only the loss and the NACK delay are injected.
 */
const burst = Array.from({ length: 10 }, (_, i) => 100 + i);

describe("acceptance: a late NACK after burst loss is recovered within the configured history", () => {
  test.each([
    {
      mode: "durationMs: 2000",
      options: { durationMs: 2000 },
      recovers: true,
    },
    { mode: "未指定 (既定 128 パケット)", options: undefined, recovers: false },
  ])(
    "($mode) 1章・完了条件: バースト損失の NACK が 400 パケット後に届いたとき、設定した履歴なら RTX で復旧し、既定では従来どおり復旧しない",
    async ({ options, recovers }) => {
      const relay = await connectVideoRelay(options);

      try {
        // Act: 長い RTT の経路で、パケット 100..109 が失われるバーストのあと 400 個送る。
        relay.holdNacks();
        relay.lose(burst);
        await relay.send(510);

        // Assert: 受信側はバーストを受け取っておらず、その NACK は経路上で待っている (前提)。
        await vi.waitFor(() => expect(relay.received.size).toBe(500), {
          timeout: 5000,
        });
        expect(burst.some((i) => relay.received.has(i))).toBe(false);
        expect(relay.heldNacks()).toBeGreaterThan(0);

        // Act: 止めていた NACK が送信側に届く。
        relay.releaseNacks();

        if (recovers) {
          // Assert: バーストすべてが再送として受信側の track に届き、映像の欠落が埋まる。
          await vi.waitFor(
            () =>
              expect(burst.map((i) => relay.received.get(i))).toEqual(
                burst.map(() => RtpReceivePacketType.retransmission),
              ),
            { timeout: 5000 },
          );
        } else {
          // Assert: 既定の履歴ではバーストはもう残っておらず (履歴のミスになり)、何も届かない。
          await vi.waitFor(
            () =>
              expect(
                relay.sender.getRetransmissionHistoryStats().misses,
              ).toBeGreaterThanOrEqual(burst.length),
            { timeout: 5000 },
          );
          expect(burst.some((i) => relay.received.has(i))).toBe(false);
        }

        // Assert: どちらの設定でも、履歴は上限 (既定 128 / 時間指定時 4096 パケット・8 MiB) を超えない。
        const { packets, bytes } = relay.sender.getRetransmissionHistoryStats();
        expect(packets).toBeLessThanOrEqual(recovers ? 4096 : 128);
        expect(bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      } finally {
        await relay.close();
      }
    },
  );
});
