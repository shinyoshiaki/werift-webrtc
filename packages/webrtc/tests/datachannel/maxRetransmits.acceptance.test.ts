import { describe, expect, test, vi } from "vitest";

import { injectDataLoss, openChannelPair } from "./dataChannelFlowUtils";

/**
 * Acceptance test of ticket 064f02f3: a message lost on a DataChannel created
 * with `maxRetransmits: 0` is never resent; the sender skips it with a
 * FORWARD-TSN, so later messages keep arriving (ordered channels do not stall).
 * A channel without `maxRetransmits` still resends and delivers it. Real peer
 * connections; only the first SCTP DATA packet after the channel opens is lost.
 */
describe("acceptance: maxRetransmits: 0 drops a lost message instead of resending it", () => {
  test.each([
    {
      mode: "unordered, maxRetransmits: 0",
      options: { ordered: false, maxRetransmits: 0 },
      delivered: ["next", "after"],
      resent: false,
    },
    {
      mode: "ordered, maxRetransmits: 0",
      options: { ordered: true, maxRetransmits: 0 },
      delivered: ["next", "after"],
      resent: false,
    },
    {
      mode: "reliable (maxRetransmits 未指定)",
      options: { ordered: true },
      delivered: ["lost", "next", "after"],
      resent: true,
    },
  ])(
    "($mode) 完了条件: 失われたメッセージは再送されず後続が届く / 未指定なら再送されて届く",
    async ({ options, delivered, resent }) => {
      const { pc1, local, remote, close } = await openChannelPair(options);
      const received: string[] = [];
      remote.onMessage.subscribe((data) => received.push(data.toString()));
      const loss = injectDataLoss(pc1, (index) => index === 0);

      try {
        // Act: 1 件目をネットワークで失わせ、続けて 2 件目を送る。
        local.send("lost");
        await vi.waitFor(() => expect(loss.dropped).toBe(1));
        local.send("next");

        // Act: 送信側が失われたメッセージを処理する (FORWARD-TSN で飛ばす、または再送する) まで待つ。
        await vi.waitFor(
          () => expect(loss.forwardTsns + loss.dataPackets).toBeGreaterThan(2),
          { timeout: 10_000 },
        );

        // Assert: 再送制限 0 なら DATA は 2 パケットのまま (再送なし) で FORWARD-TSN が出る。未指定なら再送し FORWARD-TSN は出ない。
        expect(loss.dataPackets > 2).toBe(resent);
        expect(loss.forwardTsns > 0).toBe(!resent);

        // Act: 3 件目を送る (送信側が詰まっていないことの確認)。
        local.send("after");

        // Assert: 受信アプリには期待どおりのメッセージだけが、この順で届く (失われた古いメッセージが後から届かない)。
        await vi.waitFor(() => expect(received).toContain("after"), {
          timeout: 5_000,
        });
        expect(received).toEqual(delivered);
      } finally {
        await close();
      }
    },
    30_000,
  );
});
