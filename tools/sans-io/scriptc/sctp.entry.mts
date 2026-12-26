// scriptc --lib facade for the Sans-I/O modules of packages/sctp.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import { bundleChunks } from "../../../packages/sctp/src/bundle.ts";
import {
  AbortChunk,
  BaseInitChunk,
  BaseParamsChunk,
  type Chunk,
  CookieAckChunk,
  CookieEchoChunk,
  createChunk,
  DataChunk,
  decodeParams,
  ErrorChunk,
  ForwardTsnChunk,
  HeartbeatAckChunk,
  HeartbeatChunk,
  InitAckChunk,
  InitChunk,
  parsePacket,
  parsePacketForReceive,
  ReConfigChunk,
  ReconfigChunk,
  SackChunk,
  SCTP_CHUNK_HEADER_SIZE,
  SCTP_COMMON_HEADER_SIZE,
  SCTP_DATA_CHUNK_HEADER_SIZE,
  SCTP_DATA_FIXED_HEADER_SIZE,
  SCTP_PADDING_MULTIPLE,
  ShutdownAckChunk,
  ShutdownChunk,
  ShutdownCompleteChunk,
  serializePacket,
} from "../../../packages/sctp/src/chunk.ts";
import { SCTP_STATE, WEBRTC_PPID } from "../../../packages/sctp/src/const.ts";
import { FifoQueue } from "../../../packages/sctp/src/imports/commonSansIo.ts";
import {
  OutgoingSSNResetRequestParam,
  RECONFIG_PARAM_BY_TYPES,
  ReconfigResponseParam,
  reconfigResult,
  StreamAddOutgoingParam,
} from "../../../packages/sctp/src/param.ts";
import {
  DEFAULT_SCTP_MTU,
  dataChunkBookSize,
  InboundStream,
  maxPayloadSizeForMtu,
  SCTPSendPermissionRevokedError,
  SCTPStartCancelledError,
  SctpAssociation,
  SctpPacketKind,
  SctpSendResult,
  validateSctpMtu,
} from "../../../packages/sctp/src/sctp.ts";

/** Parses an Outgoing SSN Reset Request parameter body and serializes it again. */
export function outgoingResetRoundTrip(data: Uint8Array): Uint8Array {
  return OutgoingSSNResetRequestParam.parse(Buffer.from(data)).bytes;
}

export function reconfigResponse(responseSequence: number): Uint8Array {
  return new ReconfigResponseParam(
    responseSequence,
    reconfigResult.ReconfigResultSuccessPerformed,
  ).bytes;
}

export function webrtcStringPpid(): number {
  return WEBRTC_PPID.STRING + SCTP_STATE.ESTABLISHED * 0;
}

/** Queues the bytes, drops the first `drop` and returns the next one (-1 when empty). */
export function fifoQueueAfterDrop(data: Uint8Array, drop: number): number {
  const queue = new FifoQueue<number>();
  for (let i = 0; i < data.length; i++) queue.push(data[i]);
  for (let i = 0; i < drop; i++) queue.shift();
  return queue.peek() ?? -1;
}

/**
 * Bundles DATA chunks of the given wire sizes (16-bit big-endian each) behind
 * a SACK of `sackSize` bytes (0 = none) into packets of `capacity` bytes, and
 * returns the packet index of every chunk, the SACK first (one byte each).
 */
export function bundlePacketIndexes(
  capacity: number,
  sackSize: number,
  sizes: Uint8Array,
): Uint8Array {
  const data: { type: number; size: number; index: number }[] = [];
  for (let i = 0; i + 1 < sizes.length; i += 2) {
    data.push({ type: 0, size: (sizes[i] << 8) | sizes[i + 1], index: i / 2 });
  }
  const sack =
    sackSize > 0 ? { type: 3, size: sackSize, index: -1 } : undefined;
  const { packets } = bundleChunks({ capacity, control: { sack }, data });
  const out: number[] = [];
  for (let p = 0; p < packets.length; p++) {
    for (let c = 0; c < packets[p].length; c++) out.push(p);
  }
  return Uint8Array.from(out);
}

