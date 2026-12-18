// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import {
  BitWriter2,
  bufferReader,
  bufferWriter,
  getBit,
} from "../../imports/commonSansIo";
import { RtcpHeader } from "../header";

type Log = (message: string, detail?: unknown) => void;

/* RTP Extensions for Transport-wide Congestion Control
 * draft-holmer-rmcat-transport-wide-cc-extensions-01

   0               1               2               3
   0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  |V=2|P|  FMT=15 |    PT=205     |           length              |
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  |                     SSRC of packet sender                     |
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  |                      SSRC of media source                     |
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  |      base sequence number     |      packet status count      |
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  |                 reference time                | fb pkt. count |
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  |          packet chunk         |         packet chunk          |
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  .                                                               .
  .                                                               .
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  |         packet chunk          |  recv delta   |  recv delta   |
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  .                                                               .
  .                                                               .
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  |           recv delta          |  recv delta   | zero padding  |
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 */

export class TransportWideCC {
  static count = 15;
  count = TransportWideCC.count;
  length = 2;

  senderSsrc!: number;
  mediaSourceSsrc!: number;
  baseSequenceNumber!: number;
  packetStatusCount!: number;
  /** 24bit multiples of 64ms */
  referenceTime!: number;
  fbPktCount!: number;
  packetChunks: (RunLengthChunk | StatusVectorChunk)[] = [];
  recvDeltas: RecvDelta[] = [];
  header!: RtcpHeader;

