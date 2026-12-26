import { readFileSync } from "fs";
import { setImmediate as waitImmediate } from "timers/promises";
import { setFlagsFromString } from "v8";
import { expect, type Mock, vi } from "vitest";

import { runInNewContext } from "vm";

import {
  SCTP,
  SCTP_STATE,
  SCTPSendPermissionRevokedError,
  SctpSendResult,
} from "../src";
import {
  type Chunk,
  CookieAckChunk,
  CookieEchoChunk,
  DataChunk,
  ForwardTsnChunk,
  InitAckChunk,
  InitChunk,
  parsePacket,
  ReconfigChunk,
  SackChunk,
  serializePacket,
} from "../src/chunk";
import { FifoQueue } from "../src/imports/common";
import { crc32c } from "../src/imports/commonSansIo";
import {
  OutgoingSSNResetRequestParam,
  ReconfigResponseParam,
  reconfigResult,
} from "../src/param";
import type { Transport } from "../src/transport";

export function load(name: string) {
  return readFileSync("./tests/data/" + name);
}

/**
 * Arrange: transport whose sends can be held open or made to fail, so tests
 * can interleave cancellation with an in-flight chunk.
 */
export function createControlledTransport() {
  const sent: Buffer[] = [];
  let hold: Promise<void> | undefined;
  let release = () => {};
  let failSends: "loss" | "revoked" | undefined;
  const transport: Transport = {
    send: async (data: Buffer) => {
      if (failSends === "revoked") {
        throw new SCTPSendPermissionRevokedError("transport rejected");
      }
      if (failSends === "loss") throw new Error("transport rejected");
      sent.push(data);
      if (hold) await hold;
    },
    close: () => {},
  };
  return {
    transport,
    sent,
    /** Keep subsequent sends pending until `release()`. */
    holdSends: () => {
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    release: () => {
      hold = undefined;
      release();
    },
    /**
     * Make subsequent sends reject. `loss` is an ordinary send failure;
     * `revoked` is the transport withdrawing the start's send permission.
     */
    failSends: (kind: "loss" | "revoked" = "loss") => {
      failSends = kind;
    },
    restoreSends: () => {
      failSends = undefined;
    },
  };
}

/**
 * Arrange: transport that records every packet (and shows it to `onPacket`
 * at the moment it is handed over) and can hold the sends made while
 * `hold()` is on until `release()`, so a test can interleave SACK, T3,
 * lifetime expiry and close with a pending lower-layer send.
 */
export function createHoldableTransport(onPacket?: (packet: Buffer) => void) {
  const sent: Buffer[] = [];
  let holding = false;
  let held: (() => void)[] = [];
  const transport: Transport = {
    send: (data: Buffer) => {
      sent.push(data);
      onPacket?.(data);
      if (!holding) return Promise.resolve();
      return new Promise<void>((resolve) => held.push(resolve));
    },
    close: () => {},
  };
  return {
    transport,
    sent,
    /** Keep the sends made from now on pending until `release()`. */
    hold: () => {
      holding = true;
    },
    /** Complete every held send and stop holding. */
    release: () => {
      holding = false;
      const pending = held;
      held = [];
      for (const resolve of pending) resolve();
    },
    /** Number of sends currently held. */
    heldCount: () => held.length,
  };
}

/**
 * Arrange: a copy of `data` in an ArrayBuffer of its own (as a DTLS record
 * decrypted by `decipher.update` is), so it can be transferred; Node's
 * pooled small Buffers cannot.
 */
export function inDedicatedArrayBuffer(data: Buffer): Buffer {
  const own = Buffer.from(new ArrayBuffer(data.length));
  data.copy(own);
  return own;
}

/**
 * Act: transfers (detaches) the ArrayBuffer under `data`, with
 * structuredClone or the given `transfer` (e.g. MessagePort.postMessage).
 * Returns whether it was transferred; a Buffer from Node's pool is refused.
 */
export function detachArrayBuffer(
  data: Buffer,
  transfer: (buffer: ArrayBuffer) => void = (buffer) => {
    structuredClone(buffer, { transfer: [buffer] });
  },
): boolean {
  try {
    transfer(data.buffer as ArrayBuffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * Arrange: deliver an INIT_ACK (with state cookie) to an initiator in
 * COOKIE_WAIT. `params` are added to it (e.g. the PR-SCTP announcement).
 */
export async function receiveInitAck(
  sctp: SCTP,
  params: [number, Buffer][] = [],
) {
  const ack = new InitAckChunk();
  ack.initiateTag = 0x5678;
  ack.advertisedRwnd = 131072;
  ack.outboundStreams = 65535;
  ack.inboundStreams = 65535;
  ack.initialTsn = 1;
  ack.params.push([0x0007, Buffer.from("cookie")]);
  ack.params.push(...params);
  const packet = serializePacket(
    5001,
    5000,
    (sctp as unknown as { localVerificationTag: number }).localVerificationTag,
    ack,
  );
  await (
    sctp as unknown as { handleData: (data: Buffer) => Promise<void> }
  ).handleData(packet);
}

type SctpInternals = {
  localVerificationTag: number;
  handleData: (data: Buffer) => Promise<void>;
};

/**
 * Arrange: drive a responder through INIT so it issues a state cookie.
 * Returns the cookie from the INIT_ACK it sent.
 */
export async function receiveInitAndTakeCookie(
  sctp: SCTP,
  sent: Buffer[],
): Promise<Buffer> {
  const init = new InitChunk();
  init.initiateTag = 0x5678;
  init.advertisedRwnd = 131072;
  init.outboundStreams = 65535;
  init.inboundStreams = 65535;
  init.initialTsn = 1;
  await (sctp as unknown as SctpInternals).handleData(
    serializePacket(5001, 5000, 0, init),
  );
  const initAck = parsePacket(sent[sent.length - 1])[3][0] as InitAckChunk;
  return initAck.params.find(([type]) => type === 0x0007)![1];
}

/**
 * Arrange: deliver an INIT whose common-header verification tag is `tag`.
 * RFC 9260 requires 0; an older werift (<= 0.26) that answered our INIT
 * before its own start() sends its INIT with the tag it learned from ours.
 */
export async function receiveInitTagged(
  sctp: SCTP,
  tag: number,
  {
    initiateTag = 0x5678,
    initialTsn = 1,
    params = [],
  }: {
    initiateTag?: number;
    initialTsn?: number;
    params?: [number, Buffer][];
  } = {},
) {
  const init = new InitChunk();
  init.initiateTag = initiateTag;
  init.advertisedRwnd = 131072;
  init.outboundStreams = 65535;
  init.inboundStreams = 65535;
  init.initialTsn = initialTsn;
  init.params.push(...params);
  await (sctp as unknown as SctpInternals).handleData(
    serializePacket(5001, 5000, tag, init),
  );
}

/** Act: the initiator in COOKIE_ECHOED receives the peer's COOKIE ACK. */
export async function receiveCookieAck(sctp: SCTP) {
  await (sctp as any).handleData(
    serializePacket(
      5001,
      5000,
      (sctp as any).localVerificationTag,
      new CookieAckChunk(),
    ),
  );
}

/** Arrange: the verification tag `sctp` puts in its INIT / INIT_ACK. */
export function localVerificationTagOf(sctp: SCTP) {
  return (sctp as unknown as SctpInternals).localVerificationTag;
}

/** Assert helper: [verification tag, first chunk type] of each sent packet. */
export function sentTagsAndTypes(sent: Buffer[]) {
  return sent.map((packet) => {
    const [, , tag, chunks] = parsePacket(packet);
    return [tag, chunks[0].type] as const;
  });
}

/** Arrange: deliver a COOKIE_ECHO carrying `cookie` to a responder. */
export async function receiveCookieEcho(sctp: SCTP, cookie: Buffer) {
  const echo = new CookieEchoChunk();
  echo.body = cookie;
  const internals = sctp as unknown as SctpInternals;
  await internals.handleData(
    serializePacket(5001, 5000, internals.localVerificationTag, echo),
  );
}

/**
 * Arrange: one entry per packet a transport has sent, the type of its first
 * chunk. Handshake chunks (INIT, INIT_ACK, COOKIE_ECHO, COOKIE_ACK) always
 * lead their packet, so this is the packet sequence of a handshake; use
 * `sentPacketChunkTypes` to see what else a packet bundles.
 */
export function sentChunkTypes(sent: Buffer[]) {
  return sent.map((packet) => parsePacket(packet)[3][0].type);
}

/** Arrange: the chunk types of every packet a transport has sent, per packet. */
export function sentPacketChunkTypes(sent: Buffer[]) {
  return sent.map((packet) => parsePacket(packet)[3].map((c) => c.type));
}

/** Builds the queue type SCTP keeps sent / outbound DATA chunks in. */
export const createChunkQueue = (chunks: DataChunk[] = []) =>
  new FifoQueue<DataChunk>(chunks);

/**
 * In-memory datagram transport. Packets are delivered to the peer on a later
 * macrotask (setImmediate) like a real socket would, so timers keep running.
 */
export class MemoryTransport implements Transport {
  private readonly drop?: (buf: Buffer, index: number) => boolean;

  onData?: (buf: Buffer) => void;
  peer?: MemoryTransport;
  closed = false;
  sentPackets = 0;
  droppedPackets = 0;

  /** Return true to drop the packet (index = number of packets sent before). */
  constructor(drop?: (buf: Buffer, index: number) => boolean) {
    this.drop = drop;
  }

  send = async (buf: Buffer) => {
    const index = this.sentPackets++;
    if (this.closed) return;
    if (this.drop?.(buf, index)) {
      this.droppedPackets++;
      return;
    }
    const peer = this.peer;
    setImmediate(() => {
      if (peer && !peer.closed) peer.onData?.(buf);
    });
  };

  close() {
    this.closed = true;
  }
}

export const createMemoryTransportPair = (
  options: {
    dropClient?: (buf: Buffer, index: number) => boolean;
    dropServer?: (buf: Buffer, index: number) => boolean;
  } = {},
) => {
  const client = new MemoryTransport(options.dropClient);
  const server = new MemoryTransport(options.dropServer);
  client.peer = server;
  server.peer = client;
  return { client, server };
};

/** Creates a client/server SCTP pair over memory transports and waits until both are connected. */
export const createConnectedSctpPair = async (
  options: Parameters<typeof createMemoryTransportPair>[0] = {},
) => {
  const transports = createMemoryTransportPair(options);
  const client = SCTP.client(transports.client);
  const server = SCTP.server(transports.server);

  const connected = Promise.all([
    client.stateChanged.connected.asPromise(),
    server.stateChanged.connected.asPromise(),
  ]);
  await Promise.all([client.start(5000), server.start(5000)]);
  await connected;

  const stop = async () => {
    await client.stop();
    await server.stop();
    transports.client.close();
    transports.server.close();
  };

  return { client, server, transports, stop };
};

/** Deterministic payloads; message i carries its index in the first 4 bytes. */
export const createMessages = (count: number, size: number) =>
  [...Array(count)].map((_, i) => {
    const buf = Buffer.alloc(Math.max(4, size), i % 251);
    buf.writeUInt32BE(i, 0);
    return buf;
  });

/** Collects messages received by an SCTP endpoint until `count` arrived. */
export const collectMessages = (sctp: SCTP, count: number) => {
  const received: Buffer[] = [];
  const done = new Promise<Buffer[]>((resolve) => {
    if (count === 0) resolve(received);
    sctp.onReceive.subscribe((_streamId, _ppId, data) => {
      received.push(data);
      if (received.length === count) resolve(received);
    });
  });
  return { received, done };
};

/**
 * Measures how long the event loop is blocked: a heartbeat interval records
 * the maximum delay between its expected and actual firing.
 */
export const startEventLoopLagMonitor = (intervalMs = 10) => {
  let maxLagMs = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxLagMs = Math.max(maxLagMs, now - last - intervalMs);
    last = now;
  }, intervalMs);
  return {
    get maxLagMs() {
      return maxLagMs;
    },
    stop: () => {
      clearInterval(timer);
      return maxLagMs;
    },
  };
};

/**
 * Queues `count` messages at once on `sender` and waits until `receiver`
 * got all of them. Returns elapsed time and the event loop lag during transfer.
 */
export const runBurstTransfer = async (
  sender: SCTP,
  receiver: SCTP,
  messages: Buffer[],
  ppId = 53,
) => {
  const { done } = collectMessages(receiver, messages.length);
  const monitor = startEventLoopLagMonitor();
  const started = performance.now();
  const cpuStarted = process.cpuUsage();
  const sends = messages.map((m) => sender.send(0, ppId, m));
  const received = await done;
  await Promise.all(sends);
  const elapsedMs = performance.now() - started;
  const cpu = process.cpuUsage(cpuStarted);
  const cpuElapsedMs = (cpu.user + cpu.system) / 1000;
  const maxLagMs = monitor.stop();
  return { received, elapsedMs, cpuElapsedMs, maxLagMs };
};

/**
 * Drop predicate for MemoryTransport: drops the DATA packets (first chunk
 * type 0) whose 0-based DATA packet index is in `indexes`.
 */
export const dropDataPacketsAt = (indexes: number[]) => {
  const targets = new Set(indexes);
  let dataIndex = 0;
  return (buf: Buffer) => {
    if (buf.length <= 12 || buf[12] !== 0) return false;
    return targets.has(dataIndex++);
  };
};

/**
 * Drop predicate for MemoryTransport: drops the first `count` packets that
 * carry a Re-configuration Response with Success - Performed (lost response).
 */
export const dropReconfigSuccessResponses = (count = 1) => {
  let dropped = 0;
  return (buf: Buffer) => {
    if (dropped >= count) return false;
    const hasSuccess = parsePacket(buf)[3].some(
      (chunk) =>
        chunk.type === ReconfigChunk.type &&
        (chunk as ReconfigChunk).params.some(
          ([type, body]) =>
            type === ReconfigResponseParam.type &&
            ReconfigResponseParam.parse(body).result ===
              reconfigResult.ReconfigResultSuccessPerformed,
        ),
    );
    if (hasSuccess) dropped++;
    return hasSuccess;
  };
};

let cachedGc: (() => void) | undefined;

/**
 * V8 の `gc()`。`--expose-gc` なら `globalThis.gc`、なければ実行時にフラグを立てて
 * 取り出す (既定の vitest 設定は `execArgv` を渡さない)。
 */
const collectGarbage = () => {
  if (!cachedGc) {
    const exposed = (globalThis as typeof globalThis & { gc?: () => void }).gc;
    if (typeof exposed === "function") {
      cachedGc = exposed;
    } else {
      setFlagsFromString("--expose-gc");
      cachedGc = runInNewContext("gc") as () => void;
    }
  }
  cachedGc();
};

/**
 * Runs a burst of `count` messages on a fresh pair and returns the elapsed time.
 *
 * The heap is collected right before the measurement so that every run starts
 * from the same GC state. Otherwise a small run that follows a large one
 * (heap already grown, no collection needed) looks much cheaper per message
 * than a run that pays for its own collections, which skews size ratios.
 */
export const measureBurstTransfer = async (count: number, size: number) => {
  const pair = await createConnectedSctpPair();
  try {
    const messages = createMessages(count, size);
    collectGarbage();
    return await runBurstTransfer(pair.client, pair.server, messages);
  } finally {
    await pair.stop();
  }
};

/** Chunk types carried by one serialized SCTP packet. */
const packetChunkTypes = (buf: Buffer) =>
  parsePacket(buf)[3].map((chunk) => chunk.type);

/**
 * Arrange: two SCTP endpoints with the given roles over memory transports.
 * `ignoredBySecond` drops the chunk types the first endpoint sends that the
 * second endpoint would ignore, emulating a peer that picks the initiator by
 * another rule (an older werift initiator ignores INIT and COOKIE_ECHO).
 */
export const createSctpEndpointPair = ({
  roles,
  ignoredBySecond = [],
}: {
  roles: ["client" | "server", "client" | "server"];
  ignoredBySecond?: number[];
}) => {
  /** Every packet either endpoint sent, in send order, as its chunk types. */
  const packets: { from: "first" | "second"; types: number[] }[] = [];
  const transports = createMemoryTransportPair({
    dropClient: (buf) => {
      const types = packetChunkTypes(buf);
      packets.push({ from: "first", types });
      return types.some((type) => ignoredBySecond.includes(type));
    },
    dropServer: (buf) => {
      packets.push({ from: "second", types: packetChunkTypes(buf) });
      return false;
    },
  });
  const create = (role: "client" | "server", transport: MemoryTransport) =>
    role === "client" ? SCTP.client(transport) : SCTP.server(transport);
  const first = create(roles[0], transports.client);
  const second = create(roles[1], transports.server);
  const connected = Promise.all(
    [first, second].map((sctp) => sctp.stateChanged.connected.asPromise()),
  );
  const stop = async () => {
    await first.stop();
    await second.stop();
    transports.client.close();
    transports.server.close();
  };
  return { first, second, connected, stop, packets };
};

/** Arrange: chunk types an old werift initiator ignores. */
export const LEGACY_INITIATOR_IGNORED = [InitChunk.type, CookieEchoChunk.type];

/**
 * Arrange: two unstarted endpoints with the given roles whose packets in both
 * directions are recorded (`wire`) and dropped while `dropIf` says so. Fake
 * setTimeout / Date are installed first so T1 retransmissions can be advanced;
 * MemoryTransport's setImmediate stays real. Each endpoint's connection state
 * changes are recorded in `states`.
 */
export const createLossyEndpointPair = (
  roles: ["client" | "server", "client" | "server"],
) => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
  const control = {
    dropIf: undefined as (() => boolean) | undefined,
    wire: [] as { tag: number; chunks: Chunk[] }[],
  };
  const record = (buf: Buffer) => {
    const [, , tag, chunks] = parsePacket(buf);
    control.wire.push({ tag, chunks });
    return control.dropIf?.() ?? false;
  };
  const transports = createMemoryTransportPair({
    dropClient: record,
    dropServer: record,
  });
  const create = (role: "client" | "server", transport: MemoryTransport) =>
    role === "client" ? SCTP.client(transport) : SCTP.server(transport);
  const endpoints = [
    create(roles[0], transports.client),
    create(roles[1], transports.server),
  ] as const;
  const states = endpoints.map((sctp) => {
    const history: string[] = [];
    for (const state of ["connecting", "connected", "closed"] as const) {
      sctp.stateChanged[state].subscribe(() => history.push(state));
    }
    return history;
  });
  const stop = async () => {
    vi.useRealTimers();
    for (const sctp of endpoints) await sctp.stop();
    transports.client.close();
    transports.server.close();
  };
  return { endpoints, states, control, stop };
};

/**
 * Unstarted client SCTP over a vi.fn transport that records sent packets.
 * `established` puts it in ESTABLISHED state so DATA/HEARTBEAT can flow.
 */
export type MockSctpTransport = Transport & {
  send: Mock<(buf: Buffer) => Promise<void>>;
  close: Mock<() => void>;
};

export const createMockSctp = ({ established = false } = {}) => {
  const transport: MockSctpTransport = {
    send: vi.fn(async (_buf: Buffer) => {}),
    close: vi.fn(),
  };
  const sctp = SCTP.client(transport, 5000);
  sctp.setRemotePort(5001);
  if (established) {
    (sctp as any).associationState = SCTP_STATE.ESTABLISHED;
    // As after a handshake with a peer that announced PR-SCTP (as werift and
    // browsers do); a test of a peer without it sets this back to false.
    sctp.remotePartialReliability = true;
  }
  return { sctp, transport };
};

/**
 * ESTABLISHED mock SCTP whose peer advertised a zero receive window and that
 * has no DATA in flight, so transmit() cannot send queued DATA.
 */
export const createZeroWindowMockSctp = () => {
  const mock = createMockSctp({ established: true });
  (mock.sctp as any).peerAdvertisedRwnd = 0;
  return mock;
};

/** Lets pending async sends / transmits settle. */
export const settle = async (times = 5) => {
  for (let i = 0; i < times; i++) {
    await waitImmediate();
  }
};

/** Act: fires the T3-rtx timer of a mock SCTP immediately and lets the transmit settle. */
export const fireT3 = async (sctp: SCTP) => {
  (sctp as any).timer3Cancel();
  (sctp as any).timer3Expired();
  await settle();
};

/** Chunks of every packet sent through the mock transport from call index `from`. */
export const sentChunks = (transport: MockSctpTransport, from = 0): Chunk[] =>
  transport.send.mock.calls
    .slice(from)
    .flatMap(([buf]) => parsePacket(buf as Buffer)[3]);

/** TSNs of DATA chunks sent from call index `from`. */
export const sentDataTsns = (transport: MockSctpTransport, from = 0) =>
  sentChunks(transport, from)
    .filter((c): c is DataChunk => c instanceof DataChunk)
    .map((c) => c.tsn);

/**
 * Blocks transport.send until `release()` so chunks marked for retransmission
 * stay pending while other events (SACK, T3) are processed.
 */
export const holdTransport = (transport: MockSctpTransport) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  transport.send.mockImplementation(async () => {
    await gate;
  });
  return {
    release: () => {
      transport.send.mockImplementation(async () => {});
      release();
    },
  };
};

