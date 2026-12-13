/**
 * RFC 8832 section 6 / W3C webrtc-pc 6.2.8: DATA_CHANNEL_ACK より先に届いた
 * ユーザーデータは、ハンドシェイクを完了させる (channel が open になってから
 * message が通知される)。ACK またはユーザーデータを受けるまで、OPEN を送った
 * 側はユーザーデータを ordered で送る。open でない channel には message を
 * 通知しない。
 */
import { describe, expect, test, vi } from "vitest";

import type { RTCPeerConnection } from "../../src";

import {
  createConnectedVideoPeers,
  waitForChannelState,
} from "../negotiation/harness/negotiationTransactionUtils";
import {
  blockDescriptionQueue,
  channelAwaitingAck,
  closed,
  expectBothWays,
  holdDcepAcks,
  holdRollbacks,
  injectDataLoss,
  MESSAGE_NOTIFICATIONS,
  negotiatedChannelsBeforeConnect,
  OPEN_NOTIFICATIONS,
  openChannelPair,
  peersBeforeConnect,
  pendingAssociationAwaitingAck,
  pendingRenegotiation,
  receiveRawMessage,
  recordMessageData,
  recordOpenAndMessages,
  recordUserDataSends,
  settleSctpDeliveries,
} from "./dataChannelFlowUtils";

const WEBRTC_STRING = 51;

describe("RFC 8832 section 6: a user message before the DATA_CHANNEL_ACK", () => {
  test.each([
    { name: "text", payload: "hello", bytes: 5 },
    { name: "binary", payload: Buffer.from([1, 2, 3]), bytes: 3 },
    { name: "empty string", payload: "", bytes: 0 },
    { name: "empty Buffer", payload: Buffer.alloc(0), bytes: 0 },
  ])(
    "a message arriving before the DATA_CHANNEL_ACK opens the channel first ($name)",
    async ({ payload, bytes }) => {
      // Arrange: ACK を保留したまま、OPEN を受けた側 (pc2) の unordered channel が open。
      const pair = await channelAwaitingAck({ ordered: false });
      try {
        expect(pair.local.readyState).toBe("connecting");

        // Act: pc2 から unordered でユーザーデータを送る (ACK より先に pc1 に届く)。
        pair.remote.send(payload);

        // Assert: open の通知がすべて message より先で、message の時点で open。
        await vi.waitFor(() =>
          expect(pair.events).toEqual([
            ...OPEN_NOTIFICATIONS,
            ...MESSAGE_NOTIFICATIONS,
          ]),
        );
        expect(pair.acks.held).toHaveLength(1);
        expect(pair.local.messagesReceived).toBe(1);
        expect(pair.local.bytesReceived).toBe(bytes);

        // Act: 保留していた ACK を届ける。
        pair.acks.release();
        await settleSctpDeliveries();

        // Assert: 後から届いた ACK で open は二度通知されない。
        expect(pair.events).toEqual([
          ...OPEN_NOTIFICATIONS,
          ...MESSAGE_NOTIFICATIONS,
        ]);
        expect(pair.local.readyState).toBe("open");
      } finally {
        await pair.close();
      }
    },
  );

  test("a lost DATA_CHANNEL_ACK packet: the peer's unordered message opens the channel, the retransmitted ACK changes nothing", async () => {
    // Arrange: pc2 が次に送る DATA パケット (= "early" の ACK) を落とす。
    const pair = await openChannelPair();
    const loss = injectDataLoss(pair.pc2, (index) => index === 0);
    const announced = new Promise<
      Parameters<Parameters<typeof pair.pc2.onDataChannel.subscribe>[0]>[0]
    >((resolve) =>
      pair.pc2.onDataChannel.subscribe((channel) => {
        if (channel.label === "early") resolve(channel);
      }),
    );
    const local = pair.pc1.createDataChannel("early", { ordered: false });
    const events = recordOpenAndMessages(local);
    try {
      const remote = await announced;
      await vi.waitFor(() => expect(loss.dropped).toBe(1));

      // Act: pc2 が ondatachannel 直後のように unordered で送る。
      remote.send("first");

      // Assert: ACK より先に届いたデータで open → message の順に通知される。
      await vi.waitFor(() =>
        expect(events).toEqual([
          ...OPEN_NOTIFICATIONS,
          ...MESSAGE_NOTIFICATIONS,
        ]),
      );

      // Act: SCTP が落ちた ACK を再送するまで待つ (T3-rtx は 1 秒以上)。
      await vi.waitFor(
        () => expect(loss.dataPackets).toBeGreaterThanOrEqual(3),
        { timeout: 5_000 },
      );
      await settleSctpDeliveries();

      // Assert: 再送された ACK で open は二度通知されない。
      expect(events).toEqual([...OPEN_NOTIFICATIONS, ...MESSAGE_NOTIFICATIONS]);
    } finally {
      await pair.close();
    }
  }, 15_000);
});

