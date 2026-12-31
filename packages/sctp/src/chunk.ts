// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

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

import { crc32c, crc32cRange } from "./imports/commonSansIo";

export const SCTP_PADDING_MULTIPLE = 4;
export const SCTP_COMMON_HEADER_SIZE = 12;
export const SCTP_CHUNK_HEADER_SIZE = 4;
export const SCTP_DATA_FIXED_HEADER_SIZE = 12;
export const SCTP_DATA_CHUNK_HEADER_SIZE =
  SCTP_CHUNK_HEADER_SIZE + SCTP_DATA_FIXED_HEADER_SIZE;

/** Shared zero-length default; assign a new Buffer rather than mutating it. */
const EMPTY_CHUNK_BUFFER = Buffer.alloc(0);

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

  constructor(flags = 0, _body: Buffer | undefined = EMPTY_CHUNK_BUFFER) {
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
    // set(), not copy(): a plain Uint8Array body works too (Buffer.concat took one).
    data.set(this.body, SCTP_CHUNK_HEADER_SIZE);
    return data;
  }

  /**
   * Length of this chunk on the wire (header, body and padding included).
   * @internal
   */
  get byteLength(): number {
    const body = this.body;
    if (!body) throw new Error();
    return SCTP_CHUNK_HEADER_SIZE + body.length + padL(body.length);
  }

  /**
   * Write this chunk into `target` at `offset` without an intermediate Buffer
   * (header ‖ body ‖ zero padding). Returns the number of bytes written.
   * @internal
   */
  writeTo(target: Buffer, offset = 0): number {
    const body = this.body;
    if (!body) throw new Error();

    const length = SCTP_CHUNK_HEADER_SIZE + body.length;
    const padding = padL(body.length);
    const total = length + padding;
    target.writeUInt8(this.type, offset);
    target.writeUInt8(this.flags, offset + 1);
    target.writeUInt16BE(length, offset + 2);
    target.set(body, offset + SCTP_CHUNK_HEADER_SIZE);
    if (padding > 0) target.fill(0, offset + length, offset + total);
    return total;
  }
}

export class BaseInitChunk extends Chunk {
  initiateTag: number;
  advertisedRwnd: number;
  outboundStreams: number;
  inboundStreams: number;
  initialTsn: number;
  params: [number, Buffer][];