export const buildSack = (
  cumulativeTsn: number,
  gaps: [number, number][] = [],
  advertisedRwnd = 1024 * 1024,
) => {
  const sack = new SackChunk(0, undefined);
  sack.cumulativeTsn = cumulativeTsn;
  sack.gaps = gaps;
  sack.advertisedRwnd = advertisedRwnd;
  return sack;
};

export const receiveSack = (sctp: SCTP, sack: SackChunk): Promise<void> =>
  (sctp as any).receiveSackChunk(sack);

/** TSN preceding `tsn` with uint32 wrap-around. */
export const tsnBefore = (tsn: number) => (tsn + 0xffffffff) % 0x100000000;

export const outboundQueueOf = (sctp: SCTP): FifoQueue<DataChunk> =>
  (sctp as any).outboundQueue;

export const sentQueueOf = (sctp: SCTP): DataChunk[] => [
  ...(sctp as any).sentQueue,
];

export const flightSizeOf = (sctp: SCTP): number => (sctp as any).flightSize;

/**
 * flightSize must equal the bookSize sum of in-flight chunks in sentQueue,
 * never be negative, and be 0 once sentQueue is empty.
 */
export const expectFlightSizeInvariant = (sctp: SCTP) => {
  const sentQueue = sentQueueOf(sctp);
  const inFlightBytes = sentQueue
    .filter((c) => c.inFlight)
    .reduce((sum, c) => sum + c.bookSize, 0);
  const flightSize = flightSizeOf(sctp);
  expect(flightSize).toBe(inFlightBytes);
  expect(flightSize).toBeGreaterThanOrEqual(0);
  if (sentQueue.length === 0) {
    expect(flightSize).toBe(0);
  }
};