/** Serializes an Add Outgoing Streams parameter and returns the registered parameter count. */
export function streamAddOutgoingBytes(
  requestSequence: number,
  newStreams: number,
): Uint8Array {
  return Buffer.concat([
    new StreamAddOutgoingParam(requestSequence, newStreams).bytes,
    Buffer.from([Object.keys(RECONFIG_PARAM_BY_TYPES).length]),
  ]);
}

// Run checks (`run` in sctp.exports.json): `npm run sans-io:scriptc` calls them
// in the built archive, because code can pass coverage and `--lib` and still
// trap when it runs. Each returns "" when it behaves as in JavaScript.

const dataChunk = (tsn: number, flags: number, text: string): DataChunk => {
  const chunk = new DataChunk(flags, undefined);
  chunk.tsn = tsn;
  chunk.streamId = 1;
  chunk.protocol = WEBRTC_PPID.STRING;
  chunk.userData = Buffer.from(text);
  return chunk;
};

/** Every chunk type through bytes and back. */
export function checkChunks(): string {
  if (
    SCTP_DATA_CHUNK_HEADER_SIZE !==
      SCTP_CHUNK_HEADER_SIZE + SCTP_DATA_FIXED_HEADER_SIZE ||
    SCTP_PADDING_MULTIPLE !== 4
  ) {
    return "sizes";
  }

  const init = new InitChunk();
  init.initiateTag = 7;
  init.params.push([0xc000, Buffer.alloc(0)]);
  init.params.push([0x8008, Buffer.from([192, 130, 1])]);
  const received: Chunk[] = [];
  parsePacketForReceive(serializePacket(1, 2, 0, init), received);
  const parsedInit = received[0];
  if (
    !(parsedInit instanceof InitChunk) ||
    !(parsedInit instanceof BaseInitChunk) ||
    parsedInit.initiateTag !== 7 ||
    parsedInit.params.length !== 2 ||
    parsedInit.params[1][1].length !== 3
  ) {
    return "INIT";
  }

  const sack = new SackChunk(0, undefined);
  sack.cumulativeTsn = 4;
  sack.gaps.push([2, 3]);
  sack.duplicates.push(9);
  const forward = new ForwardTsnChunk(0, undefined);
  forward.cumulativeTsn = 11;
  forward.streams = [[1, 2]];
  const echo = new CookieEchoChunk();
  echo.body = Buffer.from("cookie");
  const packet = serializePacket(5000, 5001, 3, [
    echo,
    sack,
    forward,
    dataChunk(5, 3, "hello"),
  ]);
  if ((packet.length - SCTP_COMMON_HEADER_SIZE) % SCTP_PADDING_MULTIPLE !== 0) {
    return "padding";
  }
  const [source, destination, tag, chunks] = parsePacket(packet);
  if (source !== 5000 || destination !== 5001 || tag !== 3) return "header";
  if (chunks.length !== 4) return `chunks ${chunks.length}`;
  const [echo2, sack2, forward2, data2] = chunks;
  if (echo2.body?.toString() !== "cookie") return "COOKIE ECHO";
  if (
    !(sack2 instanceof SackChunk) ||
    sack2.gaps[0][1] !== 3 ||
    sack2.duplicates[0] !== 9
  ) {
    return "SACK";
  }
  if (!(forward2 instanceof ForwardTsnChunk) || forward2.streams[0][1] !== 2) {
    return "FORWARD TSN";
  }
  if (!(data2 instanceof DataChunk) || data2.userData.toString() !== "hello") {
    return "DATA";
  }

  const param = Buffer.from([0, 13, 0, 8, 1, 2, 3, 4]);
  const chunksWithParams: BaseParamsChunk[] = [
    new AbortChunk(0, param),
    new ErrorChunk(0, param),
    new HeartbeatChunk(0, param),
    new HeartbeatAckChunk(0, param),
    new ReconfigChunk(0, param),
  ];
  for (const chunk of chunksWithParams) {
    const [, , , [parsed]] = parsePacket(serializePacket(1, 2, 3, chunk));
    if (
      !(parsed instanceof BaseParamsChunk) ||
      parsed.type !== chunk.type ||
      parsed.params[0][1].length !== 4
    ) {
      return `parameters of type ${chunk.type}`;
    }
  }
  if (decodeParams(param)[0][0] !== 13) return "decodeParams";

  const shutdown = new ShutdownChunk(0, undefined);
  shutdown.cumulativeTsn = 77;
  const [, , , [shutdown2]] = parsePacket(serializePacket(1, 2, 3, shutdown));
  if (!(shutdown2 instanceof ShutdownChunk) || shutdown2.cumulativeTsn !== 77) {
    return "SHUTDOWN";
  }
  const plain: Chunk[] = [
    new CookieAckChunk(),
    new ShutdownAckChunk(0, undefined),
    new ShutdownCompleteChunk(),
    new InitAckChunk(),
  ];
  for (const chunk of plain) {
    const created = createChunk(chunk.type, chunk.flags, chunk.body);
    if (created && created.type !== chunk.type) return `type ${chunk.type}`;
  }
  if (new ReConfigChunk(1).flags !== 1) return "ReConfigChunk";
  return createChunk(200, 0, Buffer.alloc(0)) === undefined ? "" : "unknown";
}