describe("RFC 8832 section 6: user messages are sent ordered until the ACK or a message is received", () => {
  test("an unordered channel sends ordered until the ACK arrives", async () => {
    // Arrange: ACK を保留した unordered channel。
    const pair = await channelAwaitingAck({ ordered: false });
    try {
      // Act: ACK 待ちの間に送る。
      pair.local.send("before-ack");

      // Assert: ACK 前は ordered で SCTP に渡る。
      expect(pair.sends).toEqual([
        expect.objectContaining({ data: "before-ack", ordered: true }),
      ]);

      // Act: ACK を届け、open の後に送る。
      pair.acks.release();
      await waitForChannelState(pair.local, "open");
      pair.local.send("after-ack");

      // Assert: ACK 後は設定どおり unordered。
      expect(pair.sends.map(({ data, ordered }) => [data, ordered])).toEqual([
        ["before-ack", true],
        ["after-ack", false],
      ]);
    } finally {
      await pair.close();
    }
  });

  test("an unordered channel sends unordered after a user message completed the handshake", async () => {
    // Arrange: ACK を保留した unordered channel。
    const pair = await channelAwaitingAck({ ordered: false });
    try {
      // Act: 相手のデータを先に受けて open にしてから送る。
      pair.remote.send("from-peer");
      await waitForChannelState(pair.local, "open");
      pair.local.send("after-data");

      // Assert: ユーザーデータの受信でハンドシェイクが完了し、ACK 前でも unordered。
      expect(pair.acks.held).toHaveLength(1);
      expect(pair.sends).toEqual([
        expect.objectContaining({ data: "after-data", ordered: false }),
      ]);
    } finally {
      pair.acks.release();
      await pair.close();
    }
  });

  test("the messages flushed with the OPEN when the association comes up are ordered", async () => {
    // Arrange: 接続前に unordered channel を作り、メッセージを積む。
    const peers = peersBeforeConnect();
    const local = peers.pc1.createDataChannel("queued", { ordered: false });
    local.send("queued");
    const sends = recordUserDataSends(peers.pc1);
    try {
      // Act: 接続し、OPEN と積んだメッセージを同じ flush で SCTP に渡す。
      await peers.connect();
      await waitForChannelState(local, "open");
      local.send("after-open");

      // Assert: OPEN と同じ flush のメッセージは ordered、open 後は unordered。
      expect(sends.map(({ data, ordered }) => [data, ordered])).toEqual([
        ["queued", true],
        ["after-open", false],
      ]);
    } finally {
      await peers.close();
    }
  });

  test.each([
    {
      name: "maxRetransmits",
      options: { ordered: false, maxRetransmits: 2 },
      expected: { maxRetransmits: 2, expiry: undefined },
    },
    {
      name: "maxPacketLifeTime",
      options: { ordered: false, maxPacketLifeTime: 1_000 },
      expected: { maxRetransmits: undefined, expiry: expect.any(Number) },
    },
  ])(
    "a partially reliable channel ($name) keeps its reliability before the ACK",
    async ({ options, expected }) => {
      // Arrange: ACK を保留した partially reliable の unordered channel。
      const pair = await channelAwaitingAck(options);
      try {
        // Act: ACK 待ちの間に送る。
        pair.local.send("pr");

        // Assert: ordered になるだけで、信頼性のパラメータはそのまま渡る。
        expect(pair.sends).toEqual([
          { data: "pr", ordered: true, ...expected },
        ]);
      } finally {
        await pair.close();
      }
    },
  );

  test("an ordered channel always sends ordered", async () => {
    // Arrange: ACK を保留した ordered channel。
    const pair = await channelAwaitingAck({ ordered: true });
    try {
      // Act: ACK の前後で送る。
      pair.local.send("before-ack");
      pair.acks.release();
      await waitForChannelState(pair.local, "open");
      pair.local.send("after-ack");

      // Assert: どちらも ordered。
      expect(pair.sends.map(({ ordered }) => ordered)).toEqual([true, true]);
    } finally {
      await pair.close();
    }
  });

  test("a negotiated unordered channel and a remote unordered channel send unordered from the start", async () => {
    // Arrange: negotiated の unordered channel と、相手が作った unordered channel。
    const pair = await channelAwaitingAck({ ordered: false });
    const negotiated = pair.pc2.createDataChannel("negotiated", {
      negotiated: true,
      id: 100,
      ordered: false,
    });
    pair.pc1.createDataChannel("negotiated", {
      negotiated: true,
      id: 100,
      ordered: false,
    });
    const remoteSends = recordUserDataSends(pair.pc2);
    try {
      await waitForChannelState(negotiated, "open");

      // Act: どちらも最初のメッセージを送る (OPEN を受けた側は ACK を保留中)。
      negotiated.send("negotiated");
      pair.remote.send("remote");

      // Assert: どちらも設定どおり unordered (OPEN を送っていないので ordered にしない)。
      expect(remoteSends.map(({ data, ordered }) => [data, ordered])).toEqual([
        ["negotiated", false],
        ["remote", false],
      ]);
    } finally {
      pair.acks.release();
      await pair.close();
    }
  });
});