/** Cancels timers and stops the SCTP so no open handle is left. */
export const disposeMockSctp = async (sctp: SCTP) => {
  // Unblock a transport held by holdTransport() so stop() can send ABORT.
  (sctp as any).transport.send.mockImplementation?.(async () => {});
  (sctp as any).timer3Cancel();
  (sctp as any).heartbeatCancel();
  await sctp.stop();
};

/**
 * Drop predicate for MemoryTransport that records every chunk sent and drops
 * packets by chunk kind: DATA while `dropData`, SACK while `dropSack`, the next
 * `dropForwardTsnCount` FORWARD-TSNs, and whatever `dropIf` (e.g. seeded random
 * loss) selects. Other packets pass. Dropped SACK packets are kept in
 * `heldSacks` so a test can deliver them late.
 */
export const createDataDropRecorder = () => {
  const recorder = {
    dropData: false,
    dropSack: false,
    /** Number of upcoming FORWARD-TSN packets to drop. */
    dropForwardTsnCount: 0,
    dropIf: undefined as ((chunks: Chunk[]) => boolean) | undefined,
    sentChunks: [] as Chunk[],
    heldSacks: [] as Buffer[],
    drop: (buf: Buffer) => {
      const [, , , chunks] = parsePacket(buf);
      recorder.sentChunks.push(...chunks);
      if (
        recorder.dropForwardTsnCount > 0 &&
        chunks.some((c) => c instanceof ForwardTsnChunk)
      ) {
        recorder.dropForwardTsnCount--;
        return true;
      }
      if (recorder.dropSack && chunks.some((c) => c instanceof SackChunk)) {
        recorder.heldSacks.push(buf);
        return true;
      }
      if (recorder.dropIf?.(chunks)) return true;
      return recorder.dropData && chunks.some((c) => c instanceof DataChunk);
    },
  };
  return recorder;
};

