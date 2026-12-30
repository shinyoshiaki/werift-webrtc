import { expect, test, vi } from "vitest";

import { collectChannelMessages } from "../utils";
import { openChannelPair } from "./dataChannelFlowUtils";

test("messages sent in the same tick are bundled into fewer packets than messages", async () => {
  // Arrange: open 済みのチャネルと、SCTP が下位層に渡すパケット数の記録
  const { local, remote, close } = await openChannelPair();
  const messages = Array.from({ length: 10 }, (_, i) => `message-${i}`);
  const sctp = (local as any).sctp.sctp;
  const send = vi.spyOn(sctp.transport, "send");
  try {
    const received = collectChannelMessages(remote, messages.length);

    // Act: 同じ tick で小さいメッセージを続けて送る
    for (const message of messages) local.send(message);
    const got = await received;

    // Assert: 順番どおりに届き、パケット数はメッセージ数の半分以下になる
    expect(got).toEqual(messages);
    expect(send.mock.calls.length).toBeGreaterThan(0);
    expect(send.mock.calls.length).toBeLessThanOrEqual(messages.length / 2);
  } finally {
    send.mockRestore();
    await close();
  }
});
