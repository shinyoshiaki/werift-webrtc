import crypto from "node:crypto";
import dgram from "node:dgram";
import { syncBuiltinESMExports } from "node:module";

import { expect, vi } from "vitest";
import {
  DataChunk,
  ForwardTsnChunk,
  parsePacket,
} from "../../../sctp/src/chunk";
import { internalsOf } from "../../../sctp/tests/internals";
import {
  type RTCDataChannel,
  type RTCDataChannelMessageData,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
} from "../../src";
import { createConnectedVideoPeers } from "../negotiation/harness/negotiationTransactionUtils";
import { createDataChannelPair } from "../utils";

export type ChannelOptions = Parameters<typeof createDataChannelPair>[0];

export async function openChannelPair(
  options: ChannelOptions = {},
  {
    config = {},
    remoteConfig = config,
    create = (c: RTCPeerConnectionConfig) => new RTCPeerConnection(c),
  }: {
    config?: RTCPeerConnectionConfig;
    remoteConfig?: RTCPeerConnectionConfig;
    create?: (config: RTCPeerConnectionConfig) => RTCPeerConnection;
  } = {},
) {
  const pc1 = create(config);
  const pc2 = create(remoteConfig);
  const [local, remote] = await createDataChannelPair(options, pc1, pc2);
  const close = async () => {
    await pc1.close();
    await pc2.close();
  };
  return { pc1, pc2, local, remote, close };
}

export function recordBufferedAmountLow(channel: RTCDataChannel) {
  const record = { event: 0, handler: 0, listener: 0, amounts: [] as number[] };
  channel.bufferedAmountLow.subscribe(() => {
    record.event++;
    record.amounts.push(channel.bufferedAmount);
  });
  channel.onbufferedamountlow = () => record.handler++;
  channel.addEventListener("bufferedamountlow", () => record.listener++);
  return record;
}

export function nextBufferedAmountLow(channel: RTCDataChannel) {
  return new Promise<void>((resolve) =>
    channel.addEventListener("bufferedamountlow", () => resolve(), {
      once: true,
    }),
  );
}

export function closed(channel: RTCDataChannel) {
  return new Promise<void>((resolve) => {
    if (channel.readyState === "closed") return resolve();
    channel.addEventListener("close", () => resolve(), { once: true });
  });
}

export function recordMessagesUntilClose(channel: RTCDataChannel) {
  const record = {
    messages: [] as (string | Buffer)[],
    messagesAtClose: undefined as number | undefined,
  };
  channel.onMessage.subscribe((data) => record.messages.push(data));
  channel.addEventListener("close", () => {
    record.messagesAtClose = record.messages.length;
  });
  return record;
}

export function injectDataLoss(
  pc: RTCPeerConnection,
  drop: (dataPacketIndex: number) => boolean,
) {
  const lower = pc.sctpTransport!.sctp.transport;
  const send = lower.send.bind(lower);
  const loss = { enabled: true, dataPackets: 0, dropped: 0, forwardTsns: 0 };
  (lower as { send: (packet: Buffer) => Promise<void> }).send = (packet) => {
    const [, , , chunks] = parsePacket(packet);
    if (chunks.some((c) => c instanceof ForwardTsnChunk)) loss.forwardTsns++;
    if (chunks.some((c) => c instanceof DataChunk)) {
      const index = loss.dataPackets++;
      if (loss.enabled && drop(index)) {
        loss.dropped++;
        return Promise.resolve();
      }
    }
    return send(packet);
  };
  return loss;
}

/**
 * What this process pays per packet, counted at the Node.js boundary: UDP
 * datagrams given to `dgram`, AEAD / cipher operations, and key conversions: a
 * cipher given a raw key (Node.js converts anything but a `KeyObject` again on
 * every call) or a `createSecretKey()`. Counts both peers, since they share
 * the process.
 */