/**
 * Connected pair whose client packets (`recorder`) and server packets
 * (`serverRecorder`) can be dropped, with fake setTimeout / Date installed
 * after the handshake so T3-rtx and chunk lifetimes can be advanced.
 * MemoryTransport's setImmediate stays real.
 */
export const createLossyPrSctpPair = async () => {
  const recorder = createDataDropRecorder();
  const serverRecorder = createDataDropRecorder();
  const pair = await createConnectedSctpPair({
    dropClient: recorder.drop,
    dropServer: serverRecorder.drop,
  });
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });

  const stop = async () => {
    vi.useRealTimers();
    await pair.stop();
  };

  return { ...pair, recorder, serverRecorder, stop };
};

/** Fake time well past the initial T3-rtx (SCTP_RTO_INITIAL = 3s). */
export const PAST_T3_MS = 3_100;

/** Act: advance fake time past T3-rtx and let the deliveries it triggers run. */
export const advancePastT3 = async () => {
  await vi.advanceTimersByTimeAsync(PAST_T3_MS);
  // Enough turns for a 20 kB message with slow start: a round trip takes
  // three (delivery, the SACK at the end of the turn, its delivery).
  await flushImmediates(60);
};

/** DATA chunks a drop recorder saw, in send order (including dropped ones). */
export const recordedData = (recorder: { sentChunks: Chunk[] }) =>
  recorder.sentChunks.filter((c): c is DataChunk => c instanceof DataChunk);

