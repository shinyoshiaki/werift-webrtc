// ID Value    Chunk Type
// -----       ----------
// 0          - Payload Data (DATA)
// 1          - Initiation (INIT)
// 2          - Initiation Acknowledgement (INIT ACK)
// 3          - Selective Acknowledgement (SACK)
// 4          - Heartbeat Request (HEARTBEAT)
// 5          - Heartbeat Acknowledgement (HEARTBEAT ACK)
// 6          - Abort (ABORT)
// 7          - Shutdown (SHUTDOWN)
// 8          - Shutdown Acknowledgement (SHUTDOWN ACK)
// 9          - Operation Error (ERROR)
// 10         - State Cookie (COOKIE ECHO)
// 11         - Cookie Acknowledgement (COOKIE ACK)
// 12         - Reserved for Explicit Congestion Notification Echo
//              (ECNE)
// 13         - Reserved for Congestion Window Reduced (CWR)
// 14         - Shutdown Complete (SHUTDOWN COMPLETE)
// 15 to 62   - available
// 63         - reserved for IETF-defined Chunk Extensions
// 64 to 126  - available
// 127        - reserved for IETF-defined Chunk Extensions
// 128 to 190 - available
// 191        - reserved for IETF-defined Chunk Extensions
// 192 to 254 - available
// 255        - reserved for IETF-defined Chunk Extensions

import { crc32c } from "./imports/commonSansIo";

export const SCTP_PADDING_MULTIPLE = 4;
export const SCTP_COMMON_HEADER_SIZE = 12;
export const SCTP_CHUNK_HEADER_SIZE = 4;
export const SCTP_DATA_FIXED_HEADER_SIZE = 12;
export const SCTP_DATA_CHUNK_HEADER_SIZE =
  SCTP_CHUNK_HEADER_SIZE + SCTP_DATA_FIXED_HEADER_SIZE;

export class Chunk {
  public flags: number;
  private _body: Buffer | undefined;

  public get body(): Buffer | undefined {
    return this._body;
  }
  public set body(value: Buffer | undefined) {
    this._body = value;
  }
  static type = -1;

  constructor(flags = 0, _body: Buffer | undefined = Buffer.from("")) {
    this.flags = flags;
    this._body = _body;
  }

  get type() {
    return Chunk.type;
  }

  get bytes() {
    if (!this.body) throw new Error();

    // header ‖ body ‖ zero padding in one allocation.
    const length = SCTP_CHUNK_HEADER_SIZE + this.body.length;
    const data = Buffer.alloc(length + padL(this.body.length));
    data.writeUInt8(this.type, 0);
    data.writeUInt8(this.flags, 1);
    data.writeUInt16BE(length, 2);
    this.body.copy(data, SCTP_CHUNK_HEADER_SIZE);
    return data;
  }
}

export class BaseInitChunk extends Chunk {
  public flags: number;

  initiateTag: number;
  advertisedRwnd: number;
  outboundStreams: number;
  inboundStreams: number;
  initialTsn: number;
  params: [number, Buffer][];

  constructor(flags = 0, body?: Buffer) {
    super(flags, body);
    this.flags = flags;

    if (body) {
      this.initiateTag = body.readUInt32BE(0);
      this.advertisedRwnd = body.readUInt32BE(4);
      this.outboundStreams = body.readUInt16BE(8);
      this.inboundStreams = body.readUInt16BE(10);
      this.initialTsn = body.readUInt32BE(12);
      this.params = decodeParams(body.slice(16));
    } else {
      this.initiateTag = 0;
      this.advertisedRwnd = 0;
      this.outboundStreams = 0;
      this.inboundStreams = 0;
      this.initialTsn = 0;
      this.params = [];
    }
  }

  get body() {
    const body = Buffer.alloc(16);
    body.writeUInt32BE(this.initiateTag, 0);
    body.writeUInt32BE(this.advertisedRwnd, 4);
    body.writeUInt16BE(this.outboundStreams, 8);
    body.writeUInt16BE(this.inboundStreams, 10);
    body.writeUInt32BE(this.initialTsn, 12);
    return Buffer.concat([body, encodeParams(this.params)]);
  }
}

export class InitChunk extends BaseInitChunk {
  static type = 1 as const;

  get type() {
    return InitChunk.type;
  }
}

export class InitAckChunk extends BaseInitChunk {
  static type = 2 as const;

  get type() {
    return InitAckChunk.type;
  }
}

export class ReConfigChunk extends BaseInitChunk {
  static type = 130 as const;