/** Malformed packets throw something the caller can catch. */
export function checkChunkErrors(): string {
  const good = serializePacket(1, 2, 3, dataChunk(1, 3, "x"));
  const badChecksum = Buffer.from(good);
  badChecksum[8] ^= 1;
  const cases: Buffer[] = [
    Buffer.alloc(0),
    Buffer.alloc(3),
    Buffer.alloc(20),
    badChecksum,
    good.subarray(0, good.length - 2),
  ];
  for (let i = 0; i < cases.length; i++) {
    try {
      parsePacket(cases[i]);
      return `accepted ${i}`;
    } catch (error) {
      if (!(error instanceof Error)) return `not an Error ${i}`;
    }
  }
  return "";
}

class World {
  now = 1_000;
  readonly log: string[] = [];
  readonly client: SctpAssociation;
  readonly server: SctpAssociation;
  private sent = 0;

  constructor() {
    this.client = this.create(false);
    this.server = this.create(true);
  }

  private create(isServer: boolean): SctpAssociation {
    return new SctpAssociation({
      port: 5000,
      isServer,
      now: () => 1_700_000_000_000 + this.now,
      monotonicNow: () => this.now,
    });
  }

  /** Runs both until nothing is left to do now; drops every `lossEvery`th packet. */
  run(lossEvery: number): void {
    for (let round = 0; round < 5_000; round++) {
      const a = this.step(this.client, this.server, "c", lossEvery);
      const b = this.step(this.server, this.client, "s", lossEvery);
      if (!a && !b) return;
    }
    this.log.push("endless");
  }

  /** `run()` with the timers that become due meanwhile, for `ms`. */
  runFor(ms: number, lossEvery: number): void {
    const until = this.now + ms;
    for (let round = 0; round < 1_000; round++) {
      this.run(lossEvery);
      const at = Math.min(
        this.client.nextTimeoutAt ?? until,
        this.server.nextTimeoutAt ?? until,
      );
      if (at >= until) break;
      this.now = Math.max(this.now, at);
      this.client.handleTimeout();
      this.server.handleTimeout();
    }
    this.now = until;
  }

  private step(
    from: SctpAssociation,
    to: SctpAssociation,
    name: string,
    lossEvery: number,
  ): boolean {
    let active = this.takeEvents(from, name);
    let packet = from.pollPacket();
    while (packet) {
      active = true;
      if (from.polledPacketKind === SctpPacketKind.transmission) {
        from.packetSent();
      }
      this.sent++;
      if (lossEvery === 0 || this.sent % lossEvery !== 0) {
        let rest = to.receive(packet);
        while (rest) rest = to.resumeReceive(rest);
      }
      packet = from.pollPacket();
    }
    from.handleTurnEnd();
    return active;
  }

  private takeEvents(from: SctpAssociation, name: string): boolean {
    let any = false;
    let event = from.pollEvent();
    while (event) {
      any = true;
      if (event.type === "message") {
        this.log.push(`${name} message ${event.streamId} ${event.data.length}`);
      } else if (event.type === "state") {
        this.log.push(`${name} ${event.state}`);
      } else if (event.type === "streamsReset") {
        this.log.push(
          `${name} reset ${event.direction} ${event.streamIds.join("+")}`,
        );
      } else if (event.type === "sendResult") {
        this.log.push(`${name} send ${event.id} ${event.result}`);
      }
      event = from.pollEvent();
    }
    return any;
  }

