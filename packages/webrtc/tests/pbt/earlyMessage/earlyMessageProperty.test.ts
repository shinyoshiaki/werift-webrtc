import { describe, expect, test, vi } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import type { RTCPeerConnection } from "../../../src";
import {
  blockDescriptionQueue,
  channelAwaitingAck,
  closed,
  expectBothWays,
  holdRollbacks,
  MESSAGE_NOTIFICATIONS,
  OPEN_NOTIFICATIONS,
  pendingAssociationAwaitingAck,
  pendingRenegotiation,
  receiveRawMessage,
  recordUserDataSends,
  settleSctpDeliveries,
} from "../../datachannel/dataChannelFlowUtils";
import { waitForChannelState } from "../../negotiation/harness/negotiationTransactionUtils";
import {
  drawHandshakeScript,
  drawOperationScript,
  drawReentranceScript,
  type HandshakeScript,
  normalize,
  type OperationScript,
  type PayloadKind,
  payload,
  type ReentranceScript,
} from "./generator";

/**
 * Properties of a DataChannel werift created (it sent DATA_CHANNEL_OPEN)
 * whose DATA_CHANNEL_ACK the peer holds (RFC 8832 §6, W3C webrtc-pc §6.2.8),
 * on two connected werift peers (real sockets):
 * - E1 (handshake): for any channel options and any sequence of peer
 *   messages, own messages, the ACK and messages werift must ignore, the
 *   notifications are `open` once and then one `message` per peer message
 *   (each while open), statistics count them, the ACK never opens again, an
 *   own message goes to SCTP ordered exactly while the handshake is not
 *   complete (by the ACK or a peer message) or the channel is ordered, with
 *   its reliability unchanged, and the peer's channel sends as configured.
 * - E2 (re-entrance): when an open listener (`onopen`, `"open"`,
 *   `stateChange`) closes the channel, the connection or the association,
 *   the message that opened it and later ones are not delivered and nothing
 *   throws; without a closer every message is delivered after open.
 * - E3 (description operation): when an open listener rolls back (or a
 *   rollback is in progress), messages are delivered in arrival order only
 *   if the association survives the operation; messages wait for an
 *   operation the listener started and not for one already in progress.
 *
 * CI runs `WERIFT_EARLY_MESSAGE_SEEDS` (default 4) seeds per property from
 * `WERIFT_EARLY_MESSAGE_SEED` (default 1), E1 with `WERIFT_EARLY_MESSAGE_STEPS`
 * (default 6) actions; the fixed rows keep the former example tests' inputs.
 * Real sockets and time: the package's retry applies (the deep search runs
 * `--retry=0` and replays a failure alone).
 */
const { cases, title, steps, seedSelected } = propertySeeds(
  "WERIFT_EARLY_MESSAGE",
  { seeds: 4, steps: 6 },
);

const PPID = {
  text: 51,
  binary: 53,
  "empty string": 56,
  "empty Buffer": 57,
} as const;

const exercised = {
  earlyKinds: new Set<PayloadKind>(),
  orderedBeforeHandshake: 0,
  configuredAfterHandshake: 0,
  ackAfterMessage: 0,
  invalid: 0,
  closers: new Set<string>(),
  operations: new Set<string>(),
};

type Pair = Awaited<ReturnType<typeof channelAwaitingAck>>;

