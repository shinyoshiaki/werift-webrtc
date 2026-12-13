import {
  DataChunk,
  ForwardTsnChunk,
  parsePacket,
} from "../../../sctp/src/chunk";
import {
  type RTCDataChannel,
  type RTCDataChannelMessageData,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
} from "../../src";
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

export function peersBeforeConnect() {
  const pc1 = new RTCPeerConnection();
  const pc2 = new RTCPeerConnection();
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
  sctp.send = (streamId, ppId, data, options) => {
    if (ppId !== WEBRTC_DCEP) {
      sent.push({
        data: data.toString(),
        ordered: options?.ordered,
        maxRetransmits: options?.maxRetransmits,
        expiry: options?.expiry,
      });
    }
    return send(streamId, ppId, data, options);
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
