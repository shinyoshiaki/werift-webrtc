/**
 * Issue #926 (DTLS client の固定 100ms 待機の削除と、DTLS server 作成前に届いた
 * ClientHello の保持) テストの Arrange 用ユーティリティ。
 */
import { vi } from "vitest";

import type { CandidatePair, Connection } from "../../../ice/src";
import {
  connectionDatagramEvent,
  type IceDatagramContext,
} from "../../../ice/src/internal/datagram";
import {
  DtlsVersion,
  type RTCDtlsTransport,
  type RTCPeerConnection,
  type RTCPeerConnectionConfig,
} from "../../src";
import type { RTCSessionDescriptionInit } from "../../src/sdpManager";
import { isClientHelloDatagram } from "../../src/transport/dtls-early-handshake";
import {
  createLocalPeerConnection,
  exchangeIceCandidates,
  waitForConnectionState,
} from "../utils";
import {
  nextMessage,
  waitOpen,
  waitRemoteChannel,
  withSetup,
} from "./815.helpers";

/** DTLS の構成 (行列の 1 軸)。 */
export const DTLS_VARIANTS = [
  { name: "DTLS 1.2", dtls: {} },
  { name: "DTLS 1.3", dtls: { protocolVersions: [DtlsVersion.V1_3] } },
  {
    name: "DTLS 1.3 with the cookie HelloRetryRequest",
    dtls: { protocolVersions: [DtlsVersion.V1_3], helloRetryRequest: true },
  },
  {
    // 2 share の ClientHello は 2 datagram に断片化される。
    name: "DTLS 1.3 with a fragmented hybrid ClientHello",
    dtls: {
      protocolVersions: [DtlsVersion.V1_3],
      keyExchange: "hybrid-preferred",
      hybridKeyShares: "hybrid-and-x25519",
    },
  },
] as const satisfies readonly {
  name: string;
  dtls: RTCPeerConnectionConfig["dtls"];
}[];

/** DTLS client になる側 (行列の 1 軸)。answer の a=setup で決める。 */
export const CLIENT_SIDES = [
  { clientSide: "offerer", answerSetup: "passive" },
  { clientSide: "answerer", answerSetup: "active" },
] as const;

/**
 * 先に DTLS を開始する側 (行列の 1 軸)。
 * - `server-late`: DTLS server の開始を、client の ClientHello が server 側の
 *   ICE に届くまで保留する (#926 の外れ値の順序)。
 * - `client-late`: DTLS client の開始を、server の DTLS socket ができるまで保留する。
 */
export const START_ORDERS = ["server-late", "client-late"] as const;
export type StartOrder = (typeof START_ORDERS)[number];

/** ローカルだけで接続する 2 つの PeerConnection。 */
export function createPeers(dtls: RTCPeerConnectionConfig["dtls"] = {}) {
  const offerer = createLocalPeerConnection({ dtls });
  const answerer = createLocalPeerConnection({ dtls });
  exchangeIceCandidates(offerer, answerer);
  return {
    offerer,
    answerer,
    close: () => Promise.allSettled([offerer.close(), answerer.close()]),
  };
}

/** `pc` の (BUNDLE された唯一の) DTLS transport。 */
export function dtlsOf(pc: RTCPeerConnection): RTCDtlsTransport {
  return pc.dtlsTransports[0];
}

/** `pc` の ICE connection (werift の内部 Connection)。 */
export function connectionOf(pc: RTCPeerConnection): Connection {
  return dtlsOf(pc).iceTransport.connection as Connection;
}

/**
 * handshake の開始 (`RTCDtlsTransport.start`) を `gate` が resolve するまで
 * 保留する。transport activation が呼んだ時点で `requested` が resolve する。
 */
export function holdStart(
  transport: RTCDtlsTransport,
  gate: Promise<unknown>,
  /** 保留を解いた start() の同期部分の直後 (同じ tick) に呼ばれる。 */
  afterStart: () => void = () => {},
) {
  const original = transport.start.bind(transport);
  let requested!: () => void;
  const startRequested = new Promise<void>((resolve) => {
    requested = resolve;
  });
  let started: Promise<void> | undefined;
  const spy = vi.spyOn(transport, "start").mockImplementation(() => {
    requested();
    started ??= gate.then(() => {
      spy.mockRestore();
      const starting = original();
      afterStart();
      return starting;
    });
    return started;
  });
  return { startRequested, original };
}