describe("W3C webrtc-pc 6.2.8: no channel opens and no message is delivered where it must not", () => {
  test.each(["unknown stream", "unknown PPID"] as const)(
    "no channel opens and no message is delivered for $name",
    async (name) => {
      // Arrange: ACK を保留した channel。
      const pair = await channelAwaitingAck({ ordered: false });
      try {
        // Act: 未知の stream、または未知の PPID のユーザーデータを受ける。
        const receive =
          name === "unknown stream"
            ? (pair.local.sctp as any).datachannelReceive(
                999,
                WEBRTC_STRING,
                Buffer.from("x"),
              )
            : receiveRawMessage(pair.local, 9999, Buffer.from("x"));
        await expect(receive).resolves.toBeUndefined();

        // Assert: open にならず、message も通知されない。
        expect(pair.local.readyState).toBe("connecting");
        expect(pair.events).toEqual([]);

        // Act: その後に ACK を届ける。
        pair.acks.release();

        // Assert: ハンドシェイクは ACK で完了する。
        await waitForChannelState(pair.local, "open");
        expect(pair.events).toEqual([...OPEN_NOTIFICATIONS]);
      } finally {
        await pair.close();
      }
    },
  );

  test("a channel whose OPEN was not sent (reserved ID, no ID) or a negotiated channel before the association does not open on a message", async () => {
    // Arrange: 接続前の in-band channel (ID なし)、偶奇を決めた in-band channel (予約 ID)、negotiated channel。
    const peers = negotiatedChannelsBeforeConnect(4);
    const withoutId = peers.pc1.createDataChannel("without-id");
    const transport = (peers.pc2 as any).sctpManager.sctpTransport;
    transport.dtlsTransport.role = "client";
    const reserved = peers.pc2.createDataChannel("reserved");
    expect(reserved.id).toBe(0);
    const channels = [withoutId, reserved, peers.local];
    const events = channels.map(recordOpenAndMessages);
    try {
      // Act: それぞれに有効なユーザーデータを受ける。
      for (const channel of channels) {
        if (channel.id == undefined) {
          await expect(
            (channel.sctp as any).datachannelReceive(
              channel.id,
              WEBRTC_STRING,
              Buffer.from("x"),
            ),
          ).resolves.toBeUndefined();
        } else {
          await receiveRawMessage(channel, WEBRTC_STRING, Buffer.from("x"));
        }
      }

      // Assert: どれも connecting のままで、何も通知されない。
      expect(channels.map((c) => c.readyState)).toEqual([
        "connecting",
        "connecting",
        "connecting",
      ]);
      expect(events).toEqual([[], [], []]);
      expect(channels.map((c) => c.messagesReceived)).toEqual([0, 0, 0]);
    } finally {
      await peers.close();
    }
  });

  test("a closing or closed channel and a stopped transport do not open on a message", async () => {
    // Arrange: ACK を保留した channel を 3 つ用意する。
    const closing = await channelAwaitingAck({ ordered: false });
    const closedPair = await channelAwaitingAck({ ordered: false });
    const stopped = await channelAwaitingAck({ ordered: false });
    try {
      // Act: close() で closing にしたもの、相手の reset まで終えて closed にしたもの、transport を止めたものに受けさせる。
      closing.local.close();
      expect(closing.local.readyState).toBe("closing");
      await receiveRawMessage(closing.local, WEBRTC_STRING, Buffer.from("x"));

      const closedId = closedPair.local.id!;
      closedPair.local.close();
      await closed(closedPair.local);
      await (closedPair.local.sctp as any).datachannelReceive(
        closedId,
        WEBRTC_STRING,
        Buffer.from("x"),
      );

      stopped.local.sctp.markStopped();
      await receiveRawMessage(stopped.local, WEBRTC_STRING, Buffer.from("x"));

      // Assert: どれも open にならず、message も通知されない。
      for (const pair of [closing, closedPair, stopped]) {
        expect(pair.events).not.toContain("stateChange:open");
        expect(pair.events.filter((e) => e.includes("essage"))).toEqual([]);
        expect(pair.local.messagesReceived).toBe(0);
      }
    } finally {
      for (const pair of [closing, closedPair, stopped]) {
        pair.acks.release();
        await pair.close();
      }
    }
  });
});

