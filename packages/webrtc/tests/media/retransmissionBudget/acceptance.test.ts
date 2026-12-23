import { setTimeout } from "node:timers/promises";
import { describe, expect, test, vi } from "vitest";

import { RtpReceivePacketType } from "../../../src";
import { connectVideoRelay } from "../retransmissionHistoryTestUtils";

/**
 * `retransmissionBudget` between two real werift peers over ICE / DTLS / SRTP
 * with the receiver's own NACKs; only the loss is injected.
 */
describe("acceptance: retransmissionBudget over a real connection", () => {
  test("予算内の欠落は RTX で回復し、予算を超える欠落は容量の分だけ回復する", async () => {
    // Arrange: 上限 200 kbps (容量 12,500 B、1200 B の再送 10 個分)、RTT 連動の間隔、期限 2 秒
    const relay = await connectVideoRelay(
      { maxPackets: 1024, minRetransmitIntervalRtt: 1 },
      { bitrateRatio: 0.5, maxBitrateBps: 200_000, maxPacketAgeMs: 2000 },
    );
    const small = [100, 101, 102, 103, 104];
    const large = Array.from({ length: 60 }, (_, i) => 300 + i);

    try {
      // Act: 予算内 (5 個) のバースト損失を含むメディアを送る
      relay.lose(small);
      await relay.send(200);

      // Assert: すべて再送として受信側の track に届く
      await vi.waitFor(
        () =>
          expect(small.map((i) => relay.received.get(i))).toEqual(
            small.map(() => RtpReceivePacketType.retransmission),
          ),
        { timeout: 5000 },
      );
      expect(
        relay.sender.getRetransmissionBudgetStats().allowedPackets,
      ).toBeGreaterThanOrEqual(small.length);

      // Act: 予算を大きく超える 60 個のバースト損失
      const startedAt = performance.now();
      const { allowedBytes: before } =
        relay.sender.getRetransmissionBudgetStats();
      relay.lose(large);
      await relay.send(300);
      await setTimeout(300);

      // Assert: 一部だけが回復し、許可した再送は「上限 × 期間 + 容量」に収まる
      const stats = relay.sender.getRetransmissionBudgetStats();
      const seconds = (performance.now() - startedAt) / 1000;
      const recovered = large.filter((i) => relay.received.has(i)).length;
      expect(recovered).toBeGreaterThan(0);
      expect(recovered).toBeLessThan(large.length);
      expect(stats.droppedPackets).toBeGreaterThan(0);
      expect(stats.allowedBytes - before).toBeLessThanOrEqual(
        25_000 * seconds + 12_500,
      );
      // Assert: 失われていない新規メディアはすべて届く
      const missing = Array.from({ length: 500 }, (_, i) => i).filter(
        (i) => !relay.received.has(i),
      );
      expect(missing.every((i) => large.includes(i))).toBe(true);
    } finally {
      await relay.close();
    }
  });
});