  constructor(flags = 0, body?: Buffer) {
    super(flags, body);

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
  static type = 192 as const;
  streams: [number, number][] = [];
  cumulativeTsn: number;

  constructor(flags = 0, body: Buffer | undefined) {
    super(flags, body);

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

  set body(_: Buffer | undefined) {}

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
  static type = 0 as const;
  get type() {
    return DataChunk.type;
  }
  tsn: number = 0;
  streamId: number = 0;
  streamSeqNum: number = 0;
  protocol: number = 0;
  userData: Buffer = EMPTY_CHUNK_BUFFER;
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
  /**
   * When the chunk was first sent, in seconds of a monotonic clock
   * (`performance.now() / 1000`), for RTT measurement only; not wall-clock
   * time.
   */
  sentTime?: number;

  constructor(flags = 0, body: Buffer | undefined) {
    super(flags, body);
    if (body) {
      this.tsn = body.readUInt32BE(0);
      this.streamId = body.readUInt16BE(4);
      this.streamSeqNum = body.readUInt16BE(6);
      this.protocol = body.readUInt32BE(8);
      this.userData = body.subarray(12);
    }
  }

  /** @internal */
  get byteLength() {
    const length = SCTP_DATA_CHUNK_HEADER_SIZE + this.userData.length;
    return length + padL(length);
  }

  /** @internal */
  writeTo(target: Buffer, offset = 0): number {
    const length = SCTP_DATA_CHUNK_HEADER_SIZE + this.userData.length;
    const padding = padL(length);
    const total = length + padding;
    target.writeUInt8(this.type, offset);
    target.writeUInt8(this.flags, offset + 1);
    target.writeUInt16BE(length, offset + 2);
    target.writeUInt32BE(this.tsn, offset + 4);
    target.writeUInt16BE(this.streamId, offset + 8);
    target.writeUInt16BE(this.streamSeqNum, offset + 10);
    target.writeUInt32BE(this.protocol, offset + 12);
    target.set(this.userData, offset + SCTP_DATA_CHUNK_HEADER_SIZE);
    if (padding > 0) target.fill(0, offset + length, offset + total);
    return total;
  }

  get bytes() {
    // header ‖ user data ‖ zero padding in one allocation.
    const data = Buffer.allocUnsafe(this.byteLength);
    this.writeTo(data, 0);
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
  params: [number, Buffer][] = [];
  constructor(flags = 0, body: Buffer | undefined = undefined) {
    super(flags, body);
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
      return { name: errorCauseName(code), body };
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

    if (body) {
      this.cumulativeTsn = body.readUInt32BE(0);
      this.advertisedRwnd = body.readUInt32BE(4);
      const nbGaps = body.readUInt16BE(8);
      const nbDuplicates = body.readUInt16BE(10);

      let pos = 12;

      for (let i = 0; i < nbGaps; i++) {
        this.gaps.push([body.readUInt16BE(pos), body.readUInt16BE(pos + 2)]);
        pos += 4;
      }

      for (let i = 0; i < nbDuplicates; i++) {
        this.duplicates.push(body.readUInt32BE(pos));
        pos += 4;
      }
    }
  }

  /** @internal */
  get byteLength() {
    return 16 + 4 * (this.gaps.length + this.duplicates.length);
  }

  /** @internal */
  writeTo(target: Buffer, offset = 0): number {
    const length = this.byteLength;
    target.writeUInt8(this.type, offset);
    target.writeUInt8(this.flags, offset + 1);
    target.writeUInt16BE(length, offset + 2);
    target.writeUInt32BE(this.cumulativeTsn, offset + 4);
    target.writeUInt32BE(this.advertisedRwnd, offset + 8);
    target.writeUInt16BE(this.gaps.length, offset + 12);
    target.writeUInt16BE(this.duplicates.length, offset + 14);
    let pos = offset + 16;
    for (const [start, end] of this.gaps) {
      target.writeUInt16BE(start, pos);
      target.writeUInt16BE(end, pos + 2);
      pos += 4;
    }
    for (const tsn of this.duplicates) {
      target.writeUInt32BE(tsn, pos);
      pos += 4;
    }
    return length;
  }

  get bytes() {
    const data = Buffer.allocUnsafe(this.byteLength);
    this.writeTo(data, 0);
    return data;
  }
}

export class ShutdownChunk extends Chunk {
  static type = 7;
  get type() {
    return ShutdownChunk.type;
  }

  cumulativeTsn = 0;

  constructor(flags = 0, body: Buffer | undefined) {
    super(flags, body);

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

/** The chunk of `type` parsed from its body; undefined for an unknown type. */
export function createChunk(
  type: number,
  flags: number,
  body: Buffer | undefined,
): Chunk | undefined {
  // A switch, not a table of classes: scriptc has no lowering for a class
  // used as a value whose subclasses redeclare the static `type`.
  switch (type) {
    case DataChunk.type:
      return new DataChunk(flags, body);
    case InitChunk.type:
      return new InitChunk(flags, body);
    case InitAckChunk.type:
      return new InitAckChunk(flags, body);
    case SackChunk.type:
      return new SackChunk(flags, body);
    case HeartbeatChunk.type:
      return new HeartbeatChunk(flags, body);
    case HeartbeatAckChunk.type:
      return new HeartbeatAckChunk(flags, body);
    case AbortChunk.type:
      return new AbortChunk(flags, body);
    case ShutdownChunk.type:
      return new ShutdownChunk(flags, body);
    case ShutdownAckChunk.type:
      return new ShutdownAckChunk(flags, body);
    case ErrorChunk.type:
      return new ErrorChunk(flags, body);
    case CookieEchoChunk.type:
      return new CookieEchoChunk(flags, body);
    case CookieAckChunk.type:
      return new CookieAckChunk(flags, body);
    case ShutdownCompleteChunk.type:
      return new ShutdownCompleteChunk(flags, body);
    case ReconfigChunk.type:
      return new ReconfigChunk(flags, body);
    case ForwardTsnChunk.type:
      return new ForwardTsnChunk(flags, body);
    default:
      return undefined;
  }
}

/** Name of an error cause code (RFC 9260 §3.3.10) in {@link ErrorChunk.CODE}. */
function errorCauseName(code: number): string | undefined {
  switch (code) {
    case ErrorChunk.CODE.InvalidStreamIdentifier:
      return "InvalidStreamIdentifier";
    case ErrorChunk.CODE.MissingMandatoryParameter:
      return "MissingMandatoryParameter";
    case ErrorChunk.CODE.StaleCookieError:
      return "StaleCookieError";
    case ErrorChunk.CODE.OutofResource:
      return "OutofResource";
    case ErrorChunk.CODE.UnresolvableAddress:
      return "UnresolvableAddress";
    case ErrorChunk.CODE.UnrecognizedChunkType:
      return "UnrecognizedChunkType";
    case ErrorChunk.CODE.InvalidMandatoryParameter:
      return "InvalidMandatoryParameter";
    case ErrorChunk.CODE.UnrecognizedParameters:
      return "UnrecognizedParameters";
    case ErrorChunk.CODE.NoUserData:
      return "NoUserData";
    case ErrorChunk.CODE.CookieReceivedWhileShuttingDown:
      return "CookieReceivedWhileShuttingDown";
    case ErrorChunk.CODE.RestartofanAssociationwithNewAddresses:
      return "RestartofanAssociationwithNewAddresses";
    case ErrorChunk.CODE.UserInitiatedAbort:
      return "UserInitiatedAbort";
    case ErrorChunk.CODE.ProtocolViolation:
      return "ProtocolViolation";
    default:
      return undefined;
  }
}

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
    padding = Buffer.alloc(padL(length));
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

/** RFC 9260 §3.3.1: the CRC32c is computed with the checksum field zeroed. */
const CRC32C_ZERO_CHECKSUM = Buffer.alloc(4);

function decodePacket(data: Buffer, chunks: Chunk[]): number {
  if (data.length < SCTP_COMMON_HEADER_SIZE)
    throw new Error("SCTP packet length is less than 12 bytes");

  const verificationTag = data.readUInt32BE(4);

  const checkSum = data.readUInt32LE(8);

  // Continue the CRC over the received packet with the checksum field treated
  // as four zero bytes, without copying the whole packet or slicing views.
  let expect = crc32cRange(data, 0, 0, SCTP_COMMON_HEADER_SIZE - 4);
  expect = crc32cRange(CRC32C_ZERO_CHECKSUM, expect);
  expect = crc32cRange(data, expect, SCTP_COMMON_HEADER_SIZE);

  if (checkSum !== expect) throw new Error("SCTP packet has invalid checksum");

  chunks.length = 0;
  let pos = SCTP_COMMON_HEADER_SIZE;
  while (pos + 4 <= data.length) {
    const chunkType = data[pos];
    const chunkFlags = data[pos + 1];
    const chunkLength = data.readUInt16BE(pos + 2);
    // A chunk header is 4 bytes and a chunk may not extend past the packet.
    // Without these checks a zero-length chunk never advances `pos` and a
    // truncated chunk reads bytes of the following chunks.
    if (chunkLength < SCTP_CHUNK_HEADER_SIZE) {
      throw new Error("SCTP chunk length is less than 4 bytes");
    }
    if (pos + chunkLength > data.length) {
      throw new Error("SCTP chunk length exceeds packet length");
    }
    if (chunkType === DataChunk.type) {
      if (chunkLength < SCTP_DATA_CHUNK_HEADER_SIZE) {
        throw new Error("SCTP DATA chunk length is less than 16 bytes");
      }
      // Common DATA chunk: one user-data subarray view, no intermediate body
      // view or constructor field re-reads.
      const chunk = new DataChunk(chunkFlags, undefined);
      chunk.tsn = data.readUInt32BE(pos + 4);
      chunk.streamId = data.readUInt16BE(pos + 8);
      chunk.streamSeqNum = data.readUInt16BE(pos + 10);
      chunk.protocol = data.readUInt32BE(pos + 12);
      chunk.userData = data.subarray(
        pos + SCTP_DATA_CHUNK_HEADER_SIZE,
        pos + chunkLength,
      );
      chunks.push(chunk);
    } else if (chunkType === SackChunk.type) {
      if (chunkLength < 16) {
        throw new Error("SCTP SACK chunk length is less than 16 bytes");
      }
      const nbGaps = data.readUInt16BE(pos + 12);
      const nbDuplicates = data.readUInt16BE(pos + 14);
      if (chunkLength < 16 + 4 * (nbGaps + nbDuplicates)) {
        throw new Error("SCTP SACK chunk length is shorter than its entries");
      }
      const chunk = new SackChunk(chunkFlags, undefined);
      chunk.cumulativeTsn = data.readUInt32BE(pos + 4);
      chunk.advertisedRwnd = data.readUInt32BE(pos + 8);
      let at = pos + 16;
      for (let i = 0; i < nbGaps; i++) {
        chunk.gaps.push([data.readUInt16BE(at), data.readUInt16BE(at + 2)]);
        at += 4;
      }
      for (let i = 0; i < nbDuplicates; i++) {
        chunk.duplicates.push(data.readUInt32BE(at));
        at += 4;
      }
      chunks.push(chunk);
    } else {
      const chunkBody = data.subarray(pos + 4, pos + chunkLength);
      const chunk = createChunk(chunkType, chunkFlags, chunkBody);
      if (!chunk) throw new Error("unknown");
      chunks.push(chunk);
    }
    pos += chunkLength + padL(chunkLength);
  }
  return verificationTag;
}

export function parsePacket(data: Buffer): [number, number, number, Chunk[]] {
  const chunks: Chunk[] = [];
  const verificationTag = decodePacket(data, chunks);
  return [data.readUInt16BE(0), data.readUInt16BE(2), verificationTag, chunks];
}

/**
 * Parse a packet into the caller's reusable `chunks` array, returning its
 * verification tag (the common receive path).
 * @internal
 */
export function parsePacketForReceive(data: Buffer, chunks: Chunk[]): number {
  return decodePacket(data, chunks);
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
  const isList = Array.isArray(chunks);
  const list = isList ? (chunks as readonly Chunk[]) : undefined;
  let length = SCTP_COMMON_HEADER_SIZE;
  if (list) {
    for (const chunk of list) length += chunk.byteLength;
  } else {
    length += (chunks as Chunk).byteLength;
  }

  const packet = Buffer.allocUnsafe(length);
  packet.writeUInt16BE(sourcePort, 0);
  packet.writeUInt16BE(destinationPort, 2);
  packet.writeUInt32BE(verificationTag, 4);
  packet.writeUInt32LE(0, 8);
  let offset = SCTP_COMMON_HEADER_SIZE;
  if (list) {
    for (const chunk of list) offset += chunk.writeTo(packet, offset);
  } else {
    (chunks as Chunk).writeTo(packet, offset);
  }

  packet.writeUInt32LE(crc32c(packet), 8);
  return packet;
}