  get type() {
    return ReConfigChunk.type;
  }
}

export class ForwardTsnChunk extends Chunk {
  public flags: number;

  static type = 192 as const;
  streams: [number, number][] = [];
  cumulativeTsn: number;

  constructor(flags = 0, body: Buffer | undefined) {
    super(flags, body);
    this.flags = flags;

    if (body) {
      this.cumulativeTsn = body.readUInt32BE(0);
      let pos = 4;
      while (pos < body.length) {
        this.streams.push([body.readUInt16BE(pos), body.readUInt16BE(pos + 2)]);
        pos += 4;
      }
    } else {
      this.cumulativeTsn = 0;
    }
  }

  get type() {
    return ForwardTsnChunk.type;
  }

  set body(_: Buffer) {}

  get body() {
    const body = Buffer.alloc(4);
    body.writeUInt32BE(this.cumulativeTsn, 0);
    return Buffer.concat([
      body,
      ...this.streams.map(([id, seq]) => {
        const streamBuffer = Buffer.alloc(4);
        streamBuffer.writeUInt16BE(id, 0);
        streamBuffer.writeUInt16BE(seq, 2);
        return streamBuffer;
      }),
    ]);
  }
}

export class DataChunk extends Chunk {
  public flags: number;

  static type = 0 as const;
  get type() {
    return DataChunk.type;
  }
  tsn: number = 0;
  streamId: number = 0;
  streamSeqNum: number = 0;
  protocol: number = 0;
  userData: Buffer = Buffer.from("");
  abandoned: boolean = false;
  acked: boolean = false;
  /** Whether bookSize is currently counted in the sender's flightSize. */
  inFlight: boolean = false;
  /** Gap-acked before, then dropped by the peer (reneged) and not resent yet. */
  reneged: boolean = false;
  misses: number = 0;
  /**
   * Fast-retransmitted since it was last sent by the T3-rtx timer (or first
   * sent): it is not struck or fast-retransmitted again (RFC 9260 §7.2.4).
   */
  fastRetransmitted: boolean = false;
  retransmit: boolean = false;
  sentCount: number = 0;
  bookSize: number = 0;
  /** Absolute time in `Date.now()` epoch milliseconds after which the chunk may be abandoned. */
  expiry?: number;
  maxRetransmits?: number;
  sentTime?: number;

  constructor(flags = 0, body: Buffer | undefined) {
    super(flags, body);
    this.flags = flags;
    if (body) {
      this.tsn = body.readUInt32BE(0);
      this.streamId = body.readUInt16BE(4);
      this.streamSeqNum = body.readUInt16BE(6);
      this.protocol = body.readUInt32BE(8);
      this.userData = body.slice(12);
    }
  }

  get bytes() {
    const length = SCTP_DATA_CHUNK_HEADER_SIZE + this.userData.length;
    // header ‖ user data ‖ zero padding in one allocation.
    const data = Buffer.allocUnsafe(length + padL(length));
    data.writeUInt8(this.type, 0);
    data.writeUInt8(this.flags, 1);
    data.writeUInt16BE(length, 2);
    data.writeUInt32BE(this.tsn, 4);
    data.writeUInt16BE(this.streamId, 8);
    data.writeUInt16BE(this.streamSeqNum, 10);
    data.writeUInt32BE(this.protocol, 12);
    this.userData.copy(data, SCTP_DATA_CHUNK_HEADER_SIZE);
    data.fill(0, length);
    return data;
  }
}

export class CookieEchoChunk extends Chunk {
  static type = 10 as const;

  get type() {
    return CookieEchoChunk.type;
  }
}

export class CookieAckChunk extends Chunk {
  static type = 11 as const;

  get type() {
    return CookieAckChunk.type;
  }
}

export class BaseParamsChunk extends Chunk {
  public flags: number;

  params: [number, Buffer][] = [];
  constructor(flags = 0, body: Buffer | undefined = undefined) {
    super(flags, body);
    this.flags = flags;
    if (body) {
      this.params = decodeParams(body);
    }
  }

  get body() {
    return encodeParams(this.params);
  }
}

export class AbortChunk extends BaseParamsChunk {
  static type = 6 as const;

  get type() {
    return AbortChunk.type;
  }
}