/** E1: run `script` and check the notifications, statistics and send options. */
async function runHandshake({ options, actions }: HandshakeScript) {
  // Arrange: options の channel を werift が作り、相手は ACK を保留する。
  const pair = await channelAwaitingAck(options);
  const remoteSends = recordUserDataSends(pair.pc2);
  const transport = pair.pc1.sctpTransport as any;
  const received: string[] = [];
  pair.local.addEventListener("message", (e: { data: unknown }) =>
    received.push(normalize(e.data)),
  );
  const expected: string[] = [];
  let bytes = 0;
  let handshakeDone = false;
  let ackReleased = false;
  const configuredOrdered = options.ordered ?? true;
  const releaseAck = async () => {
    pair.acks.release();
    ackReleased = true;
    await waitForChannelState(pair.local, "open");
    await vi.waitFor(() =>
      expect(transport.awaitingDcepAck.has(pair.local)).toBe(false),
    );
  };
  try {
    for (const [i, action] of actions.entries()) {
      if (action.kind === "peer") {
        // Act: 相手がメッセージを送る (ACK より先に届きうる)。
        const { value, bytes: size } = payload(action.payload, i);
        if (!handshakeDone) exercised.earlyKinds.add(action.payload);
        pair.remote.send(value);
        expected.push(normalize(value));
        bytes += size;
        // Assert: 届く (届いた時点でハンドシェイクは完了する)。
        await vi.waitFor(() => expect(received).toHaveLength(expected.length));
        handshakeDone = true;
      } else if (action.kind === "local") {
        // Act: werift が送る。
        pair.local.send(`l${i}`);
        // Assert: ハンドシェイク前 (または ordered channel) だけ ordered で、信頼性はそのまま渡る。
        const sent = pair.sends.at(-1)!;
        expect(sent.data).toBe(`l${i}`);
        expect(sent.ordered).toBe(configuredOrdered || !handshakeDone);
        expect(sent.maxRetransmits).toBe(options.maxRetransmits);
        expect(sent.expiry !== undefined).toBe(
          options.maxPacketLifeTime !== undefined,
        );
        if (!configuredOrdered && !handshakeDone) {
          exercised.orderedBeforeHandshake++;
        }
        if (!configuredOrdered && handshakeDone) {
          exercised.configuredAfterHandshake++;
        }
      } else if (action.kind === "ack") {
        // Act: 保留していた ACK を届ける。
        if (handshakeDone && !ackReleased) exercised.ackAfterMessage++;
        if (!ackReleased) await releaseAck();
        handshakeDone = true;
      } else {
        // Act: 未知の stream / 未知の PPID のメッセージを受ける。
        exercised.invalid++;
        const before = {
          events: [...pair.events],
          state: pair.local.readyState,
          count: pair.local.messagesReceived,
        };
        const receive =
          action.target === "unknown stream"
            ? (pair.local.sctp as any).datachannelReceive(
                999,
                PPID.text,
                Buffer.from("x"),
              )
            : receiveRawMessage(pair.local, 9999, Buffer.from("x"));
        // Assert: 何も起きない (open にも、message にもならない)。
        await expect(receive).resolves.toBeUndefined();
        expect({
          events: pair.events,
          state: pair.local.readyState,
          count: pair.local.messagesReceived,
        }).toEqual(before);
      }
    }

    // Act: ACK を届けていなければ届け、遅れた配送を待つ。
    if (!ackReleased) await releaseAck();
    await settleSctpDeliveries(100);

    // Assert: open が 1 回だけ先頭にあり、相手のメッセージごとに open 中の message が続く。
    expect(pair.events).toEqual([
      ...OPEN_NOTIFICATIONS,
      ...expected.flatMap(() => MESSAGE_NOTIFICATIONS),
    ]);
    expect(received).toEqual(expected);
    expect(pair.local.messagesReceived).toBe(expected.length);
    expect(pair.local.bytesReceived).toBe(bytes);
    // Assert: 相手 (OPEN を受けた側) の channel は最初から設定どおりに送る。
    for (const sent of remoteSends)
      expect(sent.ordered).toBe(configuredOrdered);
  } finally {
    pair.acks.release();
    await pair.close();
  }
}

const listeners = {
  // 記録用の onopen (recordOpenAndMessages) を残したまま、その後に呼ぶ。
  onopen: (pair: Pair, run: () => void) => {
    const recorded = pair.local.onopen;
    pair.local.onopen = (event) => {
      recorded?.(event);
      run();
    };
  },
  'addEventListener("open")': (pair: Pair, run: () => void) =>
    pair.local.addEventListener("open", run),
  stateChange: (pair: Pair, run: () => void) => {
    pair.local.stateChange.subscribe((state) => {
      if (state === "open") run();
    });
  },
};
const closers = {
  none: () => undefined,
  "channel.close()": (pair: Pair) => pair.local.close(),
  "pc.close()": (pair: Pair) => pair.pc1.close(),
  "resetAssociation()": (pair: Pair) =>
    pair.pc1.sctpTransport!.resetAssociation(),
};