/**
 * `pc` が ICE へ渡した最初の ClientHello (message_seq 0) の断片を、送信の
 * たびに fragment_offset ごとに数える。再送があれば同じ offset が 2 回以上になる。
 */
export function recordFirstClientHelloSends(pc: RTCPeerConnection) {
  const connection = connectionOf(pc);
  const sends = new Map<number, number>();
  let sent!: () => void;
  const firstSent = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const original = connection.send;
  vi.spyOn(connection, "send").mockImplementation((data: Buffer) => {
    for (const offset of firstClientHelloFragmentOffsets(data)) {
      sends.set(offset, (sends.get(offset) ?? 0) + 1);
      sent();
    }
    return original.call(connection, data);
  });
  return {
    firstSent,
    /** fragment_offset ごとの送信回数 (offset 昇順)。 */
    counts: () => [...sends.entries()].sort(([a], [b]) => a - b),
  };
}

/** 1 datagram 内の、epoch 0 / message_seq 0 の ClientHello 断片の fragment_offset。 */
function firstClientHelloFragmentOffsets(packet: Buffer) {
  const offsets: number[] = [];
  let pos = 0;
  while (pos + 25 <= packet.length && packet[pos] === 22) {
    const end = pos + 13 + packet.readUInt16BE(pos + 11);
    if (end > packet.length) break;
    // handshake header: msg_type (1), length (3), message_seq (2), fragment_offset (3)
    if (
      packet.readUInt16BE(pos + 3) === 0 &&
      packet[pos + 13] === 1 &&
      packet.readUInt16BE(pos + 17) === 0
    ) {
      offsets.push(packet.readUIntBE(pos + 19, 3));
    }
    pos = end;
  }
  return offsets;
}

/** `pc` の ICE connection に届いた ClientHello datagram の context (到着順)。 */
function recordArrivedClientHellos(pc: RTCPeerConnection) {
  const arrived: IceDatagramContext[] = [];
  connectionDatagramEvent(connectionOf(pc)).subscribe((ctx) => {
    if (isClientHelloDatagram(ctx.bytes)) {
      arrived.push({ ...ctx, bytes: Buffer.from(ctx.bytes) });
    }
  });
  return arrived;
}

/** `pc` の ICE connection に ClientHello が届いたら resolve する。 */
export function clientHelloArrived(pc: RTCPeerConnection) {
  return connectionDatagramEvent(connectionOf(pc)).watch((ctx) =>
    isClientHelloDatagram(ctx.bytes),
  );
}

/** offer / answer を 1 往復する (answer の a=setup を `answerSetup` に書き換える)。 */
export async function negotiate(
  offerer: RTCPeerConnection,
  answerer: RTCPeerConnection,
  {
    answerSetup,
    beforeConnect,
  }: {
    answerSetup: "active" | "passive";
    /** 両 peer の DTLS transport ができ、まだ ICE が始まらない時点で呼ばれる。 */
    beforeConnect: () => void;
  },
) {
  await offerer.setLocalDescription(await offerer.createOffer());
  await answerer.setRemoteDescription(offerer.localDescription!);
  beforeConnect();
  const created = await answerer.createAnswer();
  const answer: RTCSessionDescriptionInit = {
    type: "answer",
    sdp: withSetup(created.sdp, answerSetup),
  };
  await answerer.setLocalDescription(answer);
  await offerer.setRemoteDescription(answer);
}

/**
 * #926 の行列 1 件: `startOrder` の順で DTLS を開始させ、DataChannel を開いて
 * メッセージを往復させる。ClientHello の送信回数と server 側の保持統計を返す。
 */