/** FORWARD-TSN chunks a drop recorder saw, in send order (including dropped ones). */
export const recordedForwardTsns = (recorder: { sentChunks: Chunk[] }) =>
  recorder.sentChunks.filter(
    (c): c is ForwardTsnChunk => c instanceof ForwardTsnChunk,
  );

/** FORWARD-TSN chunks sent through the mock transport from call index `from`. */
export const sentForwardTsns = (transport: MockSctpTransport, from = 0) =>
  sentChunks(transport, from).filter(
    (c): c is ForwardTsnChunk => c instanceof ForwardTsnChunk,
  );

/**
 * Sends one message and returns the TSNs of its chunks. Ordered unless
 * `options.ordered` is `false`, like `SCTP.send()` without options.
 */
export const sendMessage = async (
  sctp: SCTP,
  size: number,
  options: Parameters<SCTP["send"]>[3] = {},
) => {
  const before = sentQueueOf(sctp).length;
  await sctp.send(0, 51, Buffer.alloc(size, 1), { ordered: true, ...options });
  await settle();
  return sentQueueOf(sctp)
    .slice(before)
    .map((c) => c.tsn);
};

/**
 * Arrange for Fast Retransmit of a head message: sends one message with
 * `headOptions` and then three reliable messages behind it, and returns the
 * head TSN. Pair it with `reportHeadMissing`.
 */
export const sendHeadWithThreeFollowers = async (
  sctp: SCTP,
  headOptions: Parameters<SCTP["send"]>[3] = {},
) => {
  const [head] = await sendMessage(sctp, 100, headOptions);
  for (let i = 0; i < 3; i++) await sendMessage(sctp, 100);
  return head;
};

/**
 * Act: receives three SACKs that each gap-ack one more follower of `head`
 * (sent by `sendHeadWithThreeFollowers`) and report `head` missing, so the
 * third one is the third miss indication (RFC 9260 §7.2.4).
 */
export const reportHeadMissing = async (sctp: SCTP, head: number) => {
  for (const end of [2, 3, 4]) {
    await receiveSack(sctp, buildSack(tsnBefore(head), [[2, end]]));
  }
};

/**
 * Arrange: `createLossyPrSctpPair` whose client DATA is dropped
 * (`recorder.dropData = true`) and whose server deliveries are collected in
 * `received`, each mapped by `label` (the payload as a string by default).
 */
export const createDataLossPair = async (
  label: (data: Buffer) => string = (data) => data.toString(),
) => {
  const pair = await createLossyPrSctpPair();
  pair.recorder.dropData = true;
  const received: string[] = [];
  pair.server.onReceive.subscribe((_streamId, _ppId, data) => {
    received.push(label(data));
  });
  return { pair, received };
};