  constructor(props: Partial<TransportWideCC> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("count")) this.count = props.count!;
    if (keys.includes("length")) this.length = props.length!;
    if (keys.includes("senderSsrc")) this.senderSsrc = props.senderSsrc!;
    if (keys.includes("mediaSourceSsrc")) {
      this.mediaSourceSsrc = props.mediaSourceSsrc!;
    }
    if (keys.includes("baseSequenceNumber")) {
      this.baseSequenceNumber = props.baseSequenceNumber!;
    }
    if (keys.includes("packetStatusCount")) {
      this.packetStatusCount = props.packetStatusCount!;
    }
    if (keys.includes("referenceTime"))
      this.referenceTime = props.referenceTime!;
    if (keys.includes("fbPktCount")) this.fbPktCount = props.fbPktCount!;
    if (keys.includes("packetChunks")) this.packetChunks = props.packetChunks!;
    if (keys.includes("recvDeltas")) this.recvDeltas = props.recvDeltas!;
    if (keys.includes("header")) this.header = props.header!;
    if (!this.header) {
      this.header = new RtcpHeader({
        type: 205,
        count: this.count,
        version: 2,
      });
    }
  }

  static deSerialize(data: Buffer, header: RtcpHeader) {
    const [
      senderSsrc,
      mediaSsrc,
      baseSequenceNumber,
      packetStatusCount,
      referenceTime,
      fbPktCount,
    ] = bufferReader(data, [4, 4, 2, 2, 3, 1]);
    const packetChunks: (RunLengthChunk | StatusVectorChunk)[] = [];
    const recvDeltas: RecvDelta[] = [];

    let packetStatusPos = 16;
    for (let processedPacketNum = 0; processedPacketNum < packetStatusCount; ) {
      const type = getBit(
        data.slice(packetStatusPos, packetStatusPos + 1)[0],
        0,
        1,
      );
      let iPacketStatus: RunLengthChunk | StatusVectorChunk | undefined;
      switch (type) {
        case PacketChunk.TypeTCCRunLengthChunk:
          {
            const packetStatus = RunLengthChunk.deSerialize(
              data.slice(packetStatusPos, packetStatusPos + 2),
            );
            iPacketStatus = packetStatus;
            const packetNumberToProcess = Math.min(
              packetStatusCount - processedPacketNum,
              packetStatus.runLength,
            );
            if (
              packetStatus.packetStatus ===
                PacketStatus.TypeTCCPacketReceivedSmallDelta ||
              packetStatus.packetStatus ===
                PacketStatus.TypeTCCPacketReceivedLargeDelta
            ) {
              for (let _ = 0; _ < packetNumberToProcess; _++) {
                recvDeltas.push(
                  new RecvDelta({
                    type:
                      packetStatus.packetStatus ===
                      PacketStatus.TypeTCCPacketReceivedLargeDelta
                        ? PacketStatus.TypeTCCPacketReceivedLargeDelta
                        : PacketStatus.TypeTCCPacketReceivedSmallDelta,
                  }),
                );
              }
            }
            processedPacketNum += packetNumberToProcess;
          }
          break;
        case PacketChunk.TypeTCCStatusVectorChunk:
          {
            const packetStatus = StatusVectorChunk.deSerialize(
              data.slice(packetStatusPos, packetStatusPos + 2),
            );
            iPacketStatus = packetStatus;
            if (packetStatus.symbolSize === 0) {
              packetStatus.symbolList.forEach((v) => {
                if (v === PacketStatus.TypeTCCPacketReceivedSmallDelta) {
                  recvDeltas.push(
                    new RecvDelta({
                      type: PacketStatus.TypeTCCPacketReceivedSmallDelta,
                    }),
                  );
                }
              });
            }
            if (packetStatus.symbolSize === 1) {
              packetStatus.symbolList.forEach((v) => {
                if (
                  v === PacketStatus.TypeTCCPacketReceivedSmallDelta ||
                  v === PacketStatus.TypeTCCPacketReceivedLargeDelta
                ) {
                  recvDeltas.push(
                    new RecvDelta({
                      type: v,
                    }),
                  );
                }
              });
            }
            processedPacketNum += packetStatus.symbolList.length;
          }
          break;
      }
      if (!iPacketStatus) throw new Error();
      packetStatusPos += 2;
      packetChunks.push(iPacketStatus);
    }

    let recvDeltaPos = packetStatusPos;
    recvDeltas.forEach((delta) => {
      if (delta.type === PacketStatus.TypeTCCPacketReceivedSmallDelta) {
        delta.deSerialize(data.slice(recvDeltaPos, recvDeltaPos + 1));
        recvDeltaPos++;
      }
      if (delta.type === PacketStatus.TypeTCCPacketReceivedLargeDelta) {
        delta.deSerialize(data.slice(recvDeltaPos, recvDeltaPos + 2));
        recvDeltaPos += 2;
      }
    });

    return new TransportWideCC({
      senderSsrc,
      mediaSourceSsrc: mediaSsrc,
      baseSequenceNumber,
      packetStatusCount,
      referenceTime,
      fbPktCount,
      recvDeltas,
      packetChunks,
      header,
    });
  }

  serialize(log?: Log) {
    const constBuf = bufferWriter(
      [4, 4, 2, 2, 3, 1],
      [
        this.senderSsrc,
        this.mediaSourceSsrc,
        this.baseSequenceNumber,
        this.packetStatusCount,
        this.referenceTime,
        this.fbPktCount,
      ],
    );

    const chunks = Buffer.concat(
      this.packetChunks.map((chunk) => chunk.serialize()),
    );

    const deltas = Buffer.concat(
      this.recvDeltas
        .map((delta) => {
          try {
            return delta.serialize();
          } catch (error) {
            log?.(error instanceof Error ? error.message : String(error));
            return undefined;
          }
        })
        .filter((v) => v) as Buffer[],
    );

    let body = Buffer.concat([constBuf, chunks, deltas]);

    // RTCP packets must be 32-bit aligned (RFC 3550). Normalize the P bit on
    // every serialize — do not leave a stale header.padding from a previous
    // packet when the body is already aligned (P=1 without padding octets
    // breaks deSerialize / packetResults).
    if (body.length % 4 !== 0) {
      const rest = 4 - (body.length % 4);
      const padding = Buffer.alloc(rest);
      padding[padding.length - 1] = padding.length;
      body = Buffer.concat([body, padding]);
      this.header.padding = true;
    } else {
      this.header.padding = false;
    }

    // length = (header + body) in 32-bit words minus 1  →  body.length / 4
    this.header.length = body.length / 4;
    return Buffer.concat([this.header.serialize(), body]);
  }

  /**
   * Expand packet status chunks into per-packet results with a single
   * sequence cursor and recv-delta cursor (draft-holmer TWCC).
   *
   * Handles both {@link RunLengthChunk} and {@link StatusVectorChunk},
   * and advances the sequence across chunk boundaries.
   */
  get packetResults(): PacketResult[] {
    const results: PacketResult[] = [];
    let seq = this.baseSequenceNumber & 0xffff;
    let remaining = this.packetStatusCount;

    for (const chunk of this.packetChunks) {
      if (remaining <= 0) break;

      if (chunk instanceof RunLengthChunk) {
        const count = Math.min(Math.max(0, chunk.runLength), remaining);
        for (let i = 0; i < count; i++) {
          results.push(
            new PacketResult({
              sequenceNumber: (seq + i) & 0xffff,
              received: isTwccReceivedStatus(chunk.packetStatus),
              status: chunk.packetStatus,
            }),
          );
        }
        seq = (seq + count) & 0xffff;
        remaining -= count;
        continue;
      }

      if (chunk instanceof StatusVectorChunk) {
        for (const symbol of chunk.symbolList) {
          if (remaining <= 0) break;
          results.push(
            new PacketResult({
              sequenceNumber: seq,
              received: isTwccReceivedStatus(symbol),
              status: symbol as PacketStatus,
            }),
          );
          seq = (seq + 1) & 0xffff;
          remaining--;
        }
      }
    }

    // Assign cumulative receive times from recv deltas (microseconds → ms).
    let deltaIdx = 0;
    let currentReceivedAtMs = Number(BigInt(this.referenceTime) * 64n);
    for (const result of results) {
      if (!result.received) continue;
      // ReceivedWithoutDelta: counted as received, but no timing sample.
      if (result.status === PacketStatus.TypeTCCPacketReceivedWithoutDelta) {
        continue;
      }
      const recvDelta = this.recvDeltas[deltaIdx];
      if (!recvDelta) break;
      deltaIdx++;
      currentReceivedAtMs += recvDelta.delta / 1000;
      result.delta = recvDelta.delta;
      result.receivedAtMs = currentReceivedAtMs;
    }
    return results;
  }
}