export function recordPacketCost() {
  const cost = { datagrams: 0, ciphers: 0, keyConversions: 0 };
  const countKey = (key: unknown) => {
    cost.ciphers++;
    if (!(key instanceof crypto.KeyObject)) cost.keyConversions++;
  };
  const proto = dgram.Socket.prototype as unknown as {
    send: (...args: unknown[]) => unknown;
  };
  const { send } = proto;
  const { createCipheriv, createDecipheriv, createSecretKey } = crypto;
  const spies = [
    vi.spyOn(proto, "send").mockImplementation(
      wrap(send, () => {
        cost.datagrams++;
      }),
    ),
    vi
      .spyOn(crypto, "createCipheriv")
      .mockImplementation(
        wrap(createCipheriv, (_algorithm, key) => countKey(key)),
      ),
    vi
      .spyOn(crypto, "createDecipheriv")
      .mockImplementation(
        wrap(createDecipheriv, (_algorithm, key) => countKey(key)),
      ),
    vi.spyOn(crypto, "createSecretKey").mockImplementation(
      wrap(createSecretKey, () => {
        cost.keyConversions++;
      }),
    ),
  ];
  // The sources use named imports of "crypto", which follow only after a sync.
  syncBuiltinESMExports();
  return {
    cost,
    stop: () => {
      for (const spy of spies) spy.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

/** `original`, with `before` called on the arguments of every call. */
function wrap<F extends (...args: any[]) => unknown>(
  original: F,
  before: (...args: unknown[]) => void,
): F {
  return function (this: unknown, ...args: unknown[]) {
    before(...args);
    return original.apply(this, args);
  } as F;
}

export function holdLowerSends(pc: RTCPeerConnection) {
  const lower = pc.sctpTransport!.sctp.transport;
  const send = lower.send.bind(lower);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = { packets: 0 };
  (lower as { send: (packet: Buffer) => Promise<void> }).send = async (
    packet,
  ) => {
    held.packets++;
    await gate;
    await send(packet);
  };
  return {
    held,
    release: () => {
      (lower as { send: (packet: Buffer) => Promise<void> }).send = send;
      release();
    },
  };
}

export function peersBeforeConnect(config: RTCPeerConnectionConfig = {}) {
  const pc1 = new RTCPeerConnection(config);
  const pc2 = new RTCPeerConnection(config);
  const connect = async () => {
    pc1.onIceCandidate.subscribe((c) => c && pc2.addIceCandidate(c));
    pc2.onIceCandidate.subscribe((c) => c && pc1.addIceCandidate(c));
    await pc1.setLocalDescription(await pc1.createOffer());
    await pc2.setRemoteDescription(pc1.localDescription!);
    await pc2.setLocalDescription(await pc2.createAnswer());
    await pc1.setRemoteDescription(pc2.localDescription!);
  };
  const close = async () => {
    await pc1.close();
    await pc2.close();
  };
  return { pc1, pc2, connect, close };
}

/**
 * pc1 が in-band channel "announced" を作り、pc2 に通知させる準備。
 * `"before-connect"` は接続前に作った channel、`"after-connect"` は別の channel で
 * SCTP を確立した後に追加する channel。pc2 のハンドラーは `announce()` の前に
 * 登録する。`states` などは pc1 側の channel の記録。
 */
export async function announcingPeers(
  timing: "before-connect" | "after-connect",
  config: RTCPeerConnectionConfig = {},
) {
  const peers = peersBeforeConnect(config);
  if (timing === "after-connect") {
    const first = peers.pc1.createDataChannel("first");
    await peers.connect();
    await vi.waitFor(() => expect(first.readyState).toBe("open"), {
      timeout: 5_000,
    });
  }
  const announce = async () => {
    const opener = peers.pc1.createDataChannel("announced");
    const states: string[] = [opener.readyState];
    opener.stateChanged.subscribe((state) => states.push(state));
    const errors: unknown[] = [];
    opener.addEventListener("error", (e) => errors.push(e));
    const received: string[] = [];
    opener.onMessage.subscribe((data) => received.push(data.toString()));
    if (timing === "before-connect") await peers.connect();
    return { opener, states, errors, received };
  };
  return { ...peers, announce };
}

/** `channel` の状態・open・close・message の通知を、全経路で順に記録する。 */
export function recordLifecycle(channel: RTCDataChannel) {
  const events: string[] = [];
  channel.stateChange.subscribe((s) => events.push(`stateChange:${s}`));
  channel.stateChanged.subscribe((s) => events.push(`stateChanged:${s}`));
  channel.addEventListener("open", () => events.push("open"));
  channel.addEventListener("close", () => events.push("close"));
  channel.onMessage.subscribe((data) => events.push(`message:${data}`));
  return events;
}

export function negotiatedChannelsBeforeConnect(id = 0) {
  const peers = peersBeforeConnect();
  const local = peers.pc1.createDataChannel("pending", {
    negotiated: true,
    id,
  });
  const remote = peers.pc2.createDataChannel("pending", {
    negotiated: true,
    id,
  });
  return { ...peers, local, remote };
}

export const settleSctpDeliveries = (ms = 200) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function channelsToCloseWhileSending(
  mode: "before-connect" | "open",
) {
  if (mode === "before-connect") return negotiatedChannelsBeforeConnect();
  const pair = await openChannelPair();
  return { ...pair, connect: async () => {} };
}

/**
 * The next message as each surface sees it: `onMessage` (werift),
 * `onmessage` and the `"message"` event.
 */
export function nextMessageOnEverySurface(channel: RTCDataChannel) {
  return new Promise<{
    onMessage: string | Buffer;
    onmessage: RTCDataChannelMessageData;
    event: RTCDataChannelMessageData;
  }>((resolve) => {
    let onMessage: string | Buffer | undefined;
    let event: RTCDataChannelMessageData | undefined;
    const { unSubscribe } = channel.onMessage.subscribe((data) => {
      onMessage = data;
    });
    const listener = (e: { data: RTCDataChannelMessageData }) => {
      event = e.data;
    };
    channel.addEventListener("message", listener);
    channel.onmessage = ({ data }) => {
      unSubscribe();
      channel.removeEventListener("message", listener);
      channel.onmessage = undefined;
      resolve({ onMessage: onMessage!, onmessage: data, event: event! });
    };
  });
}

/**
 * Deliver a raw SCTP user message to `channel` as if the peer sent it
 * (e.g. an empty message, PPID 56 / 57 of RFC 8831, which werift does not
 * send itself).
 */
export function receiveRawMessage(
  channel: RTCDataChannel,
  ppId: number,
  data: Buffer,
) {
  const receive = (channel.sctp as any).datachannelReceive as (
    streamId: number,
    ppId: number,
    data: Buffer,
  ) => Promise<void>;
  return receive(channel.id, ppId, data);
}

/** The bytes of a received binary message in any `binaryType` form. */
export async function bytesOf(data: RTCDataChannelMessageData) {
  if (typeof data === "string") throw new Error("not binary");
  if (Buffer.isBuffer(data)) return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(await data.arrayBuffer());
}

/**
 * Record every `bufferedamountlow` notification of `channel` in order:
 * `bufferedAmountLow` (werift Event), `onbufferedamountlow` and the
 * `"bufferedamountlow"` event.
 */
export function recordBufferedAmountLowOrder(channel: RTCDataChannel) {
  const calls: string[] = [];
  channel.bufferedAmountLow.subscribe(() => calls.push("bufferedAmountLow"));
  channel.onbufferedamountlow = () => calls.push("onbufferedamountlow");
  channel.addEventListener("bufferedamountlow", () => calls.push("event"));
  return calls;
}

export const LOW_NOTIFICATIONS = [
  "bufferedAmountLow",
  "onbufferedamountlow",
  "event",
] as const;

/** `pc` の SCTP transport が今使っている association。 */
function associationOf(pc: RTCPeerConnection) {
  const transport = pc.sctpTransport ?? (pc as any).sctpManager.sctpTransport;
  return transport.sctp as {
    send: (
      streamId: number,
      ppId: number,
      data: Buffer,
      options?: SentOptions,
    ) => Promise<unknown>;
  };
}

type SentOptions = {
  expiry?: number;
  maxRetransmits?: number;
  ordered?: boolean;
};

const WEBRTC_DCEP = 50;
const DCEP_ACK = 2;

/**
 * `pc` (OPEN を受ける側) が今の association に渡す DATA_CHANNEL_ACK を保留する
 * (RFC 8832 section 6: ACK より先に相手のユーザーデータが届く状況の再現)。
 * `release()` で保留した ACK を順に SCTP に渡す。
 */
export function holdDcepAcks(pc: RTCPeerConnection) {
  const sctp = associationOf(pc);
  const send = sctp.send.bind(sctp);
  const held: Parameters<typeof send>[] = [];
  let holding = true;
  sctp.send = (streamId, ppId, data, options) => {
    if (holding && ppId === WEBRTC_DCEP && data[0] === DCEP_ACK) {
      held.push([streamId, ppId, data, options]);
      return Promise.resolve();
    }
    return send(streamId, ppId, data, options);
  };
  return {
    held,
    release: () => {
      holding = false;
      for (const args of held.splice(0)) void send(...args);
    },
  };
}

/** `pc` が今の association に渡したユーザーデータの本文と送信オプション。 */
export interface SentUserData {
  data: string;
  ordered: boolean | undefined;
  maxRetransmits: number | undefined;
  expiry: number | undefined;
}

/** `pc` が今の association に渡すユーザーデータ (DCEP 以外) を記録する。 */
export function recordUserDataSends(pc: RTCPeerConnection) {
  const sctp = associationOf(pc);
  const send = sctp.send.bind(sctp);
  const sent: SentUserData[] = [];
  const record = (
    ppId: number,
    data: Buffer,
    options: SentOptions | undefined,
  ) => {
    if (ppId !== WEBRTC_DCEP) {
      sent.push({
        data: data.toString(),
        ordered: options?.ordered,
        maxRetransmits: options?.maxRetransmits,
        expiry: options?.expiry,
      });
    }
  };
  sctp.send = (streamId, ppId, data, options) => {
    record(ppId, data, options);
    return send(streamId, ppId, data, options);
  };
  const sendWithCallback = (sctp as any).sendWithCallback.bind(sctp);
  (sctp as any).sendWithCallback = (
    streamId: number,
    ppId: number,
    data: Buffer,
    expiry: number | undefined,
    maxRetransmits: number | undefined,
    ordered: boolean | undefined,
    onResult: (result: string) => void,
    onError: (error: unknown) => void,
  ) => {
    record(ppId, data, { expiry, maxRetransmits, ordered });
    sendWithCallback(
      streamId,
      ppId,
      data,
      expiry,
      maxRetransmits,
      ordered,
      onResult,
      onError,
    );
  };
  return sent;
}

/**
 * `channel` の open / message の通知を順に記録する。message は通知時点の
 * `readyState` も記録する (`onMessage:open` など)。
 */
export function recordOpenAndMessages(channel: RTCDataChannel) {
  const events: string[] = [];
  channel.stateChange.subscribe((state) => events.push(`stateChange:${state}`));
  channel.onopen = () => events.push("onopen");
  channel.addEventListener("open", () => events.push("open"));
  channel.onMessage.subscribe(() =>
    events.push(`onMessage:${channel.readyState}`),
  );
  channel.addEventListener("message", () =>
    events.push(`message:${channel.readyState}`),
  );
  channel.onmessage = () => events.push(`onmessage:${channel.readyState}`);
  return events;
}

/** ACK を先に受けた channel が open になるときの通知の並び。 */
export const OPEN_NOTIFICATIONS = [
  "stateChange:open",
  "onopen",
  "open",
] as const;

/** open の channel に 1 通届いたときの通知の並び。 */
export const MESSAGE_NOTIFICATIONS = [
  "onMessage:open",
  "message:open",
  "onmessage:open",
] as const;

/**
 * 接続済みの 2 peer で、pc1 が in-band channel "early" を作り、pc2 からの
 * DATA_CHANNEL_ACK だけを保留した状態 (pc1 の channel は OPEN 送信済みで
 * `connecting`、pc2 の channel は open)。pc1 が SCTP に渡すユーザーデータを
 * 記録し、pc1 の channel の open / message 通知を記録する。
 */
export async function channelAwaitingAck(options: ChannelOptions = {}) {
  const pair = await openChannelPair();
  const acks = holdDcepAcks(pair.pc2);
  const sends = recordUserDataSends(pair.pc1);
  const announced = new Promise<RTCDataChannel>((resolve) =>
    pair.pc2.onDataChannel.subscribe((channel) => {
      if (channel.label === "early") resolve(channel);
    }),
  );
  const local = pair.pc1.createDataChannel("early", options);
  const events = recordOpenAndMessages(local);
  const remote = await announced;
  return { ...pair, local, remote, acks, sends, events };
}

/**
 * 接続済みの association を残したまま rollback できる再ネゴシエーションを
 * `pc` に保留させる ("local": `pc` の offer、"remote": 相手の offer を適用)。
 * baseline に交渉済みの SCTP があるので、rollback は association を捨てない。
 */
export async function pendingRenegotiation(
  pc: RTCPeerConnection,
  peer: RTCPeerConnection,
  side: "local" | "remote",
) {
  if (side === "local") {
    await pc.setLocalDescription(await pc.createOffer());
  } else {
    await pc.setRemoteDescription(await peer.createOffer());
  }
  return side === "local"
    ? () => pc.setLocalDescription({ type: "rollback" })
    : () => pc.setRemoteDescription({ type: "rollback" });
}

/**
 * `pc` の rollback (NegotiationTransaction の復元) を `release()` まで止め、
 * rollback が進行中の区間を作る。
 */
export function holdRollbacks(pc: RTCPeerConnection) {
  const negotiation = (pc as any).negotiation;
  const rollback = negotiation.rollback.bind(negotiation);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  vi.spyOn(negotiation, "rollback").mockImplementation(async () => {
    started = true;
    await gate;
    return rollback();
  });
  return { release, started: () => started };
}

/**
 * 接続済みの video セッションに後付けの unordered channel を作り、pranswer で
 * 始まった (pending-only の) association で OPEN を送って ACK を保留する。
 * offerer の channel の open コールバックが `onOpen(offerer)` を呼ぶ。
 */
export async function pendingAssociationAwaitingAck(
  onOpen: (pc: RTCPeerConnection) => Promise<unknown>,
) {
  const { offerer, answerer } = await createConnectedVideoPeers();
  const local = offerer.createDataChannel("late", { ordered: false });
  const events = recordOpenAndMessages(local);
  let started: Promise<string> | undefined;
  local.addEventListener("open", () => {
    started = onOpen(offerer).then(
      () => "resolved",
      (error) => `rejected:${error?.name}`,
    );
  });
  await offerer.setLocalDescription(await offerer.createOffer());
  await answerer.setRemoteDescription(offerer.localDescription!);
  const acks = holdDcepAcks(answerer);
  const announced = answerer.onDataChannel.asPromise();
  const answer = await answerer.createAnswer();
  await answerer.setLocalDescription({ type: "pranswer", sdp: answer.sdp });
  await offerer.setRemoteDescription({
    type: "pranswer",
    sdp: answerer.localDescription!.sdp,
  });
  const [remote] = await announced;
  expect(acks.held).toHaveLength(1);
  return {
    offerer,
    answerer,
    local,
    remote,
    acks,
    events,
    /** open コールバックで始めた操作の結果 ("resolved" / "rejected:<name>")。 */
    outcome: () => started,
    /** remote から 1 通送り、open コールバックの操作と SCTP の配送を待つ。 */
    receiveEarlyMessage: async () => {
      remote.send("x");
      await vi.waitFor(() => expect(started).toBeDefined());
      await started;
      await settleSctpDeliveries();
    },
    /** open は通知され、message は通知されず統計も増えていない。 */
    expectOpenedWithoutMessage: () => {
      expect(events.slice(0, OPEN_NOTIFICATIONS.length)).toEqual([
        ...OPEN_NOTIFICATIONS,
      ]);
      expect(events.filter((e) => e.includes("essage"))).toEqual([]);
      expect(local.messagesReceived).toBe(0);
      expect(local.bytesReceived).toBe(0);
    },
    close: async () => {
      await Promise.all([offerer.close(), answerer.close()]);
    },
  };
}

/**
 * `pc` の記述操作キューの先頭に、`release()` まで終わらない操作を積む。
 * 後から呼んだ setLocalDescription / setRemoteDescription はその後ろで待つ。
 */
export function blockDescriptionQueue(pc: RTCPeerConnection) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const blocked: Promise<void> = (pc as any).enqueueDescriptionOperation(
    () => gate,
  );
  return { release, blocked };
}

/** open の 2 つの channel で、双方向に 1 通ずつ届くことを確かめる。 */
export async function expectBothWays(a: RTCDataChannel, b: RTCDataChannel) {
  const toB = new Promise((resolve) =>
    b.addEventListener("message", (e: { data: unknown }) => resolve(e.data)),
  );
  const toA = new Promise((resolve) =>
    a.addEventListener("message", (e: { data: unknown }) => resolve(e.data)),
  );
  expect(a.readyState).toBe("open");
  expect(b.readyState).toBe("open");
  a.send("a-to-b");
  b.send("b-to-a");
  await expect(toB).resolves.toBe("a-to-b");
  await expect(toA).resolves.toBe("b-to-a");
}

/**
 * Everything a rejected `send()` must leave unchanged: the channel's
 * bufferedAmount and send statistics, the DataChannel queue, and the SCTP
 * outbound queue and next TSN.
 */
export function sendStateOf(pc: RTCPeerConnection, channel: RTCDataChannel) {
  const transport = pc.sctpTransport as any;
  return {
    bufferedAmount: channel.bufferedAmount,
    messagesSent: channel.messagesSent,
    bytesSent: channel.bytesSent,
    queued: transport.dataChannelQueue.length,
    outbound: transport.sctp.outboundQueue.length,
    localTsn: internalsOf(transport.sctp).localTsn,
  };
}

/**
 * Inputs develop's `send()` rejected with a synchronous TypeError (from
 * `Buffer.byteLength`); none of them may be sent as bytes.
 */
export const UNSUPPORTED_SEND_INPUTS: {
  label: string;
  value: () => unknown;
}[] = [
  { label: "Blob", value: () => new Blob(["abc"]) },
  { label: "null", value: () => null },
  { label: "undefined", value: () => undefined },
  { label: "number", value: () => 3 },
  { label: "object", value: () => ({}) },
  { label: "array", value: () => [1, 2] },
];

/** The error develop's send() threw for `value` (Buffer.byteLength's). */
export function developSendError(value: unknown) {
  try {
    Buffer.byteLength(value as string);
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error("Buffer.byteLength accepted the input");
}