export async function connectInOrder({
  dtls,
  answerSetup,
  startOrder,
  replayClientHelloAfterStart = false,
}: {
  dtls: RTCPeerConnectionConfig["dtls"];
  answerSetup: "active" | "passive";
  startOrder: StartOrder;
  /**
   * `server-late` で、保持分を注入した直後に、届いていた ClientHello を同じ
   * context で ICE から再配送する (注入と通常経路の二重配送)。
   */
  replayClientHelloAfterStart?: boolean;
}) {
  const peers = createPeers(dtls);
  const { offerer, answerer } = peers;
  const [client, server] =
    answerSetup === "passive" ? [offerer, answerer] : [answerer, offerer];
  try {
    const channel = offerer.createDataChannel("926");
    let sends!: ReturnType<typeof recordFirstClientHelloSends>;
    let heldBeforeStart: number | undefined;
    await negotiate(offerer, answerer, {
      answerSetup,
      beforeConnect: () => {
        sends = recordFirstClientHelloSends(client);
        if (startOrder === "server-late") {
          const serverDtls = dtlsOf(server);
          const arrived = recordArrivedClientHellos(server);
          holdStart(
            serverDtls,
            clientHelloArrived(server).then(() => {
              heldBeforeStart = serverDtls.earlyClientHelloSnapshot().datagrams;
            }),
            () => {
              if (!replayClientHelloAfterStart) return;
              const event = connectionDatagramEvent(connectionOf(server));
              // 再配送は記録側にも届くので、注入時点までの分だけを配る。
              for (const ctx of [...arrived]) event.execute({ ...ctx });
            },
          );
        } else {
          holdStart(
            dtlsOf(client),
            dtlsOf(server).onStateChange.watch(
              (state) => state === "connecting",
            ),
          );
        }
      },
    });
    const remote = waitRemoteChannel(answerer, "926");
    await waitOpen(channel);
    const answererChannel = await remote;
    const echoed = nextMessage(channel);
    const received = nextMessage(answererChannel);
    channel.send("ping");
    answererChannel.send(await received);
    await Promise.all([
      waitForConnectionState(offerer, "connected"),
      waitForConnectionState(answerer, "connected"),
    ]);
    return {
      echoed: await echoed,
      clientHelloSends: sends.counts(),
      heldBeforeStart,
      serverRole: dtlsOf(server).role,
      serverCache: dtlsOf(server).earlyClientHelloSnapshot(),
    };
  } finally {
    await peers.close();
  }
}

/**
 * ICE で認証済み (Binding Request 受信済み) の pair から届いたように見える
 * datagram の context。キャッシュ単体の検証で使う。
 */
export function authenticatedContext(
  bytes: Buffer,
  overrides: Partial<IceDatagramContext> = {},
): IceDatagramContext {
  const source = overrides.source ?? (["192.0.2.1", 5000] as [string, number]);
  // pair: undefined を明示したときは pair なしにする。
  const pair = "pair" in overrides ? overrides.pair : fakePair(source);
  return {
    bytes,
    source,
    protocol: pair?.protocol as IceDatagramContext["protocol"],
    pair,
    generation: overrides.generation ?? 0,
    authenticated: overrides.authenticated ?? true,
    fromPreviousSelectedPair: overrides.fromPreviousSelectedPair,
  };
}

/** remote が `remote` の、Binding Request を受けた pair (テスト用の最小形)。 */
export function fakePair(remote: readonly [string, number]) {
  return {
    protocol: {},
    remoteAddr: [remote[0], remote[1]],
    nominated: false,
    state: "in-progress",
    responsesReceived: 0,
    requestsReceived: 1,
  } as unknown as CandidatePair;
}

/**
 * epoch 0 の ClientHello 断片 1 つを持つ DTLS record (record seq と本文は任意)。
 * キャッシュ単体の検証用で、DTLS として正しい ClientHello ではない。
 */
export function clientHelloRecord({
  recordSeq = 0,
  body = Buffer.alloc(32, 1),
  fragmentOffset = 0,
}: {
  recordSeq?: number;
  body?: Buffer;
  fragmentOffset?: number;
} = {}) {
  const handshake = Buffer.alloc(12);
  handshake[0] = 1; // client_hello
  handshake.writeUIntBE(body.length + fragmentOffset, 1, 3);
  handshake.writeUInt16BE(0, 4); // message_seq
  handshake.writeUIntBE(fragmentOffset, 6, 3);
  handshake.writeUIntBE(body.length, 9, 3);
  const header = Buffer.alloc(13);
  header[0] = 22; // handshake
  header.writeUInt16BE(0xfefd, 1);
  header.writeUInt16BE(0, 3); // epoch
  header.writeUIntBE(recordSeq, 5, 6);
  header.writeUInt16BE(handshake.length + body.length, 11);
  return Buffer.concat([header, handshake, body]);
}