/** Lets MemoryTransport deliveries (setImmediate) and their handlers run. */
export const flushImmediates = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

/**
 * Sender bookkeeping that must hold at any time: flightSize equals the bytes of
 * the chunks counted in flight, and a counted chunk is neither gap-acked nor
 * waiting for retransmission. Returns a description of the first violation.
 */
export const findFlightSizeViolation = (sctp: SCTP) => {
  const sender = sctp as any;
  const sentQueue: DataChunk[] = [...sender.sentQueue];
  const inFlight = sentQueue.filter((c) => c.inFlight);
  const bytes = inFlight.reduce((acc, c) => acc + c.bookSize, 0);
  if (bytes !== sender.flightSize) {
    return `flightSize ${sender.flightSize} != in-flight bytes ${bytes}`;
  }
  const bad = inFlight.find((c) => c.acked || c.retransmit);
  if (bad) {
    return `tsn ${bad.tsn} counted in flight while acked=${bad.acked} retransmit=${bad.retransmit}`;
  }
  return undefined;
};

/** Bytes a DATA chunk of `payloadLength` occupies on the wire: 16-byte header + payload padded to 4. */
export const dataChunkWireSize = (payloadLength: number) =>
  16 + Math.ceil(payloadLength / 4) * 4;

/**
 * Oracle of the sender's congestion control, observed from outside its
 * bookkeeping (the chunks' wire sizes and the T3 / Fast Retransmit marks):
 * - new data goes out only while the DATA already in flight, counted at its
 *   wire size, is below cwnd (RFC 9260 §6.1 B / §7.2);
 * - a chunk is marked for Fast Retransmit at most once per transmission
 *   round started by the T3-rtx timer (RFC 9260 §7.2.4).
 * Returns the violations found so far and the counts of the marks.
 */
export const observeCongestionControl = (sctp: SCTP) => {
  const sender = sctp as any;
  const violations: string[] = [];
  const fastRetransmits = new Map<DataChunk, number>();
  const t3Rounds = new Map<DataChunk, number>();
  const counts = { newData: 0, fastRetransmits: 0, t3: 0 };

  const strike = sender.strikeChunk.bind(sender);
  sender.strikeChunk = (chunk: DataChunk) => {
    const marked = strike(chunk);
    if (marked) {
      counts.fastRetransmits++;
      const n = (fastRetransmits.get(chunk) ?? 0) + 1;
      fastRetransmits.set(chunk, n);
      if (n > 1 + (t3Rounds.get(chunk) ?? 0)) {
        violations.push(
          `tsn ${chunk.tsn} fast-retransmitted ${n} times in ${t3Rounds.get(chunk) ?? 0} T3 rounds`,
        );
      }
    }
    return marked;
  };
  const t3 = sender.timer3Expired;
  sender.timer3Expired = () => {
    counts.t3++;
    for (const chunk of sender.sentQueue as DataChunk[]) {
      if (!chunk.acked && !chunk.abandoned) {
        t3Rounds.set(chunk, (t3Rounds.get(chunk) ?? 0) + 1);
      }
    }
    t3();
  };
  // Observed where the sender decides to send a chunk (it counts it in
  // flight), not at the transport: chunks of one transmission are bundled
  // and handed to the transport together after all of them were decided.
  const increase = sender.flightSizeIncrease.bind(sender);
  sender.flightSizeIncrease = (chunk: DataChunk) => {
    if (chunk.sentCount === 0 && !chunk.inFlight) {
      counts.newData++;
      // The chunk is not counted in flight yet: the others must be below cwnd.
      const others = ([...sender.sentQueue] as DataChunk[])
        .filter((c) => c.inFlight && c !== chunk)
        .reduce((sum, c) => sum + dataChunkWireSize(c.userData.length), 0);
      if (others >= sender.cwnd) {
        violations.push(
          `new tsn ${chunk.tsn} sent with ${others} wire bytes in flight >= cwnd ${sender.cwnd}`,
        );
      }
    }
    return increase(chunk);
  };
  return { violations, counts };
};

// # stream reset (RFC 6525) helpers

const DATA_FLAG_LAST_FRAG = 0x01;
const DATA_FLAG_FIRST_FRAG = 0x02;
const DATA_FLAG_UNORDERED = 0x04;

/** Builds one DATA chunk. `fragment` selects the B/E flags (default: whole message). */
export const createDataChunk = ({
  tsn,
  streamId = 1,
  ssn = 0,
  data = "x",
  fragment = "whole",
  unordered = false,
}: {
  tsn: number;
  streamId?: number;
  ssn?: number;
  data?: string;
  fragment?: "whole" | "first" | "middle" | "last";
  unordered?: boolean;
}) => {
  const chunk = new DataChunk(0, undefined);
  chunk.flags =
    (fragment === "whole" || fragment === "first" ? DATA_FLAG_FIRST_FRAG : 0) |
    (fragment === "whole" || fragment === "last" ? DATA_FLAG_LAST_FRAG : 0) |
    (unordered ? DATA_FLAG_UNORDERED : 0);
  chunk.tsn = tsn;
  chunk.streamId = streamId;
  chunk.streamSeqNum = ssn;
  chunk.protocol = 51;
  chunk.userData = Buffer.from(data);
  return chunk;
};

/** Builds a RE-CONFIG chunk carrying one Outgoing SSN Reset Request. */
export const createResetRequestChunk = ({
  requestSequence,
  lastTsn,
  streams,
  responseSequence = 0,
}: {
  requestSequence: number;
  lastTsn: number;
  streams: number[];
  responseSequence?: number;
}) => {
  const param = new OutgoingSSNResetRequestParam(
    requestSequence,
    responseSequence,
    lastTsn,
    streams,
  );
  const chunk = new ReconfigChunk();
  chunk.params.push([param.type, param.bytes]);
  return chunk;
};