/** E2: an open listener that closes something, then the messages that opened the channel. */
async function runReentrance(script: ReentranceScript) {
  // Arrange: ACK を保留した channel の open リスナーが closer を呼ぶ。
  exercised.closers.add(script.closer);
  const pair = await channelAwaitingAck({ ordered: false });
  let closing: unknown;
  listeners[script.listener](pair, () => {
    closing = closers[script.closer](pair);
  });
  const received: string[] = [];
  pair.local.addEventListener("message", (e: { data: unknown }) =>
    received.push(normalize(e.data)),
  );
  const errors: unknown[] = [];
  const onUnhandled = (reason: unknown) => errors.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    // Act: ACK より先にメッセージが届く (受信処理を直接、または相手の send で)。
    const sent = script.payloads.map((kind, i) => payload(kind, i).value);
    for (const [i, kind] of script.payloads.entries()) {
      if (script.inject === "raw") {
        const value = payload(kind, i).value;
        const data =
          typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
        await expect(
          receiveRawMessage(
            pair.local,
            PPID[kind],
            data.length ? data : Buffer.from([0]),
          ),
        ).resolves.toBeUndefined();
      } else {
        pair.remote.send(sent[i]);
      }
    }
    await closing;

    if (script.closer === "none") {
      // Assert: closer がなければ、すべて open の後に届く。
      await vi.waitFor(() => expect(received).toHaveLength(sent.length));
      expect(pair.events).toEqual([
        ...OPEN_NOTIFICATIONS,
        ...sent.flatMap(() => MESSAGE_NOTIFICATIONS),
      ]);
      expect([...received].sort()).toEqual(sent.map(normalize).sort());
    } else {
      // Assert: open は通知されたが、message は配送されず統計も増えず、channel は closed になる。
      await closed(pair.local);
      await settleSctpDeliveries(100);
      expect(pair.events).toContain("stateChange:open");
      expect(pair.events.filter((e) => e.includes("essage"))).toEqual([]);
      expect(pair.local.messagesReceived).toBe(0);
    }
    // Assert: 例外は出ない。
    expect(errors).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    pair.acks.release();
    await pair.close();
  }
}