describe("re-entrance from the open callbacks of an early message", () => {
  const closers = {
    "channel.close()": (pair: Awaited<ReturnType<typeof channelAwaitingAck>>) =>
      pair.local.close(),
    "pc.close()": (pair: Awaited<ReturnType<typeof channelAwaitingAck>>) =>
      pair.pc1.close(),
    "resetAssociation()": (
      pair: Awaited<ReturnType<typeof channelAwaitingAck>>,
    ) => pair.pc1.sctpTransport!.resetAssociation(),
  };
  const listeners = {
    onopen: (
      pair: Awaited<ReturnType<typeof channelAwaitingAck>>,
      run: () => void,
    ) => {
      pair.local.onopen = run;
    },
    'addEventListener("open")': (
      pair: Awaited<ReturnType<typeof channelAwaitingAck>>,
      run: () => void,
    ) => pair.local.addEventListener("open", run),
    stateChange: (
      pair: Awaited<ReturnType<typeof channelAwaitingAck>>,
      run: () => void,
    ) => {
      pair.local.stateChange.subscribe((state) => {
        if (state === "open") run();
      });
    },
  };
  const cases = Object.keys(closers).flatMap((closer) =>
    Object.keys(listeners).map((listener) => ({
      closer: closer as keyof typeof closers,
      listener: listener as keyof typeof listeners,
    })),
  );

  test.each(cases)(
    "$closer in $listener on the early open: the message is not delivered and nothing throws",
    async ({ closer, listener }) => {
      // Arrange: ACK を保留した channel の open コールバックで closer を呼ぶ。
      const pair = await channelAwaitingAck({ ordered: false });
      let closing: unknown;
      listeners[listener](pair, () => {
        closing = closers[closer](pair);
      });
      const messages: unknown[] = [];
      pair.local.onMessage.subscribe((data) => messages.push(data));

      try {
        // Act: ACK より先にユーザーデータを受ける。
        await expect(
          receiveRawMessage(pair.local, WEBRTC_STRING, Buffer.from("x")),
        ).resolves.toBeUndefined();
        await closing;

        // Assert: open は通知されたが、message は配送されず統計も増えない。
        expect(pair.events).toContain("stateChange:open");
        expect(messages).toEqual([]);
        expect(pair.local.messagesReceived).toBe(0);

        // Assert: close / reset の手順が完了し、channel は closed になる。
        await closed(pair.local);
      } finally {
        pair.acks.release();
        await pair.close();
      }
    },
    15_000,
  );

  test.each([
    {
      method: "setLocalDescription",
      call: (pc: RTCPeerConnection) =>
        pc.setLocalDescription({ type: "rollback" }),
    },
    {
      method: "setRemoteDescription",
      call: (pc: RTCPeerConnection) =>
        pc.setRemoteDescription({ type: "rollback" }),
    },
  ])(
    "rollback in the open callback of a pending association's channel via $method: no message is delivered, no statistics, no error",
    async ({ call }) => {
      // Arrange: pranswer の association で ACK を保留し、open コールバックが rollback を開始する。
      const pending = await pendingAssociationAwaitingAck(call);
      try {
        // Act: ACK より先にユーザーデータが届き、open コールバックが rollback を開始する。
        await pending.receiveEarlyMessage();

        // Assert: open は通知されるが、message は一切通知されず統計も増えない。
        pending.expectOpenedWithoutMessage();
      } finally {
        await pending.close();
      }
    },
    15_000,
  );

  test("an implicit rollback (a new local offer over the remote pranswer) in the open callback: no message is delivered", async () => {
    // Arrange: open コールバックが、remote pranswer を暗黙に rollback する新しい offer を適用する。
    const pending = await pendingAssociationAwaitingAck((pc) =>
      pc.setLocalDescription(),
    );
    try {
      // Act: ACK より先にユーザーデータが届く。
      await pending.receiveEarlyMessage();

      // Assert: pranswer の association は捨てられるので、message は通知されない。
      pending.expectOpenedWithoutMessage();
      expect(pending.offerer.signalingState).toBe("have-local-offer");
    } finally {
      await pending.close();
    }
  }, 15_000);
});