export class ErrorChunk extends BaseParamsChunk {
  static type = 9 as const;
  static readonly CODE = {
    InvalidStreamIdentifier: 1,
    MissingMandatoryParameter: 2,
    StaleCookieError: 3,
    OutofResource: 4,
    UnresolvableAddress: 5,
    UnrecognizedChunkType: 6,
    InvalidMandatoryParameter: 7,
    UnrecognizedParameters: 8,
    NoUserData: 9,
    CookieReceivedWhileShuttingDown: 10,
    RestartofanAssociationwithNewAddresses: 11,
    UserInitiatedAbort: 12,
    ProtocolViolation: 13,
  } as const;

  get type() {
    return ErrorChunk.type;
  }

  get descriptions() {
    return this.params.map(([code, body]) => {
      const name = (Object.entries(ErrorChunk.CODE).find(
        ([, num]) => num === code,
      ) || [])[0];
      return { name, body };
    });
  }
}

export class HeartbeatChunk extends BaseParamsChunk {
  static type = 4 as const;

  get type() {
    return HeartbeatChunk.type;
  }
}

export class HeartbeatAckChunk extends BaseParamsChunk {
  static type = 5 as const;

  get type() {
    return HeartbeatAckChunk.type;
  }
}

// https://tools.ietf.org/html/rfc6525#section-3.1
// chunkReconfig represents an SCTP Chunk used to reconfigure streams.
//
//  0                   1                   2                   3
//  0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// | Type = 130    |  Chunk Flags  |      Chunk Length             |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// \                                                               \
// /                  Re-configuration Parameter                   /
// \                                                               \
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// \                                                               \
// /             Re-configuration Parameter (optional)             /
// \                                                               \
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
export class ReconfigChunk extends BaseParamsChunk {
  static type = 130 as const;

  get type() {
    return ReconfigChunk.type;
  }
}

export class SackChunk extends Chunk {
  public flags: number;

  static type = 3;
  get type() {
    return SackChunk.type;
  }

  gaps: [number, number][] = [];
  duplicates: number[] = [];
  cumulativeTsn = 0;
  advertisedRwnd = 0;

  constructor(flags = 0, body: Buffer | undefined) {
    super(flags, body);
    this.flags = flags;

    if (body) {
      this.cumulativeTsn = body.readUInt32BE(0);
      this.advertisedRwnd = body.readUInt32BE(4);
      const nbGaps = body.readUInt16BE(8);
      const nbDuplicates = body.readUInt16BE(10);

      let pos = 12;

      [...Array(nbGaps)].forEach(() => {
        this.gaps.push([body.readUInt16BE(pos), body.readUInt16BE(pos + 2)]);
        pos += 4;
      });

      [...Array(nbDuplicates)].forEach(() => {
        this.duplicates.push(body.readUInt32BE(pos));
        pos += 4;
      });
    }
  }

  get bytes() {
    const length = 16 + 4 * (this.gaps.length + this.duplicates.length);
    const header = Buffer.alloc(16);
    header.writeUInt8(this.type, 0);
    header.writeUInt8(this.flags, 1);
    header.writeUInt16BE(length, 2);
    header.writeUInt32BE(this.cumulativeTsn, 4);
    header.writeUInt32BE(this.advertisedRwnd, 8);
    header.writeUInt16BE(this.gaps.length, 12);
    header.writeUInt16BE(this.duplicates.length, 14);

    let data = Buffer.concat([
      header,
      ...this.gaps.map((gap) => {
        const gapBuffer = Buffer.alloc(4);
        gapBuffer.writeUInt16BE(gap[0], 0);
        gapBuffer.writeUInt16BE(gap[1], 2);
        return gapBuffer;
      }),
    ]);
    data = Buffer.concat([
      data,
      ...this.duplicates.map((tsn) => {
        const tsnBuffer = Buffer.alloc(4);
        tsnBuffer.writeUInt32BE(tsn, 0);
        return tsnBuffer;
      }),
    ]);
    return data;
  }
}

export class ShutdownChunk extends Chunk {
  public flags: number;

  static type = 7;
  get type() {
    return ShutdownChunk.type;
  }

  cumulativeTsn = 0;

  constructor(flags = 0, body: Buffer | undefined) {
    super(flags, body);
    this.flags = flags;

    if (body) {
      this.cumulativeTsn = body.readUInt32BE(0);
    }
  }

  get body() {
    const body = Buffer.alloc(4);
    body.writeUInt32BE(this.cumulativeTsn, 0);
    return body;
  }
}

export class ShutdownAckChunk extends Chunk {
  static type = 8;
  get type() {
    return ShutdownAckChunk.type;
  }
}

export class ShutdownCompleteChunk extends Chunk {
  static type = 14;
  get type() {
    return ShutdownCompleteChunk.type;
  }
}