/** E3: a description operation and early messages; delivery follows the outcome. */
async function runOperation({ operation, ordered, payloads }: OperationScript) {
  exercised.operations.add(operation);
  const values = payloads.map((kind, i) => payload(kind, i).value);
  const expected = values.map(normalize);
  const sameMessages = (received: string[]) =>
    ordered ? received : [...received].sort();
  if (operation.startsWith("discard:")) {
    // Arrange: pranswer で始まった association。open リスナーがそれを捨てる操作を呼ぶ。
    const call: (pc: RTCPeerConnection) => Promise<unknown> =
      operation === "discard: setLocalDescription rollback"
        ? (pc) => pc.setLocalDescription({ type: "rollback" })
        : operation === "discard: setRemoteDescription rollback"
          ? (pc) => pc.setRemoteDescription({ type: "rollback" })
          : (pc) => pc.setLocalDescription();
    const pending = await pendingAssociationAwaitingAck(call);
    try {
      // Act: ACK より先にメッセージが届き、open リスナーが操作を呼ぶ。
      for (const value of values) pending.remote.send(value);
      await vi.waitFor(() => expect(pending.outcome()).toBeDefined());
      await pending.outcome();
      await settleSctpDeliveries();

      // Assert: open は通知されるが、捨てられた association の message は通知されず統計も増えない。
      pending.expectOpenedWithoutMessage();
    } finally {
      await pending.close();
    }
    return;
  }

  if (operation === "keep: rollback rejected behind a final answer") {
    // Arrange: pranswer の association。キューの後ろに final answer があり、open リスナーの rollback は reject される。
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
    const received: string[] = [];
    pending.local.addEventListener("message", (e: { data: unknown }) =>
      received.push(normalize(e.data)),
    );
    try {
      // Act: ACK より先にメッセージが届き、open リスナーが rollback を呼ぶ。
      for (const value of values) pending.remote.send(value);
      await vi.waitFor(() => expect(pending.outcome()).toBeDefined());
      await settleSctpDeliveries();

      // Assert: 操作の結果が出るまで保留される。
      expect(pending.events).toEqual([...OPEN_NOTIFICATIONS]);
      expect(pending.local.messagesReceived).toBe(0);

      // Act: キューを進める。
      queue.release();
      await answered;

      // Assert: rollback は reject され、association は残るので全部届く。
      await expect(pending.outcome()).resolves.toBe(
        "rejected:InvalidStateError",
      );
      await vi.waitFor(() => expect(received).toHaveLength(values.length));
      expect([...received].sort()).toEqual([...expected].sort());
      expect(pending.local.messagesReceived).toBe(values.length);
      expect(pending.offerer.signalingState).toBe("stable");
      pending.acks.release();
      await expectBothWays(pending.local, pending.remote);
    } finally {
      queue.release();
      await pending.close();
    }
    return;
  }

  // Arrange: 交渉済み association を残す再ネゴシエーション。rollback は止めておく。
  const pair = await channelAwaitingAck({ ordered });
  const side = operation.includes("local") ? "local" : "remote";
  const rollback = await pendingRenegotiation(pair.pc1, pair.pc2, side);
  const held = holdRollbacks(pair.pc1);
  const inListener = operation.endsWith("in the listener");
  let rolledBack: Promise<unknown> | undefined;
  if (inListener) {
    pair.local.addEventListener("open", () => {
      rolledBack = rollback();
    });
  } else {
    rolledBack = rollback();
    await vi.waitFor(() => expect(held.started()).toBe(true));
  }
  const received: string[] = [];
  pair.local.addEventListener("message", (e: { data: unknown }) =>
    received.push(normalize(e.data)),
  );
  try {
    // Act: rollback を止めたまま、ACK より先にメッセージが届く。
    for (const value of values) pair.remote.send(value);
    if (inListener) {
      await vi.waitFor(() => expect(held.started()).toBe(true));
      await settleSctpDeliveries();
      // Assert: リスナーが始めた操作の結果が出るまで保留される。
      expect(pair.events).toEqual([...OPEN_NOTIFICATIONS]);
      expect(pair.local.messagesReceived).toBe(0);
    } else {
      // Assert: 前から進行中の rollback は配送を止めない。
      await vi.waitFor(() => expect(received).toHaveLength(values.length));
    }

    // Act: rollback を完了させる (association は残る)。
    held.release();
    await rolledBack;

    // Assert: すべて届いた順に open の後で通知され、統計も数えられる。
    await vi.waitFor(() => expect(received).toHaveLength(values.length));
    expect(sameMessages(received)).toEqual(sameMessages(expected));
    expect(pair.events).toEqual([
      ...OPEN_NOTIFICATIONS,
      ...values.flatMap(() => MESSAGE_NOTIFICATIONS),
    ]);
    expect(pair.local.messagesReceived).toBe(values.length);

    // Assert: association は残り、channel は open のまま双方向に届く。
    pair.acks.release();
    expect(pair.pc1.signalingState).toBe("stable");
    await expectBothWays(pair.local, pair.remote);
  } finally {
    held.release();
    await pair.close();
  }
}

describe("early message property: E1 handshake", () => {
  test.each(cases)(
    title(
      "open は 1 回だけ先に通知され、メッセージは open 中に届き、自分の送信はハンドシェイク前だけ ordered",
    ),
    async ({ seed }) => {
      await runHandshake(drawHandshakeScript(seededRandom(seed), steps));
    },
    30_000,
  );

  test.each([
    { name: "text", payload: "text" },
    { name: "binary", payload: "binary" },
    { name: "empty string", payload: "empty string" },
    { name: "empty Buffer", payload: "empty Buffer" },
  ] as const)(
    "a message arriving before the DATA_CHANNEL_ACK opens the channel first ($name)",
    async ({ payload: kind }) => {
      await runHandshake({
        options: { ordered: false },
        actions: [{ kind: "peer", payload: kind }, { kind: "ack" }],
      });
    },
  );

  test("an unordered channel sends ordered until the ACK arrives", async () => {
    await runHandshake({
      options: { ordered: false },
      actions: [{ kind: "local" }, { kind: "ack" }, { kind: "local" }],
    });
  });

  test("an unordered channel sends unordered after a user message completed the handshake", async () => {
    await runHandshake({
      options: { ordered: false },
      actions: [{ kind: "peer", payload: "text" }, { kind: "local" }],
    });
  });

  test.each([
    { name: "maxRetransmits", options: { ordered: false, maxRetransmits: 2 } },
    {
      name: "maxPacketLifeTime",
      options: { ordered: false, maxPacketLifeTime: 1_000 },
    },
  ])(
    "a partially reliable channel ($name) keeps its reliability before the ACK",
    async ({ options }) => {
      await runHandshake({ options, actions: [{ kind: "local" }] });
    },
  );

  test("an ordered channel always sends ordered", async () => {
    await runHandshake({
      options: { ordered: true },
      actions: [{ kind: "local" }, { kind: "ack" }, { kind: "local" }],
    });
  });

  test.each([
    { name: "unknown stream" as const },
    { name: "unknown PPID" as const },
  ])(
    "no channel opens and no message is delivered for $name",
    async ({ name: target }) => {
      await runHandshake({
        options: { ordered: false },
        actions: [{ kind: "invalid", target }, { kind: "ack" }],
      });
    },
  );
});