describe("a description operation that keeps the association", () => {
  test.each([
    { name: "local rollback already in progress", side: "local" },
    { name: "remote rollback already in progress", side: "remote" },
  ] as const)(
    "a rollback that keeps the association does not hold back the early message ($name)",
    async ({ side }) => {
      // Arrange: ACK を保留した unordered channel と、交渉済み association を残す再ネゴシエーション。rollback は進行中で止めておく。
      const pair = await channelAwaitingAck({ ordered: false });
      const rollback = await pendingRenegotiation(pair.pc1, pair.pc2, side);
      const held = holdRollbacks(pair.pc1);
      const rolledBack = rollback();
      await vi.waitFor(() => expect(held.started()).toBe(true));
      try {
        // Act: rollback が進行中のまま、ACK より先にユーザーデータが届く。
        pair.remote.send("early");

        // Assert: rollback の完了を待たずに、open の後に message が通知され統計も数えられる。
        await vi.waitFor(() =>
          expect(pair.events).toEqual([
            ...OPEN_NOTIFICATIONS,
            ...MESSAGE_NOTIFICATIONS,
          ]),
        );
        expect(pair.local.messagesReceived).toBe(1);
        expect(pair.local.bytesReceived).toBe(5);

        // Act: rollback を完了させ、保留していた ACK を届ける。
        held.release();
        await rolledBack;
        pair.acks.release();
        await settleSctpDeliveries();

        // Assert: association は残り、channel は open のまま双方向に届く。
        expect(pair.pc1.signalingState).toBe("stable");
        await expectBothWays(pair.local, pair.remote);
      } finally {
        held.release();
        await pair.close();
      }
    },
    15_000,
  );

  test.each([
    { name: "local rollback", side: "local" },
    { name: "remote rollback", side: "remote" },
  ] as const)(
    "a $name in the open listener that keeps the association: the early message follows its outcome, in order",
    async ({ side }) => {
      // Arrange: 交渉済み association を残す再ネゴシエーション。open リスナーが rollback を始め、その rollback は止めておく。
      const pair = await channelAwaitingAck({ ordered: false });
      const rollback = await pendingRenegotiation(pair.pc1, pair.pc2, side);
      const held = holdRollbacks(pair.pc1);
      let rolledBack: Promise<unknown> | undefined;
      pair.local.addEventListener("open", () => {
        rolledBack = rollback();
      });
      try {
        // Act: ACK より先に 2 通届く (1 通目で open になり、リスナーが rollback を始める)。
        pair.remote.send("x");
        pair.remote.send("y");
        await vi.waitFor(() => expect(held.started()).toBe(true));
        await settleSctpDeliveries();

        // Assert: rollback の結果が出るまで message は保留され、統計も増えない。
        expect(pair.events).toEqual([...OPEN_NOTIFICATIONS]);
        expect(pair.local.messagesReceived).toBe(0);

        // Act: rollback を完了させる (association は残る)。
        const received = recordMessageData(pair.local);
        held.release();
        await rolledBack;

        // Assert: 保留した message が届いた順に通知され、統計も数えられる。
        await vi.waitFor(() => expect(received).toEqual(["x", "y"]));
        expect(pair.events).toEqual([
          ...OPEN_NOTIFICATIONS,
          ...MESSAGE_NOTIFICATIONS,
          ...MESSAGE_NOTIFICATIONS,
        ]);
        expect(pair.local.messagesReceived).toBe(2);
        expect(pair.local.bytesReceived).toBe(2);

        // Assert: association は残り、channel は open のまま双方向に届く。
        pair.acks.release();
        expect(pair.pc1.signalingState).toBe("stable");
        await expectBothWays(pair.local, pair.remote);
      } finally {
        held.release();
        await pair.close();
      }
    },
    15_000,
  );

  test("a rollback in the open listener rejected because a queued final answer commits the association: the early message is delivered", async () => {
    // Arrange: pranswer の association で ACK を保留する。offerer のキューを止め、その後ろに final answer を積む。open リスナーは rollback を呼ぶ (final answer の後に stable で実行され reject される)。
    const pending = await pendingAssociationAwaitingAck((pc) =>
      pc.setLocalDescription({ type: "rollback" }),
    );
    const queue = blockDescriptionQueue(pending.offerer);
    await pending.answerer.setLocalDescription(
      await pending.answerer.createAnswer(),
    );
    const answered = pending.offerer.setRemoteDescription(
      pending.answerer.localDescription!,
    );
    try {
      // Act: ACK より先に 2 通届き、1 通目の open リスナーが rollback を呼ぶ。
      pending.remote.send("x");
      pending.remote.send("y");
      await vi.waitFor(() => expect(pending.outcome()).toBeDefined());
      await settleSctpDeliveries();

      // Assert: 記述操作の結果が出るまで message は保留される。
      expect(pending.events).toEqual([...OPEN_NOTIFICATIONS]);
      expect(pending.local.messagesReceived).toBe(0);

      // Act: キューを進め、final answer の適用と rollback の reject を待つ。
      const received = recordMessageData(pending.local);
      queue.release();
      await answered;

      // Assert: rollback は reject され association は残るので、2 通とも順に届く。
      await expect(pending.outcome()).resolves.toBe(
        "rejected:InvalidStateError",
      );
      await vi.waitFor(() => expect(received).toEqual(["x", "y"]));
      expect(pending.local.messagesReceived).toBe(2);
      expect(pending.offerer.signalingState).toBe("stable");
      expect(pending.local.readyState).toBe("open");
      pending.acks.release();
      await expectBothWays(pending.local, pending.remote);
    } finally {
      queue.release();
      await pending.close();
    }
  }, 15_000);
});