function isTwccReceivedStatus(status: number): boolean {
  return (
    status === PacketStatus.TypeTCCPacketReceivedSmallDelta ||
    status === PacketStatus.TypeTCCPacketReceivedLargeDelta ||
    status === PacketStatus.TypeTCCPacketReceivedWithoutDelta
  );
}

//  0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |T| S |       Run Length        |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
export class RunLengthChunk {
  type!: typeof PacketChunk.TypeTCCRunLengthChunk;
  packetStatus!: PacketStatus;
  /** 13bit */
  runLength!: number;

  constructor(props: Partial<RunLengthChunk> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("type")) this.type = props.type!;
    if (keys.includes("packetStatus")) this.packetStatus = props.packetStatus!;
    if (keys.includes("runLength")) this.runLength = props.runLength!;
    this.type = PacketChunk.TypeTCCRunLengthChunk;
  }

  static deSerialize(data: Buffer) {
    const packetStatus = getBit(data[0], 1, 2);
    const runLength = (getBit(data[0], 3, 5) << 8) + data[1];

    return new RunLengthChunk({
      type: 0,
      packetStatus: packetStatus as PacketStatus,
      runLength,
    });
  }

  serialize() {
    const buf = new BitWriter2(16)
      .set(0)
      .set(this.packetStatus, 2)
      .set(this.runLength, 13).buffer;

    return buf;
  }

  /**
   * Expand this run into `runLength` packet results starting after
   * `currentSequenceNumber` (caller passes last assigned seq, or
   * `baseSequenceNumber - 1` for the first chunk).
   */
  results(currentSequenceNumber: number) {
    const received = isTwccReceivedStatus(this.packetStatus);
    const results: PacketResult[] = [];
    // Exactly runLength packets (not runLength+1).
    for (let i = 0; i < this.runLength; ++i) {
      results.push(
        new PacketResult({
          sequenceNumber: ++currentSequenceNumber & 0xffff,
          received,
          status: this.packetStatus,
        }),
      );
    }
    return results;
  }
}

//  0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |T|S|       symbol list         |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
export class StatusVectorChunk {
  type!: number;
  symbolSize!: number;
  symbolList: number[] = [];

  constructor(props: Partial<StatusVectorChunk> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("type")) this.type = props.type!;
    if (keys.includes("symbolSize")) this.symbolSize = props.symbolSize!;
    if (keys.includes("symbolList")) this.symbolList = props.symbolList!;
  }

  static deSerialize(data: Buffer) {
    const type = PacketChunk.TypeTCCStatusVectorChunk;
    let symbolSize = getBit(data[0], 1, 1);
    const symbolList: number[] = [];

    function range(n: number, cb: (i: number) => void) {
      for (let i = 0; i < n; i++) {
        cb(i);
      }
    }

    switch (symbolSize) {
      case 0:
        range(6, (i) => symbolList.push(getBit(data[0], 2 + i, 1)));
        range(8, (i) => symbolList.push(getBit(data[1], i, 1)));
        break;
      case 1:
        range(3, (i) => symbolList.push(getBit(data[0], 2 + i * 2, 2)));
        range(4, (i) => symbolList.push(getBit(data[1], i * 2, 2)));
        break;
      default:
        symbolSize = (getBit(data[0], 2, 6) << 8) + data[1];
    }

    return new StatusVectorChunk({ type, symbolSize, symbolList });
  }

  serialize() {
    const buf = Buffer.alloc(2);

    const writer = new BitWriter2(16).set(1).set(this.symbolSize);
    const bits = this.symbolSize === 0 ? 1 : 2;

    this.symbolList.forEach((v) => {
      writer.set(v, bits);
    });
    buf.writeUInt16BE(writer.value);
    return buf;
  }
}

