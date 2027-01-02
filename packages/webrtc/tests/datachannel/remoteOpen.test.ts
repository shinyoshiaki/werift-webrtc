import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  type RTCDataChannel,
  RTCDataChannelEvent,
  type RTCPeerConnectionConfig,
} from "../../src";
import {
  announcingPeers,
  closed,
  recordLifecycle,
  settleSctpDeliveries,
} from "./dataChannelFlowUtils";

const waitOptions = { timeout: 5_000, interval: 10 };

const configs: { name: string; config: RTCPeerConnectionConfig }[] = [
  { name: "default", config: {} },
  { name: "compatibility: standard", config: { compatibility: "standard" } },
];
const cases = configs.flatMap((c) =>
  (["before-connect", "after-connect"] as const).map((timing) => ({
    ...c,
    timing,
  })),
);

/**
 * W3C webrtc-pc "announcing a data channel instance" / "announcing a data
 * channel as open": a channel the peer created is `open` when `datachannel`
 * fires, and its open notifications follow after the handlers.
 */
describe.each(cases)(
  "datachannel/a channel the peer announced ($name, created $timing)",
  ({ config, timing }) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    beforeEach(() => {
      unhandled.length = 0;
      process.on("unhandledRejection", onUnhandled);
    });
    afterEach(() => {
      process.off("unhandledRejection", onUnhandled);
    });

    test("readyState is open and open has not fired yet in every datachannel notification", async () => {
      // Arrange: 3 つの通知経路で、開始時の readyState とそれまでの open 通知を記録する
      const { pc2, announce, close } = await announcingPeers(timing, config);
      try {
        const seen: string[] = [];
        let events: string[] | undefined;
        const record = (via: string, channel: RTCDataChannel) => {
          events ??= recordLifecycle(channel);
          seen.push(`${via}:${channel.readyState}:${events.length}`);
        };
        pc2.onDataChannel.subscribe((c) => record("onDataChannel", c));
        pc2.ondatachannel = ({ channel }) => record("ondatachannel", channel);
        pc2.addEventListener("datachannel", ({ channel }: any) =>
          record("listener", channel),
        );

        // Act: 相手が channel を作る
        await announce();
        await vi.waitFor(() => expect(events).toContain("open"), waitOptions);

        // Assert: どの経路でも open で、その時点では何も発火していない
        expect(seen.sort()).toEqual([
          "listener:open:0",
          "onDataChannel:open:0",
          "ondatachannel:open:0",
        ]);
      } finally {
        await close();
      }
    });

    test("ondatachannel and the listener receive one RTCDataChannelEvent", async () => {
      // Arrange: ハンドラー属性とリスナーが受け取るイベントを記録する
      const { pc2, announce, close } = await announcingPeers(timing, config);
      try {
        const events: unknown[] = [];
        let announced: RTCDataChannel | undefined;
        pc2.onDataChannel.subscribe((channel) => (announced = channel));
        pc2.ondatachannel = (event) => events.push(event);
        pc2.addEventListener("datachannel", (event: unknown) =>
          events.push(event),
        );

        // Act: 相手が channel を作る
        await announce();
        await vi.waitFor(() => expect(events).toHaveLength(2), waitOptions);

        // Assert: 両方とも同じ RTCDataChannelEvent で、channel を持つ
        const [event] = events as RTCDataChannelEvent[];
        expect(events[1]).toBe(event);
        expect(event).toBeInstanceOf(RTCDataChannelEvent);
        expect(event).toBeInstanceOf(Event);
        expect(event.type).toBe("datachannel");
        expect(event.channel).toBe(announced);
      } finally {
        await close();
      }
    });

    test("a message sent in the handler after checking readyState arrives", async () => {
      // Arrange: ブラウザ向けのコードと同じく、open を確認してから送る
      const { pc2, announce, close } = await announcingPeers(timing, config);
      try {
        pc2.ondatachannel = ({ channel }) => {
          if (channel.readyState === "open") channel.send("sync");
          channel.onopen = () => channel.send("ack");
        };

        // Act: 相手が channel を作る
        const { received } = await announce();
        await vi.waitFor(() => expect(received).toContain("ack"), waitOptions);

        // Assert: ハンドラー内の送信が先に届く
        expect(received).toEqual(["sync", "ack"]);
      } finally {
        await close();
      }
    });

    test("stateChange / stateChanged listeners added in the handler receive open once", async () => {
      // Arrange: ハンドラー内で同期に登録する
      const { pc2, announce, close } = await announcingPeers(timing, config);
      try {
        let events: string[] = [];
        pc2.ondatachannel = ({ channel }) => {
          events = recordLifecycle(channel);
        };

        // Act: 相手が channel を作る
        await announce();
        await vi.waitFor(() => expect(events).toContain("open"), waitOptions);
        await settleSctpDeliveries(50);

        // Assert: それぞれ 1 回ずつ、open イベントより先に届く
        expect(events).toEqual([
          "stateChange:open",
          "stateChanged:open",
          "open",
        ]);
      } finally {
        await close();
      }
    });

    test.each(["sync", "microtask", "await"] as const)(
      "onopen set by %s registration fires once, before the first message",
      async (registration) => {
        // Arrange: onopen を同期 / microtask / datachannel の await 後に登録する
        const { pc2, announce, close } = await announcingPeers(timing, config);
        try {
          const events: string[] = [];
          const listen = (channel: RTCDataChannel) => {
            channel.onopen = () => events.push("open");
            channel.onmessage = ({ data }) => events.push(`message:${data}`);
          };
          const announced = new Promise<RTCDataChannel>((resolve) => {
            pc2.ondatachannel = ({ channel }) => {
              if (registration === "sync") listen(channel);
              if (registration === "microtask") {
                queueMicrotask(() => listen(channel));
              }
              resolve(channel);
            };
          });
          const awaited = announced.then((channel) => {
            if (registration === "await") listen(channel);
          });

          // Act: 相手が channel を作り、open になる前に最初のメッセージを積む
          const { opener } = await announce();
          opener.send("first");
          await awaited;
          await vi.waitFor(
            () => expect(events).toContain("message:first"),
            waitOptions,
          );
          await settleSctpDeliveries(50);

          // Assert: open は 1 回だけ、最初のメッセージより先に届く
          expect(events).toEqual(["open", "message:first"]);
        } finally {
          await close();
        }
      },
    );

    test.each([{ messages: ["last words"] }, { messages: [] }])(
      "close() in the handler fires neither stateChange(open) nor open (sent before: $messages)",
      async ({ messages }) => {
        // Arrange: ハンドラー内で (送信して) すぐ閉じる
        const { pc2, announce, close } = await announcingPeers(timing, config);
        try {
          let events: string[] = [];
          const remoteClosed = new Promise<void>((resolve) => {
            pc2.ondatachannel = ({ channel }) => {
              events = recordLifecycle(channel);
              for (const message of messages) channel.send(message);
              channel.close();
              void closed(channel).then(resolve);
            };
          });

          // Act: 相手が channel を作り、両端が閉じるのを待つ
          const { opener, states, errors, received } = await announce();
          await Promise.all([remoteClosed, closed(opener)]);
          await settleSctpDeliveries(50);

          // Assert: 閉じた側に open は出ず、送信分は届き、相手側は開いてから閉じる
          expect(events).toEqual([
            "stateChange:closing",
            "stateChanged:closing",
            "stateChange:closed",
            "stateChanged:closed",
            "close",
          ]);
          expect(received).toEqual(messages);
          expect(states).toEqual(["connecting", "open", "closing", "closed"]);
          expect(errors).toEqual([]);
          expect(unhandled).toEqual([]);
        } finally {
          await close();
        }
      },
    );

    test("close() in a stateChange(open) listener: open does not fire", async () => {
      // Arrange: ハンドラー内で登録した stateChange の購読者が閉じる
      const { pc2, announce, close } = await announcingPeers(timing, config);
      try {
        let events: string[] = [];
        const remoteClosed = new Promise<void>((resolve) => {
          pc2.ondatachannel = ({ channel }) => {
            events = recordLifecycle(channel);
            channel.stateChange.subscribe((state) => {
              if (state === "open") channel.close();
            });
            void closed(channel).then(resolve);
          };
        });

        // Act: 相手が channel を作り、両端が閉じるのを待つ
        const { opener } = await announce();
        await Promise.all([remoteClosed, closed(opener)]);
        await settleSctpDeliveries(50);

        // Assert: open イベントは出ず、close で終わる
        expect(events).not.toContain("open");
        expect(events.at(-1)).toBe("close");
      } finally {
        await close();
      }
    });

    test("pc.close() in the handler fires neither stateChange(open) nor open", async () => {
      // Arrange: ハンドラー内で PeerConnection を閉じる
      const { pc2, announce, close } = await announcingPeers(timing, config);
      try {
        let events: string[] = [];
        const remoteClosed = new Promise<RTCDataChannel>((resolve) => {
          pc2.ondatachannel = ({ channel }) => {
            events = recordLifecycle(channel);
            void pc2.close();
            void closed(channel).then(() => resolve(channel));
          };
        });

        // Act: 相手が channel を作る
        await announce();
        const channel = await remoteClosed;
        await settleSctpDeliveries(50);

        // Assert: closed だけが通知される
        expect(events).toEqual([
          "stateChange:closed",
          "stateChanged:closed",
          "close",
        ]);
        expect(channel.readyState).toBe("closed");
        expect(unhandled).toEqual([]);
      } finally {
        await close();
      }
    });

    test("a throwing datachannel listener stops neither later listeners nor the open on both ends", async () => {
      // Arrange: 各経路の先頭のリスナーが例外を投げる
      const { pc2, announce, close } = await announcingPeers(timing, config);
      try {
        const fail = () => {
          throw new Error("listener failed");
        };
        pc2.onDataChannel.subscribe(fail);
        pc2.ondatachannel = fail;
        pc2.addEventListener("datachannel", fail);
        let events: string[] = [];
        pc2.addEventListener("datachannel", ({ channel }: any) => {
          events = recordLifecycle(channel);
        });

        // Act: 相手が channel を作る
        const { opener, states } = await announce();
        await vi.waitFor(() => {
          expect(events).toContain("open");
          expect(opener.readyState).toBe("open");
        }, waitOptions);

        // Assert: 後続リスナーに通知がそろって届き、作成側は connecting から ACK で open になる
        expect(events).toEqual([
          "stateChange:open",
          "stateChanged:open",
          "open",
        ]);
        expect(states).toEqual(["connecting", "open"]);
      } finally {
        await close();
      }
    });
  },
);

// W3C RTCDataChannelEventInit: `channel` is a required member
test("datachannel/RTCDataChannelEvent requires a channel", () => {
  // Act / Assert: channel がない初期化は TypeError になる
  expect(() => new RTCDataChannelEvent("datachannel", {} as never)).toThrow(
    TypeError,
  );
});