describe("association generations", () => {
  test("a channel announced again on a new association awaits the ACK again and starts ordered", async () => {
    // Arrange: 接続済みの video セッションに後付けの unordered channel を作り、offer を rollback する。
    const { offerer, answerer } = await createConnectedVideoPeers();
    const local = offerer.createDataChannel("late", { ordered: false });
    try {
      await offerer.setLocalDescription(await offerer.createOffer());
      await offerer.setLocalDescription({ type: "rollback" });
      expect(local.readyState).toBe("connecting");

      // Act: 次の offer / answer で新しい association に OPEN を送る (answerer の ACK は保留)。
      await offerer.setLocalDescription(await offerer.createOffer());
      await answerer.setRemoteDescription(offerer.localDescription!);
      const acks = holdDcepAcks(answerer);
      const remote = answerer.onDataChannel.asPromise();
      await answerer.setLocalDescription(await answerer.createAnswer());
      await offerer.setRemoteDescription(answerer.localDescription!);
      const sent = recordUserDataSends(offerer);
      const [channel] = await remote;
      local.send("before");

      // Assert: 新しい association でも ACK 待ちになり、最初の送信は ordered。
      expect(local.readyState).toBe("connecting");
      expect(sent.map(({ data, ordered }) => [data, ordered])).toEqual([
        ["before", true],
      ]);

      // Act: 相手のデータが ACK より先に届く。
      channel.send("x");
      await waitForChannelState(local, "open");
      local.send("after");

      // Assert: データで open になり、以後は unordered。
      expect(sent.map(({ data, ordered }) => [data, ordered])).toEqual([
        ["before", true],
        ["after", false],
      ]);
      acks.release();
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  }, 15_000);

  test("a channel whose OPEN went out on a rolled back association closes, and a channel on the next association awaits the ACK and starts ordered", async () => {
    // Arrange: pranswer の association に OPEN を送った (ACK は保留) unordered channel。
    const { offerer, answerer } = await createConnectedVideoPeers();
    const local = offerer.createDataChannel("late", { ordered: false });
    try {
      await offerer.setLocalDescription(await offerer.createOffer());
      await answerer.setRemoteDescription(offerer.localDescription!);
      const heldOld = holdDcepAcks(answerer);
      const remoteOld = answerer.onDataChannel.asPromise();
      const answer = await answerer.createAnswer();
      await answerer.setLocalDescription({ type: "pranswer", sdp: answer.sdp });
      await offerer.setRemoteDescription({
        type: "pranswer",
        sdp: answerer.localDescription!.sdp,
      });
      await remoteOld;
      expect(heldOld.held).toHaveLength(1);
      expect((offerer.sctpTransport as any).awaitingDcepAck.size).toBe(1);

      // Act: offerer を rollback し、旧 association を捨てる。
      await offerer.setLocalDescription({ type: "rollback" });
      await answerer.setRemoteDescription({ type: "rollback" });
      heldOld.release();

      // Assert: 旧 association の待ち状態は残らない。
      expect((offerer.sctpTransport as any).awaitingDcepAck.size).toBe(0);
      // 旧 association に OPEN を送った channel は rollback で閉じる (再送されない)。
      expect(local.readyState).toBe("closed");

      // Act: 新しい channel を次の offer / answer の新しい association で開始する (ACK は保留)。
      const local2 = offerer.createDataChannel("again", { ordered: false });
      await offerer.setLocalDescription(await offerer.createOffer());
      await answerer.setRemoteDescription(offerer.localDescription!);
      const acks = holdDcepAcks(answerer);
      const remote = answerer.onDataChannel.asPromise();
      await answerer.setLocalDescription(await answerer.createAnswer());
      await offerer.setRemoteDescription(answerer.localDescription!);
      const sent = recordUserDataSends(offerer);
      const [channel] = await remote;
      local2.send("before");

      // Assert: 新しい association で再び ACK 待ちになり、最初の送信は ordered。
      expect((offerer.sctpTransport as any).awaitingDcepAck.size).toBe(1);
      expect(sent.map(({ data, ordered }) => [data, ordered])).toEqual([
        ["before", true],
      ]);

      // Act: 相手のデータが ACK より先に届く。
      channel.send("x");
      await waitForChannelState(local2, "open");
      local2.send("after");

      // Assert: データで open になり、以後は unordered。
      expect(sent.map(({ data, ordered }) => [data, ordered])).toEqual([
        ["before", true],
        ["after", false],
      ]);
      acks.release();
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  }, 15_000);

  test("a peer reset while awaiting the ACK forgets the channel as it becomes closing", async () => {
    // Arrange: ACK を保留した unordered channel。closing 通知の時点で待ち集合に残っているかを記録する。
    const pair = await channelAwaitingAck({ ordered: false });
    const transport = pair.pc1.sctpTransport! as any;
    expect(transport.awaitingDcepAck.has(pair.local)).toBe(true);
    const awaitingAtClosing: boolean[] = [];
    pair.local.addEventListener("closing", () =>
      awaitingAtClosing.push(transport.awaitingDcepAck.has(pair.local)),
    );
    try {
      // Act: ピア (pc2) が channel を閉じ、stream の reset が ACK より先に pc1 に届く。
      pair.remote.close();
      await waitForChannelState(pair.local, "closing");

      // Assert: closing になった時点で ACK 待ちから外れている (closed を待たない)。
      expect(awaitingAtClosing).toEqual([false]);
      expect(transport.awaitingDcepAck.size).toBe(0);

      // Act: 保留していた ACK を届け、双方向の reset 完了を待つ。
      pair.acks.release();
      await waitForChannelState(pair.local, "closed");

      // Assert: 遅れた ACK で open にならず、message も通知されない。
      expect(pair.events).toEqual([
        "stateChange:closing",
        "stateChange:closed",
      ]);
      expect(transport.awaitingDcepAck.size).toBe(0);
    } finally {
      await pair.close();
    }
  });

  test("resetAssociation() forgets the channels awaiting the ACK", async () => {
    // Arrange: ACK を保留した channel。
    const pair = await channelAwaitingAck({ ordered: false });
    const transport = pair.pc1.sctpTransport! as any;
    expect(transport.awaitingDcepAck.size).toBe(1);
    try {
      // Act: association を作り直す。
      await transport.resetAssociation();

      // Assert: 古い association のハンドシェイク状態は残らず、channel は閉じる。
      expect(transport.awaitingDcepAck.size).toBe(0);
      expect(pair.local.readyState).toBe("closed");
    } finally {
      pair.acks.release();
      await pair.close();
    }
  });
});

describe("negotiated channels: a message right after the association is established", () => {
  test("is delivered on both ends, after open", async () => {
    // Arrange: 接続前の negotiated channel。両端が open になった瞬間に送る (COOKIE-ACK 等に DATA が続く)。
    const peers = negotiatedChannelsBeforeConnect(2);
    const localEvents = recordOpenAndMessages(peers.local);
    const remoteEvents = recordOpenAndMessages(peers.remote);
    peers.local.addEventListener("open", () => peers.local.send("from-local"));
    peers.remote.addEventListener("open", () =>
      peers.remote.send("from-remote"),
    );
    try {
      // Act: 接続する。
      await peers.connect();

      // Assert: どちらのデータも破棄されず、open の後に届く。
      for (const events of [localEvents, remoteEvents]) {
        await vi.waitFor(() =>
          expect(events).toEqual([
            ...OPEN_NOTIFICATIONS,
            ...MESSAGE_NOTIFICATIONS,
          ]),
        );
      }
    } finally {
      await peers.close();
    }
  });
});