describe("early message property: E2 re-entrance from the open listeners", () => {
  test.each(cases)(
    title(
      "open リスナーが閉じたら message は届かず例外も出ず、閉じなければすべて open の後に届く",
    ),
    async ({ seed }) => {
      await runReentrance(drawReentranceScript(seededRandom(seed)));
    },
    30_000,
  );

  const fixed = (
    ["channel.close()", "pc.close()", "resetAssociation()"] as const
  ).flatMap((closer) =>
    (["onopen", 'addEventListener("open")', "stateChange"] as const).map(
      (listener) => ({ closer, listener }),
    ),
  );
  test.each(fixed)(
    "$closer in $listener on the early open: the message is not delivered and nothing throws",
    async ({ closer, listener }) => {
      await runReentrance({
        closer,
        listener,
        inject: "raw",
        payloads: ["text"],
      });
    },
    15_000,
  );
});

describe("early message property: E3 description operations", () => {
  test.each(cases)(
    title(
      "記述操作の後、association が残れば届いた順に配送し、捨てられれば配送しない",
    ),
    async ({ seed }) => {
      await runOperation(drawOperationScript(seededRandom(seed)));
    },
    30_000,
  );

  test.each([
    { method: "setLocalDescription" as const },
    { method: "setRemoteDescription" as const },
  ])(
    "rollback in the open callback of a pending association's channel via $method: no message is delivered, no statistics, no error",
    async ({ method }) => {
      await runOperation({
        operation: `discard: ${method} rollback`,
        ordered: false,
        payloads: ["text"],
      });
    },
    15_000,
  );

  test("an implicit rollback (a new local offer over the remote pranswer) in the open callback: no message is delivered", async () => {
    await runOperation({
      operation: "discard: new local offer over the remote pranswer",
      ordered: false,
      payloads: ["text"],
    });
  }, 15_000);

  test.each([
    { name: "local rollback", side: "local" as const },
    { name: "remote rollback", side: "remote" as const },
  ])(
    "a $name in the open listener that keeps the association: the early message follows its outcome, in order",
    async ({ side }) => {
      await runOperation({
        operation: `keep: ${side} rollback in the listener`,
        ordered: true,
        payloads: ["text", "text"],
      });
    },
    15_000,
  );

  test("a rollback in the open listener rejected because a queued final answer commits the association: the early message is delivered", async () => {
    await runOperation({
      operation: "keep: rollback rejected behind a final answer",
      ordered: false,
      payloads: ["text", "text"],
    });
  }, 15_000);

  test.each([
    { name: "local rollback already in progress", side: "local" as const },
    { name: "remote rollback already in progress", side: "remote" as const },
  ])(
    "a rollback that keeps the association does not hold back the early message ($name)",
    async ({ side }) => {
      await runOperation({
        operation: `keep: ${side} rollback already in progress`,
        ordered: false,
        payloads: ["text"],
      });
    },
    15_000,
  );
});

describe("early message property: coverage", () => {
  test.skipIf(seedSelected)(
    "the seeds and fixed rows exercised every message form early, both send modes, every closer and every operation",
    () => {
      // Assert: 各 oracle が実際に働いた。
      expect([...exercised.earlyKinds].sort()).toEqual(
        ["binary", "empty Buffer", "empty string", "text"].sort(),
      );
      expect(exercised.orderedBeforeHandshake).toBeGreaterThan(0);
      expect(exercised.configuredAfterHandshake).toBeGreaterThan(0);
      expect(exercised.invalid).toBeGreaterThan(0);
      expect(exercised.closers.size).toBeGreaterThanOrEqual(3);
      expect(exercised.operations.size).toBeGreaterThanOrEqual(7);
    },
  );
});