const CHUNK_CLASSES: (typeof Chunk)[] = [
  DataChunk,
  InitChunk,
  InitAckChunk,
  SackChunk,
  HeartbeatChunk,
  HeartbeatAckChunk,
  AbortChunk,
  ShutdownChunk,
  ShutdownAckChunk,
  ErrorChunk,
  CookieEchoChunk,
  CookieAckChunk,
  ShutdownCompleteChunk,
  ReconfigChunk,
  ForwardTsnChunk,
];

export const CHUNK_BY_TYPE = CHUNK_CLASSES.reduce(
  (acc: { [key: string]: typeof Chunk }, cur) => {
    acc[cur.type] = cur;
    return acc;
  },
  {},
);

function padL(l: number) {
  const m = l % SCTP_PADDING_MULTIPLE;
  return m ? SCTP_PADDING_MULTIPLE - m : 0;
}

function encodeParams(params: [number, Buffer][]) {
  let body = Buffer.from("");
  let padding = Buffer.from("");
  params.forEach(([type, value]) => {
    const length = value.length + 4;
    const paramHeader = Buffer.alloc(4);
    paramHeader.writeUInt16BE(type, 0);
    paramHeader.writeUInt16BE(length, 2);
    body = Buffer.concat([body, padding, paramHeader, value]);
    padding = Buffer.concat(
      [...Array(padL(length))].map(() => Buffer.from("\x00")),
    );
  });
  return body;
}

export function decodeParams(body: Buffer): [number, Buffer][] {
  const params: [number, Buffer][] = [];
  let pos = 0;
  while (pos <= body.length - 4) {
    const type = body.readUInt16BE(pos);
    const length = body.readUInt16BE(pos + 2);
    params.push([type, body.slice(pos + 4, pos + length)]);
    pos += length + padL(length);
  }
  return params;
}

export function parsePacket(data: Buffer): [number, number, number, Chunk[]] {
  if (data.length < SCTP_COMMON_HEADER_SIZE)
    throw new Error("SCTP packet length is less than 12 bytes");

  const sourcePort = data.readUInt16BE(0);
  const destinationPort = data.readUInt16BE(2);
  const verificationTag = data.readUInt32BE(4);

  const checkSum = data.readUInt32LE(8);

  const expect = crc32c(
    Buffer.concat([
      data.slice(0, 8),
      Buffer.from("\x00\x00\x00\x00"),
      data.slice(SCTP_COMMON_HEADER_SIZE),
    ]),
  );

  if (checkSum !== expect) throw new Error("SCTP packet has invalid checksum");

  const chunks: Chunk[] = [];
  let pos = SCTP_COMMON_HEADER_SIZE;
  while (pos + 4 <= data.length) {
    const chunkType = data.readUInt8(pos);
    const chunkFlags = data.readUInt8(pos + 1);
    const chunkLength = data.readUInt16BE(pos + 2);
    const chunkBody = data.slice(pos + 4, pos + chunkLength);
    const ChunkClass = CHUNK_BY_TYPE[chunkType.toString()];
    if (ChunkClass) {
      chunks.push(new ChunkClass(chunkFlags, chunkBody));
    } else {
      throw new Error("unknown");
    }
    pos += chunkLength + padL(chunkLength);
  }
  return [sourcePort, destinationPort, verificationTag, chunks];
}

/**
 * One SCTP packet: the common header and `chunks` (one chunk or several, in
 * the given order; RFC 9260 §3), with the CRC32c checksum. The packet is
 * allocated once and the checksum is computed over it with the checksum
 * field still zero, then written in place.
 */
export function serializePacket(
  sourcePort: number,
  destinationPort: number,
  verificationTag: number,
  chunks: Chunk | readonly Chunk[],
) {
  const bodies = Array.isArray(chunks)
    ? (chunks as readonly Chunk[]).map((chunk) => chunk.bytes)
    : [(chunks as Chunk).bytes];
  let length = SCTP_COMMON_HEADER_SIZE;
  for (const body of bodies) length += body.length;

  const packet = Buffer.allocUnsafe(length);
  packet.writeUInt16BE(sourcePort, 0);
  packet.writeUInt16BE(destinationPort, 2);
  packet.writeUInt32BE(verificationTag, 4);
  packet.writeUInt32LE(0, 8);
  let offset = SCTP_COMMON_HEADER_SIZE;
  for (const body of bodies) offset += body.copy(packet, offset);

  packet.writeUInt32LE(crc32c(packet), 8);
  return packet;
}