export class RecvDelta {
  /**optional (If undefined, it will be set automatically.)*/
  type?:
    | typeof PacketStatus.TypeTCCPacketReceivedSmallDelta
    | typeof PacketStatus.TypeTCCPacketReceivedLargeDelta;
  /**micro sec */
  delta!: number;

  constructor(props: Partial<RecvDelta> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("type")) this.type = props.type;
    if (keys.includes("delta")) this.delta = props.delta!;
    if (keys.includes("parsed")) this.parsed = props.parsed!;
  }

  static deSerialize(data: Buffer) {
    let type: RecvDelta["type"];
    let delta: number | undefined;

    if (data.length === 1) {
      type = PacketStatus.TypeTCCPacketReceivedSmallDelta;
      delta = 250 * data[0];
    } else if (data.length === 2) {
      type = PacketStatus.TypeTCCPacketReceivedLargeDelta;
      delta = 250 * data.readInt16BE();
    }

    if (type === undefined || delta === undefined) throw new Error();

    return new RecvDelta({ type, delta });
  }

  deSerialize(data: Buffer) {
    const res = RecvDelta.deSerialize(data);
    this.delta = res.delta;
  }

  parsed = false; // todo refactor
  parseDelta() {
    this.delta = Math.floor(this.delta / 250);

    if (this.delta < 0 || this.delta > 255) {
      if (this.delta > 32767) this.delta = 32767; // maxInt16
      if (this.delta < -32768) this.delta = -32768; // minInt16
      if (!this.type) this.type = PacketStatus.TypeTCCPacketReceivedLargeDelta;
    } else {
      if (!this.type) this.type = PacketStatus.TypeTCCPacketReceivedSmallDelta;
    }
    this.parsed = true;
  }

  serialize() {
    if (!this.parsed) this.parseDelta();
    if (this.type === PacketStatus.TypeTCCPacketReceivedSmallDelta) {
      const buf = Buffer.alloc(1);
      buf.writeUInt8(this.delta);
      return buf;
    } else if (this.type === PacketStatus.TypeTCCPacketReceivedLargeDelta) {
      const buf = Buffer.alloc(2);
      buf.writeInt16BE(this.delta);
      return buf;
    }

    throw new Error("errDeltaExceedLimit " + this.delta + " " + this.type);
  }
}

/**
 * @enum
 */
export const PacketChunk = {
  TypeTCCRunLengthChunk: 0,
  TypeTCCStatusVectorChunk: 1,
  packetStatusChunkLength: 2,
} as const;
export type PacketChunk = (typeof PacketChunk)[keyof typeof PacketChunk];

/**
 * @enum
 */
export const PacketStatus = {
  TypeTCCPacketNotReceived: 0,
  TypeTCCPacketReceivedSmallDelta: 1,
  TypeTCCPacketReceivedLargeDelta: 2,
  TypeTCCPacketReceivedWithoutDelta: 3,
} as const;
export type PacketStatus = (typeof PacketStatus)[keyof typeof PacketStatus];

export class PacketResult {
  sequenceNumber = 0;
  delta = 0;
  received = false;
  receivedAtMs = 0;
  /** TWCC packet status symbol (for delta presence). */
  status: PacketStatus = PacketStatus.TypeTCCPacketNotReceived;
  constructor(props: Partial<PacketResult>) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("sequenceNumber"))
      this.sequenceNumber = props.sequenceNumber!;
    if (keys.includes("delta")) this.delta = props.delta!;
    if (keys.includes("received")) this.received = props.received!;
    if (keys.includes("receivedAtMs")) this.receivedAtMs = props.receivedAtMs!;
    if (keys.includes("status")) this.status = props.status!;
  }
}