/** Builds a RE-CONFIG chunk carrying one Re-configuration Response. */
export const createReconfigResponseChunk = (
  responseSequence: number,
  result: number,
) => {
  const param = new ReconfigResponseParam(responseSequence, result as never);
  const chunk = new ReconfigChunk();
  chunk.params.push([param.type, param.bytes]);
  return chunk;
};

export const createForwardTsnChunk = (
  cumulativeTsn: number,
  streams: [number, number][] = [],
) => {
  const chunk = new ForwardTsnChunk(0, undefined);
  chunk.cumulativeTsn = cumulativeTsn;
  chunk.streams = streams;
  return chunk;
};

/** Reconfig params of a type in the packets an endpoint sent, in send order. */
const sentReconfigParams = (packets: Buffer[], type: number) =>
  packets.flatMap((packet) =>
    parsePacket(packet)[3]
      .filter((chunk) => chunk.type === ReconfigChunk.type)
      .flatMap((chunk) => (chunk as ReconfigChunk).params)
      .filter(([paramType]) => paramType === type)
      .map(([, body]) => body),
  );

export type SctpEvent =
  | { type: "message"; streamId: number; data: string }
  | { type: "reset"; streamIds: number[] };

/** Records onReceive / onReconfigStreams in the order they fire. */
export const recordSctpEvents = (sctp: SCTP) => {
  const events: SctpEvent[] = [];
  sctp.onReceive.subscribe((streamId, _ppId, data) => {
    events.push({ type: "message", streamId, data: data.toString() });
  });
  sctp.onReconfigStreams.subscribe((streamIds) => {
    events.push({ type: "reset", streamIds });
  });
  return events;
};

/**
 * An ESTABLISHED SCTP endpoint on a recording mock transport. Packets are
 * injected through the regular receive path (handleData), and the peer's
 * cumulative TSN / last processed reconfig request seq are preset.
 */
export const createEstablishedMockSctp = ({
  lastReceivedTsn = 100,
  reconfigResponseSeq = 1000,
}: {
  lastReceivedTsn?: number;
  reconfigResponseSeq?: number;
} = {}) => {
  const sent: Buffer[] = [];
  const transport: Transport = {
    send: async (buf: Buffer) => {
      sent.push(buf);
    },
    close: () => {},
  };
  const sctp = SCTP.client(transport, 5000);
  sctp.setRemotePort(5001);
  const internal = sctp as any;
  internal.associationState = SCTP_STATE.ESTABLISHED;
  internal.lastReceivedTsn = lastReceivedTsn;
  sctp.reconfigResponseSeq = reconfigResponseSeq;

  const events = recordSctpEvents(sctp);

  const inject = async (...chunks: Chunk[]) => {
    for (const chunk of chunks) {
      await internal.handleData(
        serializePacket(5001, 5000, internal.localVerificationTag, chunk),
      );
    }
  };

  return {
    sctp,
    internal,
    events,
    inject,
    /** Re-configuration Responses sent to the peer. */
    responses: () =>
      sentReconfigParams(sent, ReconfigResponseParam.type).map((body) =>
        ReconfigResponseParam.parse(body),
      ),
    /** Outgoing SSN Reset Requests sent to the peer (reverse resets). */
    resetRequests: () =>
      sentReconfigParams(sent, OutgoingSSNResetRequestParam.type).map((body) =>
        OutgoingSSNResetRequestParam.parse(body),
      ),
  };
};

/**
 * The `serializePacket` of before the single-allocation rewrite, kept as the
 * oracle of its byte output: a common header, the checksum over the packet
 * with a zero checksum field, then the header, checksum and chunk again.
 */
export function legacySerializePacket(
  sourcePort: number,
  destinationPort: number,
  verificationTag: number,
  chunk: Chunk,
) {
  const header = Buffer.alloc(8);
  header.writeUInt16BE(sourcePort, 0);
  header.writeUInt16BE(destinationPort, 2);
  header.writeUInt32BE(verificationTag, 4);
  const body = chunk.bytes;
  const checksum = crc32c(Buffer.concat([header, Buffer.alloc(4), body]));
  const checkSumBuf = Buffer.alloc(4);
  checkSumBuf.writeUInt32LE(checksum, 0);
  return Buffer.concat([header, checkSumBuf, body]);
}

/**
 * The legacy `Chunk.bytes` (header, body, one zero byte per padding byte),
 * so tests can tell the single-allocation chunk encoders produce the same
 * bytes.
 */
export function legacyChunkBytes(type: number, flags: number, body: Buffer) {
  const header = Buffer.alloc(4);
  header.writeUInt8(type, 0);
  header.writeUInt8(flags, 1);
  header.writeUInt16BE(body.length + 4, 2);
  const pad = (4 - (body.length % 4)) % 4;
  return Buffer.concat([header, body, Buffer.alloc(pad)]);
}

// # oracle of the chunk-per-packet transmit (before bundling)

const legacyLog = (..._args: unknown[]) => {};

/**
 * `SCTP.transmitOnce` as it was before bundling (each chunk its own packet,
 * sent and awaited one by one; FORWARD-TSN in a packet of its own first),
 * copied verbatim apart from `this` and the logger. The oracle the bundling
 * comparison runs against: `installLegacyTransmit` puts it on an instance.
 */
