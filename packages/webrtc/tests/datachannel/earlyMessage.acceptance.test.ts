import { describe, expect, test, vi } from "vitest";

import { waitForChannelState } from "../negotiation/harness/negotiationTransactionUtils";
import {
  channelAwaitingAck,
  MESSAGE_NOTIFICATIONS,
  OPEN_NOTIFICATIONS,
  settleSctpDeliveries,
} from "./dataChannelFlowUtils";

/**
 * Acceptance test of ticket 66b2590c: on a DataChannel werift created (it
 * sent the DCEP DATA_CHANNEL_OPEN), a peer message that overtakes the
 * DATA_CHANNEL_ACK opens the channel before it is delivered (RFC 8832 §6,
 * W3C webrtc-pc §6.2.8), and werift's own messages go out ordered until the
 * ACK or a peer message arrives. Two connected werift peers on real sockets;
 * only the ACK of the answering side is held until `acks.release()`.
 */
describe("acceptance: a message before the DATA_CHANNEL_ACK opens the channel first", () => {
  test("6章 1: ACK より先に届いたメッセージは open の後に届き、後から届いた ACK で open は再通知されない", async () => {
    // Arrange: werift が作った unordered channel。相手は open 済みで、ACK だけを止めている。
    const pair = await channelAwaitingAck({ ordered: false });
    const received: unknown[] = [];
    pair.local.addEventListener("message", (e: { data: unknown }) =>
      received.push(e.data),
    );
    try {
      // Assert: 前提として、ACK を待つ channel は connecting のまま。
      expect(pair.local.readyState).toBe("connecting");

      // Act: 相手が ondatachannel 直後のように unordered で送る (ACK を追い越す)。
      pair.remote.send("early");

      // Assert: open の通知がすべて message より先に来て、message の時点で channel は open。
      await vi.waitFor(() =>
        expect(pair.events).toEqual([
          ...OPEN_NOTIFICATIONS,
          ...MESSAGE_NOTIFICATIONS,
        ]),
      );
      expect(received).toEqual(["early"]);

      // Act: 止めていた ACK を届ける。
      pair.acks.release();
      await settleSctpDeliveries();

      // Assert: open は二度通知されず、channel は open のまま。
      expect(pair.events).toEqual([
        ...OPEN_NOTIFICATIONS,
        ...MESSAGE_NOTIFICATIONS,
      ]);
      expect(pair.local.readyState).toBe("open");
    } finally {
      await pair.close();
    }
  });

  test.each([
    { completedBy: "ACK", complete: (p: Pair) => p.acks.release() },
    { completedBy: "peer message", complete: (p: Pair) => p.remote.send("x") },
  ])(
    "6章 3: unordered channel は ACK かメッセージを受けるまで ordered で送り、$completedBy の後は unordered で送る",
    async ({ complete }) => {
      // Arrange: werift が作った unordered channel。ACK を止めている。
      const pair = await channelAwaitingAck({ ordered: false });
      try {
        // Act: ハンドシェイクが終わる前に送る。
        pair.local.send("before");

        // Assert: OPEN を追い越さないよう ordered で SCTP に渡る。
        expect(pair.sends.map((s) => [s.data, s.ordered])).toEqual([
          ["before", true],
        ]);

        // Act: ACK か相手のメッセージでハンドシェイクを終え、もう一度送る。
        complete(pair);
        await waitForChannelState(pair.local, "open");
        await vi.waitFor(() =>
          expect(
            (pair.pc1.sctpTransport as any).awaitingDcepAck.has(pair.local),
          ).toBe(false),
        );
        pair.local.send("after");

        // Assert: 以後は channel の設定どおり unordered で渡る。
        expect(pair.sends.map((s) => [s.data, s.ordered])).toEqual([
          ["before", true],
          ["after", false],
        ]);
      } finally {
        pair.acks.release();
        await pair.close();
      }
    },
  );

  test("6章 2: open リスナーが channel を閉じたら、そのメッセージは届かない", async () => {
    // Arrange: ACK を止めた channel。open リスナーが channel を閉じる。
    const pair = await channelAwaitingAck({ ordered: false });
    pair.local.onopen = () => pair.local.close();
    try {
      // Act: 相手のメッセージが ACK より先に届く。
      pair.remote.send("early");
      await waitForChannelState(pair.local, "closed");

      // Assert: open は通知されたが、閉じた channel に message は通知されず、統計も増えない。
      expect(pair.events).toContain("stateChange:open");
      expect(pair.events.filter((e) => e.includes("essage"))).toEqual([]);
      expect(pair.local.messagesReceived).toBe(0);
    } finally {
      pair.acks.release();
      await pair.close();
    }
  });
});

type Pair = Awaited<ReturnType<typeof channelAwaitingAck>>;