  count(entry: string): number {
    return this.log.filter((logged) => logged === entry).length;
  }
}

/** Start, messages of every kind, stream reset and shutdown. */
export function checkAssociation(): string {
  const world = new World();
  const { client, server } = world;
  server.start(5000);
  client.start(5000);
  world.run(0);
  if (world.count("c connected") !== 1 || world.count("s connected") !== 1) {
    return `start: ${world.log.join(", ")}`;
  }
  client.send(1, 51, Buffer.from("hello"), undefined, undefined, true);
  client.send(3, 53, Buffer.alloc(100_000, 7), undefined, undefined, false);
  server.send(2, 51, Buffer.from("yo"), undefined, 0, true);
  world.runFor(1_000, 0);
  for (const entry of [
    "s message 1 5",
    "s message 3 100000",
    "c message 2 2",
    `c send 1 ${SctpSendResult.sent}`,
  ]) {
    if (world.count(entry) !== 1) return `${entry}: ${world.log.join(", ")}`;
  }
  client.resetStreams([1]);
  world.runFor(1_000, 0);
  if (
    world.count("s reset incoming 1") !== 1 ||
    world.count("c reset outgoing 1") !== 1
  ) {
    return `reset: ${world.log.join(", ")}`;
  }
  client.close();
  world.runFor(1_000, 0);
  return world.count("s closed") === 1 && world.count("c closed") === 1
    ? ""
    : `close: ${world.log.join(", ")}`;
}

/** Retransmission, abandoned messages and the timers behind them. */
export function checkAssociationLoss(): string {
  const world = new World();
  const { client, server } = world;
  server.start(5000);
  client.start(5000);
  world.runFor(20_000, 4);
  for (let i = 0; i < 60; i++) {
    client.send(i % 5, 53, Buffer.alloc(1_500, i), undefined, undefined, true);
    server.send(7, 53, Buffer.alloc(40, i), undefined, 0, false);
    server.send(
      8,
      53,
      Buffer.alloc(40, i),
      world.now + 1_700_000_000_050,
      undefined,
      true,
    );
    world.runFor(20, 7);
  }
  world.runFor(120_000, 0);
  let received = 0;
  for (let i = 0; i < 5; i++) received += world.count(`s message ${i} 1500`);
  if (received !== 60) return `received ${received}`;
  if (world.log.includes("endless")) return "endless";
  let settled = 0;
  for (const entry of world.log) if (entry.startsWith("s send ")) settled++;
  return settled === 120 ? "" : `settled ${settled}`;
}

/** Errors and refusals reach the caller. */
export function checkAssociationErrors(): string {
  if (maxPayloadSizeForMtu(DEFAULT_SCTP_MTU) !== 1160) return "payload size";
  if (dataChunkBookSize(5) !== 24) return "book size";
  try {
    validateSctpMtu(10);
    return "mtu";
  } catch (error) {
    if (!(error instanceof Error)) return "mtu error";
  }
  const association = new World().client;
  try {
    association.send(70_000, 51, Buffer.from("a"), undefined, undefined, true);
    return "stream id";
  } catch (error) {
    if (!(error instanceof RangeError)) return "stream id error";
  }
  try {
    association.receive(Buffer.alloc(3));
    return "malformed packet";
  } catch (error) {
    if (!(error instanceof Error)) return "malformed packet error";
  }
  association.start(5000);
  const cancelled = new SCTPStartCancelledError();
  if (!association.cancelStart(cancelled) || association.state !== "closed") {
    return "cancelStart";
  }
  const revoked: Error = new SCTPSendPermissionRevokedError("no");
  return cancelled.code === "SCTP_START_CANCELLED" && revoked.message === "no"
    ? ""
    : "error classes";
}

/** Reassembly out of order. */
export function checkInboundStream(): string {
  const stream = new InboundStream();
  stream.addChunk(dataChunk(3, 1, "c"));
  stream.addChunk(dataChunk(1, 2, "a"));
  if (stream.popMessage() !== undefined) return "early";
  stream.addChunk(dataChunk(2, 0, "b"));
  const messages = stream.popMessages();
  if (messages.length !== 1) return `messages ${messages.length}`;
  return messages[0][2].toString() === "abc" ? "" : messages[0][2].toString();
}
