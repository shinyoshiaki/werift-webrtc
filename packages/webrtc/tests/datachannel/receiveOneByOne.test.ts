import { describe, expect, test } from "vitest";

import type { RTCDataChannel } from "../../src";
import {
  awaitMessage,
  createLocalPeerConnection,
  exchangeIceCandidates,
  exchangeOfferAnswer,
} from "../utils";
import { openChannelPair } from "./dataChannelFlowUtils";

const next = {
  "onMessage.asPromise()": async (channel: RTCDataChannel) =>
    (await channel.onMessage.asPromise())[0],
  "addEventListener once": (channel: RTCDataChannel) =>
    new Promise<string | Buffer>((resolve) =>
      channel.addEventListener("message", ({ data }) => resolve(data as any), {
        once: true,
      }),
    ),
  // onMessage と addEventListener の両方を Promise.all で待つヘルパー
  awaitMessage,
};
const messages = ["1", "2", "3", "4", "5"];

describe("receiving one message at a time", () => {
  test.each(Object.keys(next) as (keyof typeof next)[])(
    "messages sent in one tick all reach a receiver that waits with %s",
    async (name) => {
      // Arrange: open 済みのチャネル
      const { local, remote, close } = await openChannelPair();
      try {
        // Act: 同じ tick で送り、1 件受けるたびに次を待つ
        for (const message of messages) local.send(message);
        const received: unknown[] = [];
        for (const _ of messages) received.push(await next[name](remote));

        // Assert: 1 件も失わず、送った順に届く
        expect(received).toEqual(messages);
      } finally {
        await close();
      }
    },
  );

  test("messages sent on open all reach a receiver that awaits onDataChannel first", async () => {
    // Arrange: open と同時に続けて送る側と、チャネルの通知を待つ受信側
    const pc1 = createLocalPeerConnection();
    const pc2 = createLocalPeerConnection();
    try {
      const local = pc1.createDataChannel("dc");
      local.onopen = () => {
        for (const message of messages) local.send(message);
      };
      const receiving = (async () => {
        const [remote] = await pc2.onDataChannel.asPromise();
        const received: unknown[] = [];
        for (const _ of messages) {
          received.push(await next["onMessage.asPromise()"](remote));
        }
        return received;
      })();

      // Act: 接続する
      exchangeIceCandidates(pc1, pc2);
      await exchangeOfferAnswer(pc1, pc2);

      // Assert: 1 件も失わず、送った順に届く
      expect(await receiving).toEqual(messages);
    } finally {
      await pc1.close();
      await pc2.close();
    }
  });
});