async function legacyTransmitOnce(this: any): Promise<void> {
  if (this.isStopped) return;
  // """
  // Transmit outbound data.
  // """

  // # send FORWARD TSN
  // Never to a peer without PR-SCTP (RFC 3758 §3.3), e.g. one that stopped
  // announcing it on a restart after this FORWARD-TSN was built.
  if (
    this.forwardTsnChunk &&
    this.forwardTsnPending &&
    this.remotePartialReliability
  ) {
    this.forwardTsnPending = false;
    await this.sendChunk(this.forwardTsnChunk).catch((err: Error) => {
      legacyLog("send forwardTsn failed", err.message);
    });

    if (!this.timer3Handle) {
      this.timer3Start();
    }
  }

  const burstSize =
    this.fastRecoveryExit != undefined
      ? 2 * this.maxPayloadSize
      : 4 * this.maxPayloadSize;
  const cwnd = Math.min(this.flightSize + burstSize, this.cwnd);

  // Set when expired data is abandoned here, so the FORWARD-TSN goes out.
  let abandoned = false;
  let retransmitEarliest = true;
  if (this.retransmitCount > 0) {
    for (const dataChunk of this.sentQueue) {
      if (dataChunk.retransmit && (dataChunk.acked || dataChunk.abandoned)) {
        // Acked or abandoned after being marked; nothing to resend.
        this.setRetransmitPending(dataChunk, false);
      }
      if (dataChunk.retransmit) {
        // The lifetime may have run out while the chunk waited for cwnd.
        if (this.isExpired(dataChunk) && this.maybeAbandon(dataChunk)) {
          abandoned = true;
          continue;
        }
        if (this.fastRecoveryTransmit) {
          this.fastRecoveryTransmit = false;
        } else if (this.flightSize >= cwnd) {
          break;
        }
        this.flightSizeIncrease(dataChunk);

        dataChunk.misses = 0;
        this.setRetransmitPending(dataChunk, false);
        dataChunk.reneged = false;
        dataChunk.sentCount++;
        await this.sendChunk(dataChunk).catch((err: Error) => {
          legacyLog("send data failed", err.message);
        });

        if (retransmitEarliest) {
          this.timer3Restart();
        }
      }
      retransmitEarliest = false;
    }
  }
  // Nothing is left to resend (for example it expired while waiting for
  // cwnd), so the Fast Retransmit allowance must not outlive it.
  if (this.retransmitCount === 0) this.fastRecoveryTransmit = false;

  // Drain queued outbound DATA; retransmission pacing is controlled by RTO/T3.
  while (this.outboundQueue.length > 0) {
    const chunk = this.outboundQueue.peek()!;
    // A message that expired while waiting for cwnd/rwnd is never sent; its
    // TSNs are already assigned, so it is abandoned and skipped by FORWARD-TSN.
    // A message the expiry timer already abandoned in place goes the same way.
    if (chunk.abandoned || this.isExpired(chunk)) {
      this.outboundQueue.shift();
      this.sentQueue.push(chunk);
      this.resolveSendWaiters(chunk, SctpSendResult.abandoned);
      this.abandonMessage(this.sentQueue.length - 1);
      abandoned = true;
      continue;
    }
    if (this.flightSize >= cwnd || this.peerRwnd <= 0) {
      break;
    }
    if (chunk.bookSize > this.peerRwnd && this.flightSize > 0) {
      break;
    }
    this.outboundQueue.shift();

    this.sentQueue.push(chunk);
    this.resolveSendWaiters(chunk, SctpSendResult.sent);
    this.flightSizeIncrease(chunk);

    // # update counters
    chunk.sentCount++;
    chunk.sentTime = Date.now() / 1000;

    await this.sendChunk(chunk).catch((err: Error) => {
      legacyLog("send data outboundQueue failed", err.message);
    });
    if (!this.timer3Handle) {
      this.timer3Start();
    }
  }
  if (abandoned) {
    this.updateAdvancedPeerAckPoint();
    // Send the FORWARD-TSN in the next round of transmit().
    if (this.forwardTsnPending) this.transmitRequested = true;
  }
  if (this.outboundQueue.length === 0) this.outboundExpiryCancel();
  this.flush.execute();
}

/** Arrange: makes `sctp` transmit as before bundling (`legacyTransmitOnce`). */
export const installLegacyTransmit = (sctp: SCTP) => {
  (sctp as any).transmitOnce = legacyTransmitOnce;
};

/**
 * Arrange: an ESTABLISHED client SCTP (peer cumulative TSN 100, PR-SCTP on)
 * on a controlled transport, for looking at what each sent packet bundles.
 * `inject` delivers chunks from the peer, one packet each, through the
 * regular receive path.
 */
export const createBundlingSctp = ({ mtu }: { mtu?: number } = {}) => {
  const control = createControlledTransport();
  const sctp = SCTP.client(control.transport, 5000, { mtu });
  sctp.setRemotePort(5001);
  const internal = sctp as any;
  internal.associationState = SCTP_STATE.ESTABLISHED;
  internal.lastReceivedTsn = 100;
  sctp.remotePartialReliability = true;
  const inject = async (chunk: Chunk) => {
    await internal.handleData(
      serializePacket(5001, 5000, internal.localVerificationTag, chunk),
    );
  };
  /** The chunks of every packet sent from index `from` on. */
  const packets = (from = 0) =>
    control.sent.slice(from).map((packet) => parsePacket(packet)[3]);
  const dispose = async () => {
    control.release();
    internal.timer3Cancel();
    internal.timerReconfigCancel();
    internal.heartbeatCancel();
    await sctp.stop();
  };
  /**
   * Act: send() several messages in the same tick (as a DataChannel burst),
   * each `[size, options]`, and record each result as it settles.
   */
  const sendMessages = (messages: [number, Parameters<SCTP["send"]>[3]?][]) => {
    const results: (SctpSendResult | undefined)[] = messages.map(
      () => undefined,
    );
    const done = messages.map(([size, options], index) =>
      sctp
        .send(1, 53, Buffer.alloc(size, index + 1), options)
        .then((result) => {
          results[index] = result;
        }),
    );
    return { results, done: Promise.all(done) };
  };
  /** Payload lengths of every DATA chunk sent, in sending order. */
  const sentDataLengths = () =>
    packets()
      .flat()
      .filter((chunk): chunk is DataChunk => chunk instanceof DataChunk)
      .map((chunk) => chunk.userData.length);
  return {
    sctp,
    internal,
    control,
    inject,
    packets,
    sendMessages,
    sentDataLengths,
    dispose,
  };
};
