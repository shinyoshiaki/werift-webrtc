// Frozen copy of packages/sctp/src/sctp.ts at a05d1807e, before the association
// became a Sans-I/O state machine. The oracle of tests/pbt/associationOracle and
// tests/pbt/bundleOracle, and the old peer of native/tests/pbt/sctpInterop. Only the
// import paths differ. Change it only to repeat an intended protocol change.
import { createHmac, randomBytes } from "crypto";

import { nextTick } from "process";
import { isUint8Array } from "util/types";
import {
  bundleChunks,
  fitsInPacket,
  selectControlChunks,
} from "../../src/bundle";
import { SCTP_STATE } from "../../src/const";
import { createEventsFromList } from "../../src/helper";
import {
  debug,
  Event,
  FifoQueue,
  isImmediateUdpSend,
  random32,
  uint16Add,
  uint16Gt,
  uint32Gt,
  uint32Gte,
} from "../../src/imports/common";
import {
  OutgoingSSNResetRequestParam,
  RECONFIG_PARAM_BY_TYPES,
  ReconfigResponseParam,
  type ReconfigResult,
  reconfigResult,
  StreamAddOutgoingParam,
  type StreamParam,
} from "../../src/param";
import type { Transport } from "../../src/transport";
import {
  AbortChunk,
  type Chunk,
  CookieAckChunk,
  CookieEchoChunk,
  DataChunk,
  ErrorChunk,
  ForwardTsnChunk,
  HeartbeatAckChunk,
  HeartbeatChunk,
  InitAckChunk,
  InitChunk,
  parsePacketForReceive,
  ReConfigChunk,
  ReconfigChunk,
  SackChunk,
  SCTP_COMMON_HEADER_SIZE,
  SCTP_DATA_CHUNK_HEADER_SIZE,
  SCTP_PADDING_MULTIPLE,
  ShutdownAckChunk,
  ShutdownChunk,
  ShutdownCompleteChunk,
  serializePacket,
} from "./chunk";

/** `enumerate` and `Unpacked` of src/helper.ts at that revision. */
export function enumerate<T>(arr: T[]): [number, T][] {
  return arr.map((v, i) => [i, v]);
}
type Unpacked<T> = T extends { [K in keyof T]: infer U } ? U : never;

const log = debug("werift/sctp/sctp");

/**
 * A throwing `onReceive` subscriber must not abort the packet it is delivered
 * from: the rest of the packet and its SACK are still processed, and the next
 * subscribers still run. The message counts as delivered (its TSN is acked).
 * Test: tests/receiveListenerError.test.ts "a throwing onReceive subscriber does not stop the rest of the packet or its SACK"
 */
const onReceiveListenerError = (error: unknown) => {
  log(
    "onReceive listener failed",
    error instanceof Error ? error.message : String(error),
  );
};

/** Returned for a chunk that makes the receiver discard the rest of its packet. */
const DISCARD_PACKET = "discardPacket";
type ChunkResult = typeof DISCARD_PACKET | undefined;

/** A received packet whose processing continues later. */
interface PartlyReceivedPacket {
  readonly chunks: readonly Chunk[];
  /** Index of the first chunk not processed yet. */
  next: number;
  /** The chunk before `next` when it is still running asynchronously. */
  running?: Promise<ChunkResult>;
}

/**
 * Resolves once every microtask queued so far, and the ones they queue, ran:
 * what happens anyway between two datagrams. A `nextTick` callback set from
 * synchronous code runs before the microtasks, hence the first await.
 */
const microtasksDrained = async () => {
  await undefined;
  await new Promise<void>((resolve) => nextTick(resolve));
};

/**
 * Takes the DATA abandoned after it was put into the packet out of it: its
 * payload is released, and an empty DATA chunk makes the peer abort the
 * association (RFC 9260 §6.2). Returns whether there was any.
 * Test: tests/sendClock.test.ts "DATA abandoned by any path after it was put into the packet is not sent, and the messages after it are"
 */
const removeAbandoned = (chunks: Chunk[]): boolean => {
  let kept = 0;
  for (const chunk of chunks) {
    if (chunk instanceof DataChunk && chunk.abandoned) continue;
    chunks[kept++] = chunk;
  }
  const removed = kept < chunks.length;
  chunks.length = kept;
  return removed;
};

/**
 * The payload to queue. The type is `Buffer`, but JavaScript callers may pass
 * a plain Uint8Array: its bytes are copied, as `Uint8Array.prototype.slice`
 * did when messages were cut into chunks. Anything else throws here, before a
 * TSN is assigned: a chunk that cannot be serialized would block its stream.
 * Test: tests/sendInput.test.ts "a plain Uint8Array is delivered and its bytes are taken at send()"
 * Test: tests/sendInput.test.ts "an unsupported userData rejects and does not block later messages (%s)"
 */
const toPayload = (userData: Buffer): Buffer => {
  if (Buffer.isBuffer(userData)) return userData;
  if (isUint8Array(userData)) return Buffer.from(userData);
  if ((userData as Buffer).length === 0) return Buffer.alloc(0);
  throw new TypeError("userData must be a Buffer or Uint8Array");
};

// SSN: Stream Sequence Number

// # local constants
const COOKIE_LENGTH = 24;
const COOKIE_LIFETIME = 60;
const MAX_STREAMS = 65535;
export const DEFAULT_SCTP_MTU = 1191;

export interface SCTPOptions {
  /** SCTP packet MTU used for outbound DATA chunk fragmentation. */
  mtu?: number;
}

export function maxPayloadSizeForMtu(
  mtu: number,
  dataChunkHeaderSize = SCTP_DATA_CHUNK_HEADER_SIZE,
): number {
  const headerSize = SCTP_COMMON_HEADER_SIZE + dataChunkHeaderSize;
  if (mtu <= headerSize) return 0;
  const payloadBudget = mtu - headerSize;
  return payloadBudget - (payloadBudget % SCTP_PADDING_MULTIPLE);
}

/**
 * What one DATA chunk of `payloadLength` user data bytes counts in the
 * sender's flightSize and against cwnd / the peer's rwnd: the whole chunk on
 * the wire (its 16-byte header and the payload padded to 4 bytes), not only
 * the user data. RFC 9260 §6.1 / §7.2 count outstanding DATA chunks in bytes,
 * and libwebrtc's dcsctp and usrsctp book the serialized chunk size. Counting
 * only the user data let a cwnd of a few KiB hold thousands of 1-byte
 * messages in flight, each in its own datagram, which overflowed the
 * receiver's socket buffer and fed a retransmission storm.
 */
export function dataChunkBookSize(payloadLength: number): number {
  const padding =
    (SCTP_PADDING_MULTIPLE - (payloadLength % SCTP_PADDING_MULTIPLE)) %
    SCTP_PADDING_MULTIPLE;
  return SCTP_DATA_CHUNK_HEADER_SIZE + payloadLength + padding;
}

export function validateSctpMtu(mtu: number): void {
  if (!Number.isSafeInteger(mtu) || mtu <= 0) {
    throw new Error("SCTP MTU must be a positive integer");
  }
  if (maxPayloadSizeForMtu(mtu) === 0) {
    throw new Error("SCTP MTU is too small for a DATA chunk");
  }
}

// # protocol constants
const SCTP_DATA_LAST_FRAG = 0x01;
const SCTP_DATA_FIRST_FRAG = 0x02;
const SCTP_DATA_UNORDERED = 0x04;
/** RFC 7053 I bit: the sender asks for the SACK without delay. */
const SCTP_DATA_IMMEDIATE_SACK = 0x08;

const SCTP_MAX_ASSOCIATION_RETRANS = 10;
const SCTP_MAX_INIT_RETRANS = 8;
const SCTP_RTO_ALPHA = 1 / 8;
const SCTP_RTO_BETA = 1 / 4;
// RFC 9260 RTO.Initial/RTO.Min/RTO.Max defaults and bounds are in seconds.
const SCTP_RTO_INITIAL = 3;
const SCTP_RTO_MIN = 1;
const SCTP_RTO_MAX = 60;
const SCTP_TSN_MODULO = 2 ** 32;
// RFC 9260 HB.interval recommended default is 30 seconds.
const SCTP_HEARTBEAT_INTERVAL = 30;

const RECONFIG_MAX_STREAMS = 135;

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;

/**
 * Thrown by a transport's send when the permission an association start was
 * sending under has been withdrawn (e.g. WebRTC early server data revoked,
 * or its carrier generation became stale). Only this error cancels an
 * in-progress start; any other send failure is treated as packet loss and
 * left to T1 retransmission.
 */
export class SCTPSendPermissionRevokedError extends Error {
  readonly code = "SCTP_SEND_PERMISSION_REVOKED" as const;

  constructor(message = "SCTP send permission revoked") {
    super(message);
    this.name = "SCTPSendPermissionRevokedError";
  }
}

/** A pre-established association was deliberately abandoned by its owner. */
export class SCTPStartCancelledError extends Error {
  readonly code = "SCTP_START_CANCELLED" as const;

  constructor(message = "SCTP association start cancelled") {
    super(message);
    this.name = "SCTPStartCancelledError";
  }
}

// # parameters
const SCTP_STATE_COOKIE = 0x0007;
const SCTP_SUPPORTED_CHUNK_EXT = 0x8008; //32778
const SCTP_PRSCTP_SUPPORTED = 0xc000; //49152

const SCTPConnectionStates = [
  "new",
  "closed",
  "connected",
  "connecting",
] as const;
type SCTPConnectionState = Unpacked<typeof SCTPConnectionStates>;

/**
 * Monotonic milliseconds for elapsed time (the T3-rtx deadline, RTT
 * samples). The wall clock (`Date.now()`) may jump backwards or forwards
 * (time synchronization), which would stall or rush retransmission; it is
 * only used for the absolute lifetime (`expiry`) of a message.
 * Test: tests/sctp.test.ts "T3 は壁時計が%s RTO どおりに満了して再送する (%s ms)"
 */
const monotonicNow = () => performance.now();

/**
 * The payload of a received single-fragment message as a Buffer of its own:
 * a copy that shares no memory with the received packet. Several DATA chunks
 * of one packet are views of the same ArrayBuffer; handing such a view to the
 * application would let it overwrite or transfer (detach) the payload of the
 * other messages of the packet, after their TSNs were acknowledged. Small
 * copies come from Node's Buffer pool, whose ArrayBuffer cannot be
 * transferred; larger ones get their own.
 * Test: tests/receiveOwnership.test.ts "受信したメッセージの ArrayBuffer を転送（detach）しても、同じパケットのほかのメッセージは $mode で届く"
 */
function ownedPayload(payload: Buffer): Buffer {
  return Buffer.from(payload);
}

/**
 * The integer a header field of 0..`max` carries for `value`, or undefined
 * when the field cannot hold it. Untyped JavaScript gets what
 * `Buffer.writeUInt16BE` / `writeUInt32BE` always wrote: a fraction is
 * truncated, `undefined` and NaN are 0. A value those would throw on must
 * never get into a chunk: it would fail the whole packet, and with it the
 * other chunks bundled there.
 * Test: tests/sendInput.test.ts "an out-of-range %s rejects and the messages around it are all delivered (%s)"
 * Test: tests/sendInput.test.ts "a %s that develop delivered is still delivered (%s)"
 */
function toWireUint(value: unknown, max: number): number | undefined {
  let n: number;
  try {
    n = Number(value);
  } catch {
    return undefined; // a Symbol, an object without a primitive value
  }
  return n < 0 || n > max ? undefined : n >>> 0;
}

/** Shared empty payload of abandoned DATA chunks. */
const EMPTY_PAYLOAD = Buffer.alloc(0);

/**
 * L of RFC 9260 §7.2.1: slow start grows cwnd by at most this many full
 * packets per SACK. 2 makes up for a peer that acknowledges every second
 * packet (cwnd still doubles per round trip); RFC 3465 §2.3 allows it except
 * in the slow start after a retransmission timeout, where L is 1.
 * Test: tests/sack.test.ts "slow start grows cwnd by two packets per SACK, by one after a T3 expiry"
 */
const SCTP_SLOW_START_ABC_LIMIT = 2;

/**
 * DATA packets that get a SACK of their own after the start of an association
 * or a pause (see `packetSacksLeft`). A slow start takes about 2 × rwnd of
 * DATA until its cwnd fills our 1 MiB rwnd: about 1,800 packets.
 */
const SCTP_PACKET_SACKS = 2000;
/**
 * The same after a loss without a pause. Short, because the sender goes on in
 * congestion avoidance, which counts bytes and not SACKs, and because a bulk
 * transfer at full speed overflows the UDP receive buffer every few thousand
 * packets: a long phase would never end there.
 */
const SCTP_PACKET_SACKS_AFTER_LOSS = 200;
/**
 * Pause in the received DATA after which the sender may be in slow start
 * again. Below 400 ms, the shortest T3-rtx of dcsctp in libwebrtc: a lost tail
 * leaves no gap here, only this pause.
 */
const SCTP_PACKET_SACK_PAUSE_MS = 300;

/** takeNewData result bits. */
const TAKE_ABANDONED = 1;
/** cwnd / rwnd let no more DATA go in this transmission. */
const TAKE_BLOCKED = 2;
/** The packet is full; the next chunk starts the next packet. */
const TAKE_FULL = 4;

/** The packet transmitOnce() is filling: its chunks and their wire size. */
type PacketFill = { chunks: Chunk[]; used: number };

/**
 * RFC 9260 §6.3.2 R3 across the packets of one transmission: whether the
 * earliest outstanding chunk is still to be looked at, and the chunk resent
 * as it (T3-rtx restarts after its packet).
 */
type RetransmitScan = { earliestOpen: boolean; earliest?: DataChunk };

/** A new Outgoing SSN Reset Request, built but not yet recorded. */
type ReconfigRequestPlan = { chunk: ReconfigChunk; commit: () => void };

/**
 * How a {@link SCTP.send} call ended.
 * @see tests/sendResult.test.ts "sent: the message's last chunk was handed to the network"
 * @see tests/sendResult.test.ts "abandoned: a message that expired before it was handed to the network"
 * @see tests/sendResult.test.ts "discarded: the association closed before the message was handed to the network"
 * @see tests/sendResult.test.ts "discarded: a send() on a stopped association"
 * @see tests/sendResult.test.ts "discarded: an empty send() on a stopped association"
 * @enum
 */
export const SctpSendResult = {
  sent: "sent",
  abandoned: "abandoned",
  discarded: "discarded",
} as const;
export type SctpSendResult =
  (typeof SctpSendResult)[keyof typeof SctpSendResult];

export class SCTP {
  public transport: Transport;
  public port: number;

  flush = new Event<[void]>();
  readonly stateChanged: {
    [key in SCTPConnectionState]: Event<[]>;
  } = createEventsFromList(SCTPConnectionStates);
  /**
   * Streams reset (RFC 6525): `"outgoing"` when the peer performed our
   * request, `"incoming"` when we performed the peer's.
   * @see tests/reconfig.test.ts "the requester sees outgoing, the peer incoming; pending until the peer answers"
   */
  readonly onReconfigStreams = new Event<[number[], "outgoing" | "incoming"]>();
  /**
   * streamId: number, ppId: number, data: Buffer. A subscriber that throws is
   * logged and skipped; it does not stop the packet being processed.
   */
  readonly onReceive = new Event<[number, number, Buffer]>({
    onListenerError: onReceiveListenerError,
  });
  onSackReceived: () => void | Promise<void> = () => {};

  associationState: SCTP_STATE = SCTP_STATE.CLOSED;
  started = false;
  state: SCTPConnectionState = "new";
  isServer = true;
  private isStopping = false;
  private isClosed = false;
  private wasEstablished = false;
  private _peerAbortCauseCode?: number | null;
  private startHandedOff = false;
  private _startCancellationError?: Error;
  /** An INIT from the peer was accepted (answered with INIT_ACK). */
  private receivedInit = false;

  private hmacKey = randomBytes(16);
  private localPartialReliability = true;
  private localPort: number;
  private localVerificationTag = random32();

  remoteExtensions: number[] = [];
  /**
   * Whether the peer announced PR-SCTP in its INIT / INIT-ACK (Forward-TSN-
   * Supported parameter, or FORWARD-TSN in Supported Extensions). Until it
   * does, messages are not abandoned by `expiry` / `maxRetransmits` and no
   * FORWARD-TSN is sent: they are delivered reliably (RFC 3758 §3.3).
   * @see tests/maxRetransmits.test.ts "a peer that did not announce PR-SCTP gets maxRetransmits: 0 messages reliably and no FORWARD-TSN"
   */
  remotePartialReliability = false;
  private remotePort?: number;
  private remoteVerificationTag = 0;

  // inbound
  private advertisedRwnd = 1024 * 1024; // Receiver Window
  private peerAdvertisedRwnd = this.advertisedRwnd;
  private get peerRwnd() {
    // RFC 9260 §6.2.1(D-ii): available receiver window = a_rwnd - outstanding DATA.
    return Math.max(0, this.peerAdvertisedRwnd - this.flightSize);
  }
  private inboundStreams: { [key: number]: InboundStream } = {};
  _inboundStreamsCount = 0;
  _inboundStreamsMax = MAX_STREAMS;
  private lastReceivedTsn?: number; // Transmission Sequence Number
  /** Reused chunk list of the synchronous per-packet parse. */
  private readonly receiveChunks: Chunk[] = [];
  /** Depth of synchronous handleData calls sharing this association. */
  private receiveChunksDepth = 0;
  /** A chunk processed since this was last cleared delivered a message. */
  private messageDelivered = false;
  /** The packet whose next chunks wait for the microtasks (yieldToReceivers). */
  private yieldedPacket?: PartlyReceivedPacket;
  private sackDuplicates: number[] = [];
  /** Reused SACK for outbound acknowledgements (serialized synchronously). */
  private readonly outboundSack = new SackChunk(0, undefined);
  private sackMisOrdered = new Set<number>();
  private sackNeeded = false;
  private sackPacketCount = 0;
  private sackHasNewDataInPacket = false;
  private sackImmediate = false;
  /** The SACK owed at the end of this event-loop turn (scheduleSack). */
  private sackAtTurnEnd: NodeJS.Immediate | undefined;
  /**
   * While positive, no DATA packet shares its SACK with the next one. dcsctp
   * (Chrome) grows cwnd by at most one packet per SACK in slow start, however
   * much the SACK acknowledges, so fewer SACKs would slow its start down.
   * Only a SACK that would have been shared uses it up.
   */
  private packetSacksLeft = 0;
  /** When the last DATA packet came ({@link monotonicNow}). */
  private lastDataAt = Number.NEGATIVE_INFINITY;

  // # outbound
  private cwnd: number; // Congestion Window
  readonly mtu: number;
  private readonly maxPayloadSize: number;
  private fastRecoveryExit?: number;
  private fastRecoveryTransmit = false;
  /** FORWARD-TSN kept until the peer's SACK covers it, so a lost one can be resent. */
  private forwardTsnChunk?: ForwardTsnChunk;
  private forwardTsnPending = false;
  private flightSize = 0;
  /**
   * DATA chunks waiting to be transmitted for the first time.
   * @internal
   * @deprecated Internal send queue; its type and contents may change without
   * notice and it becomes private in v0.30.0. Use the value {@link SCTP.send}
   * resolves with ({@link SctpSendResult}) to know when a message left it, or
   * `RTCDataChannel.bufferedAmount` / `bufferedamountlow` in werift.
   */
  readonly outboundQueue = new FifoQueue<DataChunk>();
  /**
   * Pending send() calls in queue order, each waiting for its last chunk to
   * leave outboundQueue. Resolved head-first, so completion is O(1) per call.
   */
  private sendWaiters = new FifoQueue<{
    chunk: DataChunk;
    resolve: (result: SctpSendResult) => void;
    /** Resolved out of order because its message expired in outboundQueue. */
    done?: boolean;
    /** Callback delivery (internal sendWithCallback) settles in a microtask. */
    deferred?: boolean;
  }>();
  /** Repeated from src: sends on a stream whose reset is unanswered. */
  private heldMessages: {
    expiry: number | undefined;
    enqueue: () => void;
    settle: (result: SctpSendResult) => void;
  }[] = [];
  private outboundStreamSeq: { [streamId: number]: number } = {};
  _outboundStreamsCount = MAX_STREAMS;
  /**local transmission sequence number */
  private localTsn = Number(random32());
  private lastSackedTsn = tsnMinusOne(this.localTsn);
  private advancedPeerAckTsn = tsnMinusOne(this.localTsn); // acknowledgement
  private partialBytesAcked = 0;
  /**
   * In the slow start that follows a T3 expiry, until cwnd passes ssthresh
   * or Fast Recovery starts (see {@link SCTP_SLOW_START_ABC_LIMIT}).
   */
  private slowStartAfterTimeout = false;
  private sentQueue = new FifoQueue<DataChunk>();
  /** Gap-acked or reneged chunks that still need SACK reneging checks. */
  private renegingCandidateCount = 0;
  /** Chunks marked for retransmission; zero avoids scanning sentQueue on each SACK. */
  private retransmitCount = 0;
  private transmitting = false;
  private transmitRequested = false;
  /** Whether the current transmitOnce() reached a real asynchronous send. */
  private transmitSuspended = false;
  private transmitSyncFailed = false;
  private transmitSyncError: unknown;
  /**
   * While set, transmit() only records the request: the COOKIE ACK path
   * holds it over the connected event so the DATA its subscribers queue goes
   * into the COOKIE ACK's packet.
   */
  private transmitHeld = false;
  /** A COOKIE ACK is owed; the next transmission puts it first (RFC 9260 §5.1). */
  private cookieAckPending = false;
  /** DATA bundled with the first COOKIE ECHO; a T1 retransmission resends them. */
  private cookieEchoData?: DataChunk[];
  /** transmitReconfigRequest() asked for a new RE-CONFIG request. */
  private reconfigRequestWanted = false;

  // # reconfiguration

  /**初期TSNと同じ値に初期化される単調に増加する数です. これは、新しいre-configuration requestパラメーターを送信するたびに1ずつ増加します */
  reconfigRequestSeq = this.localTsn;
  /**このフィールドは、incoming要求のre-configuration requestシーケンス番号を保持します. 他の場合では、次に予想されるre-configuration requestシーケンス番号から1を引いた値が保持されます */
  reconfigResponseSeq = 0;
  reconfigRequest?: OutgoingSSNResetRequestParam;
  reconfigQueue: number[] = [];
  /** Result returned for the incoming request reconfigResponseSeq; resent to a retransmitted request. */
  private lastReconfigResult?: ReconfigResult;
  /** The peer answered our outstanding reset request with In progress (RFC 6525 §5.2.7). */
  private reconfigRequestInProgress = false;
  private reconfigRequestDeferred = false;
  private reconfigRequestDue = false;
  private reconfigEarlyAnswers = 0;
  /**
   * RFC 6525 §5.2.2 deferred reset: an incoming Outgoing SSN Reset Request whose
   * Sender's Last Assigned TSN has not been received yet. DATA for the reset
   * streams beyond lastTsn belongs to the new streams and is held until the reset.
   */
  private deferredReset?: {
    request: OutgoingSSNResetRequestParam;
    heldChunks: DataChunk[];
  };

  // rtt calculation
  private srtt?: number;
  private rttvar?: number;

  // timers
  private rto = SCTP_RTO_INITIAL;
  /**t1 is wait for initAck or cookieAck */
  private timer1Handle?: any;
  private timer1Chunk?: Chunk;
  private timer1Failures = 0;
  /**t2 is wait for shutdown */
  private timer2Handle?: any;
  private timer2Chunk?: Chunk;
  private timer2Failures = 0;
  /**t3 is wait for data sack */
  private timer3Handle?: any;
  private timer3TimeoutMs?: number;
  /** A cancelled T3 Timeout kept scheduled for reuse on the next send. */
  private timer3Idle?: any;
  private timer3IdleTimeoutMs?: number;
  /** When active, the logical T3 expiry (ms epoch); the Node Timeout may fire earlier. */
  private timer3Deadline = 0;
  /**
   * Fires at the earliest expiry of a message in outboundQueue, so expired
   * messages are abandoned even if nothing else (SACK, window update, send)
   * runs transmit.
   */
  private outboundExpiryHandle?: ReturnType<typeof setTimeout>;
  private outboundExpiryAt?: number;
  /**Re-configuration Timer */
  private timerReconfigHandle?: any;
  private timerReconfigFailures = 0;
  private timerHeartbeatHandle?: any;
  private heartbeatInterval = SCTP_HEARTBEAT_INTERVAL;

  // etc
  private ssthresh?: number; // slow start threshold

  constructor(transport: Transport, port = 5000, options: SCTPOptions = {}) {
    this.transport = transport;
    this.port = port;
    this.mtu = options.mtu ?? DEFAULT_SCTP_MTU;
    validateSctpMtu(this.mtu);
    this.maxPayloadSize = maxPayloadSizeForMtu(this.mtu);
    this.cwnd = 3 * this.maxPayloadSize;
    this.localPort = this.port;
    this.transport.onData = (buf) => {
      const receiving = this.handleData(buf);
      if (receiving) {
        receiving.catch((error) => {
          log(
            "receive packet failed",
            error instanceof Error ? error.message : String(error),
          );
        });
      }
    };
  }

  private get isStopped() {
    return this.isStopping || this.isClosed;
  }

  get maxChannels() {
    if (this._inboundStreamsCount > 0) {
      return Math.min(this._inboundStreamsCount, this._outboundStreamsCount);
    }
    return undefined;
  }

  /** @internal True when this association reached ESTABLISHED before it closed. */
  get hadEstablished() {
    return this.wasEstablished;
  }

  /**
   * @internal The first error cause code of the ABORT the peer sent (`null`
   * without a cause); `undefined` when no ABORT was received.
   * @see tests/abort.test.ts "a received ABORT records its first error cause code"
   */
  get peerAbortCauseCode() {
    return this._peerAbortCauseCode;
  }

  /**
   * @internal True once this endpoint handed the chunk that lets the peer
   * create association state to the transport: COOKIE_ECHO on the initiator,
   * COOKIE_ACK on the responder. The peer may already be ESTABLISHED and will
   * not send a new INIT, so cancelStart() refuses from here and send failures
   * are treated as packet loss recovered by retransmission.
   */
  get startCommitted() {
    return this.startHandedOff;
  }

  /** @internal Error supplied when a pre-established start was cancelled. */
  get startCancellationError() {
    return this._startCancellationError;
  }

  static client(transport: Transport, port = 5000, options: SCTPOptions = {}) {
    const sctp = new SCTP(transport, port, options);
    sctp.isServer = false;
    return sctp;
  }

  static server(transport: Transport, port = 5000, options: SCTPOptions = {}) {
    const sctp = new SCTP(transport, port, options);
    sctp.isServer = true;
    return sctp;
  }

  // call from dtls transport
  private handleData(data: Buffer): void | Promise<void> {
    try {
      return this.handleDataSync(data);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private handleDataSync(data: Buffer): void | Promise<void> {
    if (this.isStopped) return;
    // Reuse the array for the common non-reentrant call; a nested synchronous
    // delivery to this association gets its own array instead of overwriting
    // the chunks the outer call is still processing.
    const chunks = this.receiveChunksDepth === 0 ? this.receiveChunks : [];
    this.receiveChunksDepth++;
    try {
      let expectedTag: number;

      const verificationTag = parsePacketForReceive(data, chunks);
      let initChunk = 0;
      for (const chunk of chunks) {
        if (chunk.type === InitChunk.type) initChunk++;
      }
      if (initChunk > 0) {
        if (chunks.length != 1) {
          throw new Error();
        }
        // RFC 9260 §8.5.1 (A): an INIT carries verification tag 0. An older
        // werift (<= 0.26) that answered our INIT before its own start() then
        // sends its INIT with the tag it learned from ours; only a peer that
        // received our INIT knows that tag, so accept it as well.
        expectedTag =
          verificationTag === this.localVerificationTag
            ? this.localVerificationTag
            : 0;
      } else {
        expectedTag = this.localVerificationTag;
      }

      if (verificationTag !== expectedTag) {
        return;
      }

      this.finishYieldedPacket();
      if (this.isStopped) return;
      this.sackHasNewDataInPacket = false;
      for (let i = 0; i < chunks.length; i++) {
        this.messageDelivered = false;
        const received = this.receiveChunk(chunks[i]);
        if (
          received ||
          (this.messageDelivered &&
            (i + 1 < chunks.length || this.deferredReset))
        ) {
          // The reusable array is overwritten by the next datagram while an
          // asynchronous continuation is pending.
          return this.finishHandleData({
            chunks: chunks.slice(),
            next: i + 1,
            running: received,
          });
        }
      }
      // Messages of this packet are delivered by now, so the last message before
      // the reset boundary reaches onReceive before onReconfigStreams.
      const reset = this.maybePerformDeferredReset();
      if (reset) return reset.then(() => this.scheduleSackAfterReceive());
      return this.scheduleSackAfterReceive();
    } finally {
      this.receiveChunksDepth--;
    }
  }

  /**
   * The rest of a packet after a chunk that delivered a message or ran
   * asynchronously. The microtasks run before the next chunk, as they do when
   * the chunks come in separate datagrams: code that awaits one message (or
   * `connected`) and only then subscribes for the next one misses nothing.
   * Test: tests/receiveTurn.test.ts "a receiver that waits for one message at a time gets all of them (%i microtasks between)"
   */
  private async finishHandleData(packet: PartlyReceivedPacket): Promise<void> {
    const sending: Promise<ChunkResult>[] = [];
    while (packet.next < packet.chunks.length) {
      const running = packet.running;
      packet.running = undefined;
      if (running) {
        // What the chunk made this endpoint send may stay pending in the lower
        // layer; the next chunks do not wait for that. Only a control chunk
        // can discard them, and it decides before it sends anything.
        // Test: tests/receiveTurn.test.ts "DATA behind a SACK is delivered while the send that SACK allowed is still pending"
        sending.push(running);
        if (packet.chunks[packet.next - 1].type === SackChunk.type) {
          // Reported by the Promise.all below.
          running.catch(() => {});
        } else if (
          (await Promise.race([running, microtasksDrained()])) ===
          DISCARD_PACKET
        ) {
          return;
        }
      }
      await this.yieldToReceivers(packet);
      // As for a datagram that arrives after stop().
      // Test: tests/receiveTurn.test.ts "messages after the one whose handler stops the association are not delivered"
      if (this.isStopped) return;
      if (!packet.running) this.receiveUntil(packet, true);
    }
    if (packet.running) await packet.running;
    if (this.deferredReset) await this.yieldToReceivers(packet);
    const reset = this.maybePerformDeferredReset();
    if (reset) await reset;
    const sack = this.scheduleSackAfterReceive();
    if (sack) await sack;
    await Promise.all(sending);
  }

  private async yieldToReceivers(packet: PartlyReceivedPacket) {
    this.yieldedPacket = packet;
    await microtasksDrained();
    if (this.yieldedPacket === packet) this.yieldedPacket = undefined;
  }

  /**
   * Processes the next chunks of `packet` up to one that runs asynchronously
   * (`packet.running`) or, with `untilDelivery`, delivers a message.
   */
  private receiveUntil(packet: PartlyReceivedPacket, untilDelivery: boolean) {
    this.messageDelivered = false;
    while (
      packet.next < packet.chunks.length &&
      !packet.running &&
      !this.isStopped
    ) {
      packet.running = this.receiveChunk(packet.chunks[packet.next++]);
      if (untilDelivery && this.messageDelivered) return;
    }
  }

  /**
   * A packet handed over before the microtasks ran (several packets in one
   * TCP read) does not overtake the chunks left of a packet that waits in
   * yieldToReceivers(): they are processed now, without waiting any longer.
   * Not covered: a packet that waits for a control chunk still running
   * (Promise.race in finishHandleData). That chunk may discard the rest, so
   * its DATA is not processed early and a packet of the same tick can be
   * delivered first; ordered messages keep their order by SSN.
   * Test: tests/receiveTurn.test.ts "a packet handed over in the same tick does not overtake the rest of the previous one"
   */
  private finishYieldedPacket() {
    const packet = this.yieldedPacket;
    if (!packet) return;
    this.yieldedPacket = undefined;
    this.receiveUntil(packet, false);
  }

  private scheduleSackAfterReceive(): void | Promise<void> {
    if (!this.sackNeeded) return;
    // RFC 9260 delayed ACK guidance is per packet ("every second packet").
    if (this.sackHasNewDataInPacket) {
      this.sackPacketCount++;
    }
    if (this.sackPacketCount >= 2) {
      this.sackImmediate = true;
    }
    return this.scheduleSack();
  }

  /**
   * Sends the SACK owed: at once for the second packet with new DATA since
   * the last SACK (RFC 9260 §6.2 "at least every second packet"; see
   * beginDataPacket for when every packet gets its own) and for
   * what `sackImmediate` marks (gaps, duplicates, FORWARD-TSN, the I bit).
   * Otherwise at the end of this event-loop turn: the packets the socket
   * already holds are read first and share SACKs, a reply sent meanwhile
   * carries it, and a lone packet still waits far less than the 200 ms the
   * RFC allows, so it never slows down a sender with a small cwnd.
   * Test: tests/sack.test.ts "a steady stream is acknowledged every second packet, the odd one at the end of the turn"
   */
  private scheduleSack(): void | Promise<void> {
    if (this.isStopped) return;
    if (!this.sackNeeded) return;
    if (this.sackImmediate) {
      this.cancelSackAtTurnEnd();
      return this.sendSack();
    }
    if (this.sackAtTurnEnd) return;

    this.sackAtTurnEnd = setImmediate(() => {
      this.sackAtTurnEnd = undefined;
      const sending = this.sendSack();
      if (sending) {
        sending.catch((err: Error) => {
          log("send delayed sack failed", err.message);
        });
      }
    });
  }

  private cancelSackAtTurnEnd() {
    if (!this.sackAtTurnEnd) return;
    clearImmediate(this.sackAtTurnEnd);
    this.sackAtTurnEnd = undefined;
  }

  private sendSack(): void | Promise<void> {
    if (this.isStopped) return;
    const sack = this.takeSack();
    if (!sack) return;
    const sending = this.sendChunk(sack);
    if (isImmediateUdpSend(sending)) return;
    return sending.catch((err: Error) => {
      log("send sack failed", err.message);
    });
  }

  /**
   * The SACK of the current receive state, with that state reset in the same
   * synchronous step (no await between): DATA received while the SACK is on
   * its way asks for a new SACK instead of being covered by a stale reset.
   * Cancels the SACK scheduled for the turn end, so it is not sent twice.
   * Undefined when no SACK is needed.
   */
  private takeSack(): SackChunk | undefined {
    if (!this.sackNeeded || this.lastReceivedTsn === undefined) return;

    const sack = this.outboundSack;
    sack.cumulativeTsn = this.lastReceivedTsn!;
    sack.advertisedRwnd = Math.max(0, this.advertisedRwnd);
    sack.gaps.length = 0;
    sack.duplicates.length = 0;
    if (this.sackMisOrdered.size > 0) {
      let gapNext: number | undefined;
      this.gapTsns().forEach((tsn) => {
        const pos = tsnDistance(this.lastReceivedTsn!, tsn);
        if (tsn === gapNext) {
          sack.gaps[sack.gaps.length - 1][1] = pos;
        } else {
          sack.gaps.push([pos, pos]);
        }
        gapNext = tsnPlusOne(tsn);
      });
    }
    for (const tsn of this.sackDuplicates) sack.duplicates.push(tsn);

    this.sackDuplicates = [];
    this.sackNeeded = false;
    this.sackPacketCount = 0;
    this.sackImmediate = false;
    this.cancelSackAtTurnEnd();
    return sack;
  }

  /**
   * The TSNs a SACK reports in gap blocks, in order. A gap block holds a
   * 16-bit offset from the cumulative TSN (RFC 9260 §3.3.4), so one further
   * ahead cannot be reported yet; the peer keeps it until a later SACK does.
   * Writing it anyway would fail the packet and the DATA bundled with it.
   * Test: tests/bundling.test.ts "累積 TSN から 65535 を超えて離れた TSN を受けても、SACK と同梱した DATA は送られる"
   */
  private gapTsns() {
    const base = this.lastReceivedTsn!;
    return sortTsns(this.sackMisOrdered, base).filter(
      (tsn) => tsnDistance(base, tsn) <= UINT16_MAX,
    );
  }

  private receiveChunk(chunk: Chunk): Promise<ChunkResult> | undefined {
    switch (chunk.type) {
      case DataChunk.type:
        // Repeated from src: nothing before the handshake fixed the TSN.
        if (this.isBeforeHandshake) return;
        this.receiveDataChunk(chunk as DataChunk);
        return;
      case SackChunk.type:
        return this.receiveSackChunk(chunk as SackChunk) as
          | Promise<undefined>
          | undefined;
      case ForwardTsnChunk.type:
        // Repeated from src, as for DATA.
        if (this.isBeforeHandshake) return;
        this.receiveForwardTsnChunk(chunk as ForwardTsnChunk);
        return;
      case AbortChunk.type:
        this._peerAbortCauseCode = (chunk as AbortChunk).params[0]?.[0] ?? null;
        this.setState(SCTP_STATE.CLOSED);
        return;
      case ErrorChunk.type:
        // 3.3.10.  Operation Error (ERROR) (9)
        // An Operation Error is not considered fatal in and of itself, but may be
        // used with an ABORT chunk to report a fatal condition.  It has the
        // following parameters:
        log("ErrorChunk", (chunk as ErrorChunk).descriptions);
        return;
      case ShutdownCompleteChunk.type:
        if (this.associationState != SCTP_STATE.SHUTDOWN_ACK_SENT) return;
        this.timer2Cancel();
        this.setState(SCTP_STATE.CLOSED);
        return;
      default:
        return this.receiveControlChunk(chunk);
    }
  }

  private async receiveControlChunk(chunk: Chunk): Promise<ChunkResult> {
    switch (chunk.type) {
      case InitChunk.type:
        {
          // RFC 9260 §5.2.1: an initiator that receives the peer's INIT in
          // COOKIE-WAIT / COOKIE-ECHOED (both sides sent INIT) answers it
          // with an INIT_ACK. A peer that picks the SCTP initiator by
          // another rule (an older werift used the ICE role, this one the
          // DTLS role) may also send INIT and ignore ours.
          if (!this.isServer && !this.isInitiating) return;
          const init = chunk as InitChunk;
          this.receivedInit = true;

          log("receive init", init);
          // Take the peer's initial TSN only before the handshake got past
          // it (CLOSED / COOKIE-WAIT). In COOKIE-ECHOED our INIT_ACK handling
          // already took it, and once ESTABLISHED a delayed duplicate INIT
          // must not rewind the cumulative TSN of DATA received since.
          // A different initiate tag is a restarted peer: start its TSNs over.
          if (
            this.associationState === SCTP_STATE.CLOSED ||
            this.associationState === SCTP_STATE.COOKIE_WAIT ||
            init.initiateTag !== this.remoteVerificationTag
          ) {
            this.lastReceivedTsn = tsnMinusOne(init.initialTsn);
            this.reconfigResponseSeq = tsnMinusOne(init.initialTsn);
            // Reset requests of the previous TSN space no longer apply.
            this.lastReconfigResult = undefined;
            this.deferredReset = undefined;
            // So does a SACK still owed for DATA of that space.
            // Test: tests/sack.test.ts "a peer restart drops the SACK owed at the end of the turn"
            this.sackNeeded = false;
            this.sackDuplicates = [];
            this.sackPacketCount = 0;
            this.sackImmediate = false;
            this.cancelSackAtTurnEnd();
            // The restarted peer starts slowly again.
            this.lastDataAt = Number.NEGATIVE_INFINITY;
          }
          this.remoteVerificationTag = init.initiateTag;
          this.ssthresh = init.advertisedRwnd;
          this.peerAdvertisedRwnd = init.advertisedRwnd;
          this.getExtensions(init.params);

          this._inboundStreamsCount = Math.min(
            init.outboundStreams,
            this._inboundStreamsMax,
          );
          this._outboundStreamsCount = Math.min(
            this._outboundStreamsCount,
            init.inboundStreams,
          );

          const ack = new InitAckChunk();
          ack.initiateTag = this.localVerificationTag;
          ack.advertisedRwnd = this.advertisedRwnd;
          ack.outboundStreams = this._outboundStreamsCount;
          ack.inboundStreams = this._inboundStreamsCount;
          ack.initialTsn = this.initialTsn();
          this.setExtensions(ack.params);

          // cookie timestamp は秒単位の整数 (小数を混入させない)
          const time = Math.floor(Date.now() / 1000);
          const cookieTime = Buffer.allocUnsafe(4);
          cookieTime.writeUInt32BE(time, 0);
          let cookie = cookieTime;
          cookie = Buffer.concat([
            cookie,
            createHmac("sha1", this.hmacKey).update(cookie).digest(),
          ]);
          ack.params.push([SCTP_STATE_COOKIE, cookie]);
          log("send initAck", ack);
          try {
            await this.sendChunk(ack);
          } catch (error) {
            const err =
              error instanceof Error ? error : new Error(String(error));
            log("send initAck failed", err.message);
            // Without a revoked permission this is packet loss: the peer's
            // T1 retransmits INIT and a new INIT_ACK is sent then.
            this.cancelStartIfPermissionRevoked(err);
            return;
          }
        }
        break;
      case InitAckChunk.type:
        {
          if (this.associationState != SCTP_STATE.COOKIE_WAIT) return;

          const initAck = chunk as InitAckChunk;
          this.timer1Cancel();
          this.lastReceivedTsn = tsnMinusOne(initAck.initialTsn);
          this.reconfigResponseSeq = tsnMinusOne(initAck.initialTsn);
          this.remoteVerificationTag = initAck.initiateTag;
          this.ssthresh = initAck.advertisedRwnd;
          this.peerAdvertisedRwnd = initAck.advertisedRwnd;
          this.getExtensions(initAck.params);

          this._inboundStreamsCount = Math.min(
            initAck.outboundStreams,
            this._inboundStreamsMax,
          );
          this._outboundStreamsCount = Math.min(
            this._outboundStreamsCount,
            initAck.inboundStreams,
          );

          const echo = new CookieEchoChunk();
          for (const [k, v] of initAck.params) {
            if (k === SCTP_STATE_COOKIE) {
              echo.body = v;
              break;
            }
          }
          // Enter COOKIE_ECHOED and arm T1 before handing the chunk off: a
          // duplicate INIT_ACK or an early COOKIE_ACK during the send must see
          // the new state. From here the peer may hold association state, so
          // a failed send is packet loss that T1 recovers, never a cancel.
          this.timer1Start(echo);
          this.setState(SCTP_STATE.COOKIE_ECHOED);
          this.startHandedOff = true;
          // The COOKIE ECHO goes first in one packet with the queued DATA
          // that fits (RFC 9260 §5.1).
          this.cookieEchoData = undefined;
          await this.transmitCookieEcho();
        }
        break;
      case HeartbeatChunk.type:
        {
          const ack = new HeartbeatAckChunk();
          ack.params = (chunk as HeartbeatChunk).params;
          await this.sendChunk(ack).catch((err: Error) => {
            log("send heartbeat ack failed", err.message);
          });
        }
        break;
      case ShutdownChunk.type:
        {
          this.timer2Cancel();
          this.setState(SCTP_STATE.SHUTDOWN_RECEIVED);
          const ack = new ShutdownAckChunk();
          await this.sendChunk(ack).catch((err: Error) => {
            log("send shutdown ack failed", err.message);
          });
          this.t2Start(ack);
          this.setState(SCTP_STATE.SHUTDOWN_SENT);
        }
        break;
      case CookieEchoChunk.type:
        {
          // A refused COOKIE ECHO sets up no association, so the DATA behind
          // it is discarded with it (RFC 9260 §5.1.5); the peer resends both.
          // Test: tests/receiveTurn.test.ts "DATA behind a COOKIE ECHO refused as %s is discarded without a SACK"
          // An initiator accepts the COOKIE_ECHO that follows its INIT_ACK
          // to a colliding INIT (RFC 9260 §5.2.1).
          if (
            !this.isServer &&
            !(
              this.receivedInit &&
              (this.isInitiating ||
                this.associationState === SCTP_STATE.ESTABLISHED)
            )
          ) {
            return DISCARD_PACKET;
          }
          const data = chunk as CookieEchoChunk;
          const cookie = data.body!;
          const digest = createHmac("sha1", this.hmacKey)
            .update(cookie.slice(0, 4))
            .digest();
          if (
            cookie?.length != COOKIE_LENGTH ||
            !cookie.slice(4).equals(digest)
          ) {
            log("x State cookie is invalid");
            return DISCARD_PACKET;
          }
          const now = Math.floor(Date.now() / 1000);
          const stamp = cookie.readUInt32BE(0);
          if (stamp < now - COOKIE_LIFETIME || stamp > now) {
            const error = new ErrorChunk(0, undefined);
            error.params.push([
              ErrorChunk.CODE.StaleCookieError,
              Buffer.concat([...Array(8)].map(() => Buffer.from("\x00"))),
            ]);
            // Not awaited: the packet is discarded even while this send is pending.
            this.sendChunk(error).catch((err: Error) => {
              log("send errorChunk failed", err.message);
            });
            return DISCARD_PACKET;
          }
          // RFC 9260 §5.1 (D): move to ESTABLISHED when replying. The
          // COOKIE_ACK is the first chunk of the next packet, so it precedes
          // the DATA flushed by the connected event, which is bundled with it
          // (§5.1 "may be bundled with any pending DATA chunks (and/or SACK
          // chunks), but the COOKIE ACK chunk MUST be the first chunk").
          // A failed send is packet loss: the initiator retransmits
          // COOKIE_ECHO and this association (same cookie key) answers again.
          this.startHandedOff = true;
          // Our own INIT / COOKIE_ECHO (collision or passive fallback) is
          // superseded by the association the peer's cookie established.
          this.timer1Cancel();
          this.cookieAckPending = true;
          if (this.associationState !== SCTP_STATE.ESTABLISHED) {
            // Hold transmit() over the connected event so its DATA joins the
            // COOKIE_ACK; release it even when a subscriber throws, send the
            // COOKIE_ACK, and rethrow the subscriber's error (a transmit
            // failure must not replace it).
            this.transmitHeld = true;
            let stateError: unknown;
            try {
              this.setState(SCTP_STATE.ESTABLISHED);
            } catch (error) {
              stateError = error;
            } finally {
              this.transmitHeld = false;
            }
            // DATA our own COOKIE_ECHO carried (an INIT collision) is still
            // in flight and needs T3-rtx, as after a COOKIE_ACK.
            this.ensureTimer3ForFlight();
            const sending = this.transmit();
            if (sending) {
              await sending.catch((error) => {
                log(
                  "transmit after cookie echo failed",
                  error instanceof Error ? error.message : String(error),
                );
              });
            }
            if (stateError !== undefined) throw stateError;
          } else {
            await this.transmit();
          }
        }
        break;
      case CookieAckChunk.type:
        {
          if (this.associationState != SCTP_STATE.COOKIE_ECHOED) return;
          this.timer1Cancel();
          this.setState(SCTP_STATE.ESTABLISHED);
          this.ensureTimer3ForFlight();
          // DATA held back while COOKIE_ECHOED (only the COOKIE ECHO packet
          // may be outstanding, RFC 9260 §5.1) goes out now.
          if (this.hasPendingTransmission()) {
            await this.transmit();
          }
        }
        break;
      // extensions
      case ReconfigChunk.type:
        {
          if (this.associationState != SCTP_STATE.ESTABLISHED) return;
          const reconfig = chunk as ReConfigChunk;
          for (const [type, body] of reconfig.params) {
            const target = RECONFIG_PARAM_BY_TYPES[type];
            if (target) {
              await this.receiveReconfigParam(target.parse(body));
            }
          }
        }
        break;
    }
  }

  private getExtensions(params: [number, Buffer][]) {
    // Every INIT / INIT-ACK states the peer's capabilities anew (a restarted
    // peer may no longer support PR-SCTP), so nothing carries over.
    this.remotePartialReliability = false;
    this.remoteExtensions = [];
    for (const [k, v] of params) {
      if (k === SCTP_PRSCTP_SUPPORTED) {
        this.remotePartialReliability = true;
      } else if (k === SCTP_SUPPORTED_CHUNK_EXT) {
        this.remoteExtensions = [...v];
        // Some stacks (e.g. pion/sctp) announce PR-SCTP only by listing
        // FORWARD-TSN here.
        if (this.remoteExtensions.includes(ForwardTsnChunk.type)) {
          this.remotePartialReliability = true;
        }
      }
    }
    // The outbound expiry timer stops while PR-SCTP is off; messages queued
    // with a lifetime before the handshake need it again now.
    if (this.remotePartialReliability) {
      let nextExpiry: number | undefined;
      for (const chunk of this.outboundQueue) {
        if (chunk.abandoned || chunk.expiry === undefined) continue;
        if (nextExpiry === undefined || chunk.expiry < nextExpiry) {
          nextExpiry = chunk.expiry;
        }
      }
      for (const { expiry } of this.heldMessages) {
        if (expiry === undefined) continue;
        nextExpiry = Math.min(nextExpiry ?? expiry, expiry);
      }
      if (nextExpiry !== undefined) this.armOutboundExpiry(nextExpiry);
    }
  }

  private async receiveReconfigParam(param: StreamParam) {
    log("receiveReconfigParam", RECONFIG_PARAM_BY_TYPES[param.type]);
    switch (param.type) {
      case OutgoingSSNResetRequestParam.type:
        {
          await this.receiveOutgoingSSNResetRequest(
            param as OutgoingSSNResetRequestParam,
          );
        }
        break;
      case ReconfigResponseParam.type:
        {
          const reset = param as ReconfigResponseParam;
          const isCurrentRequest =
            reset.responseSequence === this.reconfigRequest?.requestSequence;
          if (!isCurrentRequest) break;
          // Repeated from src: nothing to do, deferred requests, failures.
          switch (reset.result) {
            case reconfigResult.ReconfigResultSuccessPerformed:
              await this.completeOutgoingReset();
              break;
            case reconfigResult.SuccessNothingToDo:
              if (this.isResetBoundaryAcknowledged()) {
                await this.completeOutgoingReset();
              } else {
                await this.reconfigRequestDeferredByPeer(this.reconfigRequest!);
              }
              break;
            case reconfigResult.InProgress:
              await this.reconfigRequestDeferredByPeer(this.reconfigRequest!);
              break;
            default:
              this.reconfigRequestInProgress = false;
              break;
          }
        }
        break;
      case StreamAddOutgoingParam.type:
        {
          const add = param as StreamAddOutgoingParam;
          this._inboundStreamsCount += add.newStreams;
          const res = new ReconfigResponseParam(
            add.requestSequence,
            reconfigResult.ReconfigResultSuccessPerformed,
          );
          this.reconfigResponseSeq = add.requestSequence;
          this.lastReconfigResult = res.result;
          await this.sendReconfigParam(res);
        }
        break;
    }
  }

  /**
   * A reset of outgoing stream `streamId` is queued or waits for the peer's
   * response (RFC 6525).
   * @see tests/reconfig.test.ts "the requester sees outgoing, the peer incoming; pending until the peer answers"
   */
  isOutgoingResetPending(streamId: number) {
    return (
      this.reconfigQueue.includes(streamId) ||
      !!this.reconfigRequest?.streams.includes(streamId)
    );
  }

  // Repeated from src.
  private isResetBoundaryAcknowledged() {
    const request = this.reconfigRequest;
    return !!request && uint32Gte(this.lastSackedTsn, request.lastTsn);
  }

  private reconfigRequestDeferredByPeer(request: OutgoingSSNResetRequestParam) {
    const isEarly = this.reconfigEarlyAnswers > 0;
    if (isEarly) this.reconfigEarlyAnswers--;
    if (this.reconfigRequestDue) {
      if (!isEarly) return this.renumberReconfigRequest(request);
      this.restartReconfigTimer(this.timerReconfigFailures);
      return this.sendReconfigRequest(request);
    }
    this.reconfigRequestInProgress = true;
    this.reconfigRequestDeferred = true;
    this.restartReconfigTimer(
      this.isResetBoundaryAcknowledged() ? this.timerReconfigFailures : 0,
    );
  }

  private restartReconfigTimer(failures: number) {
    this.timerReconfigCancel();
    this.timerReconfigHandleStart();
    this.timerReconfigFailures = failures;
  }

  private sendReconfigRequest(request: OutgoingSSNResetRequestParam) {
    this.reconfigRequestDue = this.isResetBoundaryAcknowledged();
    if (!this.reconfigRequestDue) this.reconfigEarlyAnswers++;
    return this.sendReconfigParam(request);
  }

  private renumberReconfigRequest(request: OutgoingSSNResetRequestParam) {
    this.reconfigRequest = new OutgoingSSNResetRequestParam(
      this.reconfigRequestSeq,
      this.reconfigResponseSeq,
      request.lastTsn,
      request.streams,
    );
    this.reconfigRequestSeq = tsnPlusOne(this.reconfigRequestSeq);
    this.reconfigRequestInProgress = false;
    this.reconfigRequestDeferred = false;
    this.reconfigRequestDue = false;
    this.reconfigEarlyAnswers = 0;
    this.restartReconfigTimer(this.timerReconfigFailures);
    return this.sendReconfigParam(this.reconfigRequest);
  }

  /** The peer answered our outstanding reset request with Success - Performed. */
  private async completeOutgoingReset() {
    const request = this.reconfigRequest!;
    const streamIds = request.streams.map((streamId) => {
      delete this.outboundStreamSeq[streamId];
      return streamId;
    });
    // Repeated from src: no FORWARD-TSN names the old SSNs any more.
    for (const chunk of this.sentQueue) {
      if (uint32Gt(chunk.tsn, request.lastTsn)) break;
      if (streamIds.includes(chunk.streamId)) {
        chunk.flags |= SCTP_DATA_UNORDERED;
      }
    }
    if (this.forwardTsnChunk) {
      this.forwardTsnChunk.streams = this.forwardTsnChunk.streams.filter(
        ([streamId]) => !streamIds.includes(streamId),
      );
    }

    this.onReconfigStreams.execute(streamIds, "outgoing");

    this.reconfigRequest = undefined;
    this.reconfigRequestInProgress = false;
    this.reconfigRequestDeferred = false;
    this.timerReconfigCancel();
    // Reset RTO backoff on successful reconfiguration
    this.rto = SCTP_RTO_INITIAL;
    this.timerReconfigFailures = 0;
    const held = this.heldMessages;
    this.heldMessages = [];
    for (const message of held) message.enqueue();
    this.updateAdvancedPeerAckPoint();
    if (this.reconfigQueue.length > 0) {
      await this.transmitReconfigRequest();
    } else if (held.length > 0 || this.forwardTsnPending) {
      await this.transmit();
    }
  }

  /** RFC 6525 §4.1: an empty stream list means every stream. */
  private resetTargetStreams(request: OutgoingSSNResetRequestParam) {
    if (request.streams.length > 0) return request.streams;
    return [
      ...new Set([
        ...Object.keys(this.inboundStreams).map(Number),
        ...Object.keys(this.outboundStreamSeq).map(Number),
      ]),
    ];
  }

  /** RFC 6525 §5.2.1 sequence check, then §5.2.2 immediate or deferred reset. */
  private async receiveOutgoingSSNResetRequest(
    request: OutgoingSSNResetRequestParam,
  ) {
    const respond = (result: ReconfigResult) =>
      this.sendReconfigParam(
        new ReconfigResponseParam(request.requestSequence, result),
      );

    if (request.requestSequence === this.reconfigResponseSeq) {
      // Retransmission of an already processed request: resend the same result.
      await respond(
        this.lastReconfigResult ?? reconfigResult.BadSequenceNumber,
      );
      return;
    }

    // Only one request is deferred at a time, so it is the expected one.
    const pending = this.deferredReset;
    // Repeated from src: a deferred request made again under the next number.
    if (
      pending &&
      request.requestSequence === tsnPlusOne(pending.request.requestSequence)
    ) {
      const old = pending.request;
      this.reconfigResponseSeq = old.requestSequence;
      this.lastReconfigResult = reconfigResult.InProgress;
      pending.request = new OutgoingSSNResetRequestParam(
        request.requestSequence,
        request.responseSequence,
        uint32Gt(old.lastTsn, request.lastTsn) ? old.lastTsn : request.lastTsn,
        old.streams.length > 0 && request.streams.length > 0
          ? [...new Set([...old.streams, ...request.streams])]
          : [],
      );
    }
    const expected = pending
      ? pending.request.requestSequence
      : tsnPlusOne(this.reconfigResponseSeq);
    if (request.requestSequence !== expected) {
      await respond(reconfigResult.BadSequenceNumber);
      return;
    }

    // RFC 6525 §5.2.2 E1: the peer has received our outstanding request. The
    // reset itself completes only with the peer's response, and that response
    // may be lost, so keep retransmitting the request (the peer answers a
    // retransmission with the same result) instead of stopping the timer. The
    // peer is reachable, so like In progress the expiries are not failures.
    if (
      this.reconfigRequest &&
      request.responseSequence === this.reconfigRequest.requestSequence
    ) {
      this.reconfigRequestInProgress = true;
      this.timerReconfigCancel();
      this.timerReconfigHandleStart();
    }

    const target = pending?.request ?? request;
    if (!this.reachedResetBoundary(target)) {
      // Some DATA up to Sender's Last Assigned TSN is still missing. A
      // retransmitted request is evaluated again, so reconfigResponseSeq stays.
      this.deferredReset ??= { request: target, heldChunks: [] };
      await respond(reconfigResult.InProgress);
      return;
    }

    const { transmitReverseReset } = this.performIncomingStreamReset(target);
    await respond(reconfigResult.ReconfigResultSuccessPerformed);
    await transmitReverseReset();
  }

  private reachedResetBoundary(request: OutgoingSSNResetRequestParam) {
    return (
      this.lastReceivedTsn !== undefined &&
      uint32Gte(this.lastReceivedTsn, request.lastTsn)
    );
  }

  private maybePerformDeferredReset(): void | Promise<void> {
    const pending = this.deferredReset;
    if (!pending || !this.reachedResetBoundary(pending.request)) return;
    return this.finishDeferredReset(pending);
  }

  private async finishDeferredReset(pending: {
    request: OutgoingSSNResetRequestParam;
    heldChunks: DataChunk[];
  }): Promise<void> {
    // RFC 6525 §5.2.2: answer Success - Performed once the deferred reset is done.
    const { transmitReverseReset } = this.performIncomingStreamReset(
      pending.request,
    );
    await this.sendReconfigParam(
      new ReconfigResponseParam(
        pending.request.requestSequence,
        reconfigResult.ReconfigResultSuccessPerformed,
      ),
    );
    await transmitReverseReset();
  }

  /**
   * Resets the inbound streams of `request` synchronously, so no DATA received
   * while awaiting can reach the old streams. Returns the asynchronous part,
   * the reset of our own outgoing streams.
   */
  private performIncomingStreamReset(request: OutgoingSSNResetRequestParam) {
    const heldChunks =
      this.deferredReset?.request === request
        ? this.deferredReset.heldChunks
        : [];
    this.deferredReset = undefined;
    this.reconfigResponseSeq = request.requestSequence;
    this.lastReconfigResult = reconfigResult.ReconfigResultSuccessPerformed;

    const resetStreams = this.resetTargetStreams(request);
    for (const streamId of resetStreams) {
      const inboundStream = this.inboundStreams[streamId];
      if (inboundStream) {
        // Incomplete messages of the old stream are discarded.
        for (const chunk of inboundStream.reassembly) {
          this.advertisedRwnd += chunk.userData.length;
        }
        delete this.inboundStreams[streamId];
      }
      if (this.outboundStreamSeq[streamId]) {
        // Only add to reconfigQueue if not already present
        if (!this.reconfigQueue.includes(streamId)) {
          this.reconfigQueue.push(streamId);
        }
      }
    }

    // # close data channel
    this.onReconfigStreams.execute(resetStreams, "incoming");

    // DATA beyond the boundary belongs to the reset streams (SSN starts at 0).
    const streamIds = new Set<number>();
    for (const chunk of heldChunks) {
      this.getInboundStream(chunk.streamId).addChunk(chunk);
      streamIds.add(chunk.streamId);
    }
    for (const streamId of streamIds) {
      this.deliverMessages(this.getInboundStream(streamId));
    }

    return { transmitReverseReset: () => this.transmitReconfigRequest() };
  }

  private deliverMessages(inboundStream: InboundStream) {
    for (const message of inboundStream.popMessages()) {
      this.advertisedRwnd += message[2].length;
      this.receive(...message);
    }
  }

  /**
   * Before the first new DATA of a packet: while the sender may be in slow
   * start (`packetSacksLeft`), the SACK still owed for the previous packet
   * goes out first. The SACK of this packet waits for the end of the turn as
   * always, so a lone packet still shares its SACK with a reply.
   * Test: tests/sack.test.ts "every packet gets its own SACK at the start of an association, after a pause, a loss and a duplicate"
   */
  private beginDataPacket() {
    const now = monotonicNow();
    if (now - this.lastDataAt >= SCTP_PACKET_SACK_PAUSE_MS) {
      this.packetSacksLeft = SCTP_PACKET_SACKS;
    }
    this.lastDataAt = now;
    if (this.sackNeeded && !this.sackImmediate && this.packetSacksLeft > 0) {
      this.packetSacksLeft--;
      // Send failures are handled there; the DATA does not wait for the send.
      void this.sendSack();
    }
  }

  /** A gap, the DATA that fills it, or a duplicate: the sender lost packets. */
  private packetSacksAfterLoss() {
    this.packetSacksLeft = Math.max(
      this.packetSacksLeft,
      SCTP_PACKET_SACKS_AFTER_LOSS,
    );
  }

  private receiveDataChunk(chunk: DataChunk) {
    if (!this.sackHasNewDataInPacket) this.beginDataPacket();
    this.sackNeeded = true;

    const hadGap = this.sackMisOrdered.size > 0;
    if (this.markReceived(chunk.tsn)) {
      this.sackImmediate = true;
      this.packetSacksAfterLoss();
      return;
    }
    this.sackHasNewDataInPacket = true;
    if (
      // RFC 9260 §6.7: a gap is reported without delay, and so is the DATA
      // that fills it, so the sender's loss recovery is not held back.
      hadGap ||
      this.sackMisOrdered.size > 0 ||
      (chunk.flags & SCTP_DATA_IMMEDIATE_SACK) !== 0
    ) {
      this.sackImmediate = true;
    }
    if (hadGap || this.sackMisOrdered.size > 0) {
      this.packetSacksAfterLoss();
    }

    this.advertisedRwnd -= chunk.userData.length;

    const pending = this.deferredReset;
    if (
      pending &&
      (pending.request.streams.length === 0 ||
        pending.request.streams.includes(chunk.streamId)) &&
      uint32Gt(chunk.tsn, pending.request.lastTsn)
    ) {
      // RFC 6525 §5.2.2: hold DATA for the new stream until the reset is performed.
      pending.heldChunks.push(chunk);
      return;
    }

    const inboundStream = this.getInboundStream(chunk.streamId);
    // Unfragmented message arriving in order with nothing queued behind it:
    // deliver directly instead of building the reassembly array, generator
    // and message tuple. Multi-fragment / out-of-order messages use the
    // reassembly path below.
    if (
      inboundStream.reassembly.length === 0 &&
      (chunk.flags & SCTP_DATA_FIRST_FRAG) !== 0 &&
      (chunk.flags & SCTP_DATA_LAST_FRAG) !== 0 &&
      ((chunk.flags & SCTP_DATA_UNORDERED) !== 0 ||
        !uint16Gt(chunk.streamSeqNum, inboundStream.streamSequenceNumber))
    ) {
      if (
        (chunk.flags & SCTP_DATA_UNORDERED) === 0 &&
        chunk.streamSeqNum === inboundStream.streamSequenceNumber
      ) {
        inboundStream.streamSequenceNumber = uint16Add(
          inboundStream.streamSequenceNumber,
          1,
        );
      }
      this.advertisedRwnd += chunk.userData.length;
      // A copy that does not share the packet's ArrayBuffer (see
      // ownedPayload), as the reassembly path's Buffer.concat did before.
      this.receive(
        chunk.streamId,
        chunk.protocol,
        ownedPayload(chunk.userData),
      );
      return;
    }
    inboundStream.addChunk(chunk);
    this.deliverMessages(inboundStream);
  }

  private receiveSackChunk(chunk: SackChunk): void | Promise<void> {
    // """
    // Handle a SACK chunk.
    // """

    if (uint32Gt(this.lastSackedTsn, chunk.cumulativeTsn)) return;

    const receivedTime = monotonicNow() / 1000;
    const isResetWaiting =
      this.reconfigRequestDeferred && !this.isResetBoundaryAcknowledged();
    this.lastSackedTsn = chunk.cumulativeTsn;
    const cwndFullyUtilized = this.flightSize >= this.cwnd;
    let done = 0,
      doneBytes = 0;

    // # handle acknowledged data
    while (
      this.sentQueue.length > 0 &&
      uint32Gte(this.lastSackedTsn, this.sentQueue.peek()!.tsn)
    ) {
      const sChunk = this.sentQueue.shift()!;
      done++;
      this.setRetransmitPending(sChunk, false);
      if (!sChunk.abandoned && (sChunk.acked || sChunk.reneged)) {
        this.renegingCandidateCount--;
      }
      if (!sChunk.acked) {
        doneBytes += sChunk.bookSize;
      }
      this.flightSizeDecrease(sChunk);
      // Removed from sentQueue by the cumulative ACK: remember it is
      // acknowledged (a COOKIE ECHO T1 retransmission still refers to the
      // chunks bundled with the first COOKIE ECHO).
      sChunk.acked = true;

      if (done === 1 && sChunk.sentCount === 1) {
        this.updateRto(receivedTime - sChunk.sentTime!);
      }
    }
    // # handle gap blocks
    let loss = false;
    let seen: Set<number> | undefined;
    let highestNewlyAcked = chunk.cumulativeTsn;
    if (chunk.gaps.length > 0) {
      seen = new Set<number>();
      let highestSeenTsn: number;
      chunk.gaps.forEach((gap) => {
        for (let pos = gap[0]; pos < gap[1] + 1; pos++) {
          highestSeenTsn = (chunk.cumulativeTsn + pos) % SCTP_TSN_MODULO;
          seen!.add(highestSeenTsn);
        }
      });

      for (const sChunk of this.sentQueue) {
        if (uint32Gt(sChunk.tsn, highestSeenTsn!)) {
          break;
        }
        if (seen.has(sChunk.tsn) && !sChunk.acked) {
          if (!sChunk.abandoned && !sChunk.reneged) {
            this.renegingCandidateCount++;
          }
          doneBytes += sChunk.bookSize;
          sChunk.acked = true;
          sChunk.reneged = false;
          // A pending retransmission is moot once the peer holds the chunk.
          this.setRetransmitPending(sChunk, false);
          this.flightSizeDecrease(sChunk);
          highestNewlyAcked = sChunk.tsn;
        }
      }
    }

    // # detect reneging (RFC 9260 6.2.1 D-iii)
    // A chunk gap-acked before but missing from this SACK was dropped by the
    // peer: it is outstanding again, and every SACK still missing it counts one
    // miss indication towards Fast Retransmit. Chunks up to HTNA are struck by
    // the loop below, so only the ones beyond it are struck here.
    let reneged = false;
    if (this.renegingCandidateCount > 0) {
      for (const sChunk of this.sentQueue) {
        // Abandoned chunks are never retransmitted nor counted in flight again.
        if (seen?.has(sChunk.tsn) || sChunk.abandoned) continue;
        if (sChunk.acked) {
          sChunk.acked = false;
          sChunk.reneged = true;
          // Outstanding again, so it is counted in flight until resent or acked.
          this.flightSizeIncrease(sChunk);
        }
        if (!sChunk.reneged) continue;
        reneged = true;
        if (
          !sChunk.retransmit &&
          (chunk.gaps.length === 0 || uint32Gt(sChunk.tsn, highestNewlyAcked))
        ) {
          loss = this.strikeChunk(sChunk) || loss;
        }
      }
    }

    // # strike missing chunks prior to HTNA
    if (chunk.gaps.length > 0) {
      for (const sChunk of this.sentQueue) {
        if (uint32Gt(sChunk.tsn, highestNewlyAcked)) {
          break;
        }
        if (!seen!.has(sChunk.tsn)) {
          loss = this.strikeChunk(sChunk) || loss;
        }
      }
    }

    // # adjust congestion window
    if (this.fastRecoveryExit === undefined) {
      if (done && cwndFullyUtilized) {
        if (this.cwnd <= this.ssthresh!) {
          const limit = this.slowStartAfterTimeout
            ? 1
            : SCTP_SLOW_START_ABC_LIMIT;
          this.cwnd += Math.min(doneBytes, limit * this.maxPayloadSize);
          if (this.cwnd > this.ssthresh!) this.slowStartAfterTimeout = false;
        } else {
          this.partialBytesAcked += doneBytes;
          if (this.partialBytesAcked >= this.cwnd) {
            this.partialBytesAcked -= this.cwnd;
            this.cwnd += this.maxPayloadSize;
          }
        }
      }
      if (loss) {
        this.ssthresh = Math.max(
          Math.floor(this.cwnd / 2),
          4 * this.maxPayloadSize,
        );
        this.cwnd = this.ssthresh;
        this.partialBytesAcked = 0;
        this.slowStartAfterTimeout = false;
        this.fastRecoveryExit = this.sentQueue.last()!.tsn;
        // The one-chunk cwnd allowance is for the Fast Retransmit (the oldest
        // chunk waiting for retransmission, RFC 9260 §7.2.4). With no chunk
        // waiting (e.g. every struck chunk was abandoned) it is not set, or it
        // would linger and let a later retransmission exceed cwnd.
        this.fastRecoveryTransmit = this.retransmitCount > 0;
      }
    } else if (uint32Gte(chunk.cumulativeTsn, this.fastRecoveryExit)) {
      this.fastRecoveryExit = undefined;
    }

    if (this.sentQueue.length === 0) {
      this.timer3Park();
    } else if (done > 0) {
      this.timer3Restart();
    } else if (reneged && !this.timer3Handle) {
      this.timer3Start();
    }

    // RFC 9260 §6.2.1(D-ii): keep latest peer a_rwnd; available window is derived via flightSize.
    this.peerAdvertisedRwnd = chunk.advertisedRwnd;

    this.updateAdvancedPeerAckPoint();
    this.settleForwardTsn(chunk.cumulativeTsn);
    if (isResetWaiting && this.isResetBoundaryAcknowledged()) {
      // Repeated from src.
      this.restartReconfigTimer(0);
      this.sendReconfigRequest(this.reconfigRequest!).catch(() => {});
    }
    const sackReceived = this.onSackReceived();
    if (sackReceived) {
      return sackReceived.then(() => this.transmitIfNeeded());
    }
    return this.transmitIfNeeded();
  }

  receiveForwardTsnChunk(chunk: ForwardTsnChunk) {
    this.sackNeeded = true;
    this.sackImmediate = true;

    if (uint32Gte(this.lastReceivedTsn!, chunk.cumulativeTsn)) {
      return;
    }

    const isObsolete = (x: number) => uint32Gt(x, this.lastReceivedTsn!);

    // # advance cumulative TSN
    this.lastReceivedTsn = chunk.cumulativeTsn;
    this.sackMisOrdered = new Set([...this.sackMisOrdered].filter(isObsolete));
    for (const tsn of sortTsns(this.sackMisOrdered, this.lastReceivedTsn)) {
      if (tsn === tsnPlusOne(this.lastReceivedTsn)) {
        this.lastReceivedTsn = tsn;
      } else {
        break;
      }
    }

    // # filter out obsolete entries
    this.sackDuplicates = this.sackDuplicates.filter(isObsolete);
    this.sackMisOrdered = new Set([...this.sackMisOrdered].filter(isObsolete));

    // # update reassembly (RFC 3758 3.6)
    for (const [streamId, streamSeqNum] of chunk.streams) {
      const inboundStream = this.getInboundStream(streamId);

      // # deliver stranded complete messages, drop broken ones, then advance
      const { messages, prunedSize } =
        inboundStream.forwardSequenceNumber(streamSeqNum);
      this.advertisedRwnd += prunedSize;
      for (const message of [...messages, ...inboundStream.popMessages()]) {
        this.advertisedRwnd += message[2].length;
        this.receive(...message);
      }
    }

    // # unordered chunks covered by the cumulative TSN will never complete
    for (const inboundStream of Object.values(this.inboundStreams)) {
      this.advertisedRwnd += inboundStream.pruneUnorderedChunks(
        chunk.cumulativeTsn,
      );
    }
    const pending = this.deferredReset;
    if (pending) {
      pending.heldChunks = pending.heldChunks.filter((held) => {
        // Only DATA the FORWARD-TSN skipped is dropped; later received DATA stays.
        if (uint32Gt(held.tsn, chunk.cumulativeTsn)) return true;
        this.advertisedRwnd += held.userData.length;
        return false;
      });
    }
  }

  private updateRto(R: number) {
    if (!this.srtt) {
      this.rttvar = R / 2;
      this.srtt = R;
    } else {
      this.rttvar =
        (1 - SCTP_RTO_BETA) * this.rttvar! +
        SCTP_RTO_BETA * Math.abs(this.srtt - R);
      this.srtt = (1 - SCTP_RTO_ALPHA) * this.srtt + SCTP_RTO_ALPHA * R;
    }
    this.rto = Math.max(
      SCTP_RTO_MIN,
      Math.min(this.srtt + 4 * this.rttvar, SCTP_RTO_MAX),
    );
  }

  private receive(streamId: number, ppId: number, data: Buffer) {
    // A handler may have called stop() while the packet was being processed.
    // Test: tests/sendClock.test.ts "no message is delivered after stop(), also from packets handed over in the same tick"
    if (this.isStopped) return;
    this.onReceive.execute(streamId, ppId, data);
    this.messageDelivered = true;
  }

  private getInboundStream(streamId: number) {
    if (!this.inboundStreams[streamId]) {
      this.inboundStreams[streamId] = new InboundStream();
    }
    return this.inboundStreams[streamId];
  }

  private markReceived(tsn: number) {
    const lastReceivedTsn = this.lastReceivedTsn!;
    if (uint32Gte(lastReceivedTsn, tsn) || this.sackMisOrdered.has(tsn)) {
      this.sackDuplicates.push(tsn);
      return true;
    }

    // In-order packet with no gap waiting: advance without building and
    // sorting a TSN list or replacing the sets.
    if (tsn === tsnPlusOne(lastReceivedTsn) && this.sackMisOrdered.size === 0) {
      this.lastReceivedTsn = tsn;
      if (this.sackDuplicates.length > 0) {
        this.sackDuplicates = this.sackDuplicates.filter((x) =>
          uint32Gt(x, tsn),
        );
      }
      return false;
    }

    this.sackMisOrdered.add(tsn);
    for (const candidate of sortTsns(
      this.sackMisOrdered,
      this.lastReceivedTsn!,
    )) {
      if (candidate === tsnPlusOne(this.lastReceivedTsn!)) {
        this.lastReceivedTsn = candidate;
      } else {
        break;
      }
    }

    if (this.sackDuplicates.length > 0) {
      const last = this.lastReceivedTsn!;
      this.sackDuplicates = this.sackDuplicates.filter((x) =>
        uint32Gt(x, last),
      );
    }
    if (this.sackMisOrdered.size > 0) {
      const last = this.lastReceivedTsn!;
      this.sackMisOrdered = new Set(
        [...this.sackMisOrdered].filter((x) => uint32Gt(x, last)),
      );
    }

    return false;
  }

  /**
   * Queue a message on `streamId` and transmit what cwnd / rwnd allow.
   * @see tests/sendResult.test.ts "TSNs are assigned synchronously, before send() first awaits"
   * @see tests/sendResult.test.ts "an empty message creates no chunk, resolves sent and keeps the stream sequence number"
   * @see {@link SctpSendResult}
   */
  send = (
    streamId: number,
    ppId: number,
    userData: Buffer,
    options: {
      /**
       * Absolute time in `Date.now()` epoch milliseconds after which the
       * message is abandoned (PR-SCTP, RFC 3758) if it is still unacknowledged.
       * Ignored (the message is sent reliably) unless the peer announced
       * PR-SCTP; see {@link SCTP.remotePartialReliability}.
       */
      expiry?: number | undefined;
      /**
       * Upper bound on retransmissions after the first send (PR-SCTP, RFC 3758).
       * `0` sends the message once and never retransmits it; `undefined` (or
       * `null` from JavaScript) retransmits until acknowledged. Ignored (the
       * message is sent reliably) unless the peer announced PR-SCTP; see
       * {@link SCTP.remotePartialReliability}.
       */
      maxRetransmits?: number | undefined;
      ordered?: boolean;
    } = { expiry: undefined, maxRetransmits: undefined, ordered: true },
  ): Promise<SctpSendResult> => {
    if (this.isStopped) return Promise.resolve(SctpSendResult.discarded);
    return new Promise<SctpSendResult>((resolve, reject) => {
      this.enqueueMessage(
        streamId,
        ppId,
        userData,
        options.expiry,
        options.maxRetransmits,
        options.ordered,
        resolve,
        false,
        reject,
      );
    });
  };

  /**
   * Queue a message and report its result through callbacks instead of a
   * Promise. The success callback runs in a microtask (as a resolved
   * `send()` promise's reaction does); `onError` receives a transmit error.
   * @internal
   */
  sendWithCallback = (
    streamId: number,
    ppId: number,
    userData: Buffer,
    expiry: number | undefined,
    maxRetransmits: number | undefined,
    ordered: boolean | undefined,
    onResult: (result: SctpSendResult) => void,
    onError: (error: unknown) => void,
  ): void => {
    if (this.isStopped) {
      queueMicrotask(() => onResult(SctpSendResult.discarded));
      return;
    }
    this.enqueueMessage(
      streamId,
      ppId,
      userData,
      expiry,
      maxRetransmits,
      ordered,
      onResult,
      true,
      onError,
    );
  };

  /**
   * Checks and converts every argument before it changes any state: a call
   * that throws uses no TSN or stream sequence number and queues nothing.
   * Test: tests/pbt/sendInput/sendInputProperty.test.ts "a sent message arrives byte for byte, a rejected one changes nothing"
   */
  private enqueueMessage(
    streamIdInput: number,
    ppId: number,
    message: Buffer,
    expiryInput: number | undefined,
    maxRetransmitsInput: number | undefined,
    ordered: boolean | undefined,
    resolve: (result: SctpSendResult) => void,
    deferred: boolean,
    onTransmitError: (error: unknown) => void,
  ) {
    const userData = toPayload(message);
    const streamId = toWireUint(streamIdInput, UINT16_MAX);
    if (streamId === undefined) {
      throw new RangeError("streamId must be in the range 0-65535");
    }
    const protocol = toWireUint(ppId, UINT32_MAX);
    if (protocol === undefined) {
      throw new RangeError("ppId must be in the range 0-4294967295");
    }
    // NaN never expires, as `undefined`; a timer must not be armed for it.
    let expiry = expiryInput == undefined ? undefined : Number(expiryInput);
    if (Number.isNaN(expiry)) expiry = undefined;
    const maxRetransmits =
      maxRetransmitsInput == undefined
        ? undefined
        : Number(maxRetransmitsInput);
    // Intended change: only after the checks (it was before them).
    if (userData.length === 0) {
      if (deferred) queueMicrotask(() => resolve(SctpSendResult.sent));
      else resolve(SctpSendResult.sent);
      return;
    }
    const enqueue = () =>
      this.enqueueChunks(
        streamId,
        protocol,
        userData,
        expiry,
        maxRetransmits,
        ordered,
        resolve,
        deferred,
      );
    if (this.reconfigRequest?.streams.includes(streamId)) {
      const waiter = { resolve, deferred };
      this.heldMessages.push({
        expiry,
        enqueue,
        settle: (result) => this.settleSendWaiter(waiter, result),
      });
      if (expiry !== undefined) this.armOutboundExpiry(expiry);
      return;
    }
    enqueue();
    // A send() rejects only when the transmit() it started fails (an
    // already-running one belongs to another send); await it otherwise.
    this.transmit(onTransmitError);
  }

  private enqueueChunks(
    streamId: number,
    protocol: number,
    userData: Buffer,
    expiry: number | undefined,
    maxRetransmits: number | undefined,
    ordered: boolean | undefined,
    resolve: (result: SctpSendResult) => void,
    deferred: boolean,
  ) {
    const streamSeqNum = ordered ? this.outboundStreamSeq[streamId] || 0 : 0;

    const fragments = Math.ceil(userData.length / this.maxPayloadSize);
    let pos = 0;
    let lastChunk: DataChunk | undefined;
    for (let fragment = 0; fragment < fragments; fragment++) {
      const chunk = new DataChunk(0, undefined);
      let flags = ordered ? 0 : SCTP_DATA_UNORDERED;
      if (fragment === 0) {
        flags |= SCTP_DATA_FIRST_FRAG;
      }
      if (fragment === fragments - 1) {
        flags |= SCTP_DATA_LAST_FRAG;
      }
      chunk.flags = flags;
      chunk.tsn = this.localTsn;
      chunk.streamId = streamId;
      chunk.streamSeqNum = streamSeqNum;
      chunk.protocol = protocol;
      chunk.userData =
        fragments === 1
          ? userData
          : userData.slice(pos, pos + this.maxPayloadSize);
      chunk.bookSize = dataChunkBookSize(chunk.userData.length);
      chunk.expiry = expiry;
      chunk.maxRetransmits = maxRetransmits;

      pos += this.maxPayloadSize;
      this.localTsn = tsnPlusOne(this.localTsn);
      this.outboundQueue.push(chunk);
      lastChunk = chunk;
    }
    if (expiry !== undefined) this.armOutboundExpiry(expiry);

    if (ordered) {
      this.outboundStreamSeq[streamId] = uint16Add(streamSeqNum, 1);
    }

    // Resolves once this call's last chunk is handed to the network (moved to
    // sentQueue), not when the whole outboundQueue drains, so N queued sends
    // do not wake N waiters on every transmit.
    // Test: tests/sendResult.test.ts "a send() resolves when its own message is handed over, not when a later message's transport send completes"
    this.sendWaiters.push({
      chunk: lastChunk!,
      resolve,
      deferred,
    });
  }

  /**
   * Settles one send() exactly once: a waiter already settled (out of order,
   * when its message expired in outboundQueue) is never settled again, so a
   * callback (sendWithCallback) cannot get a second result such as
   * `discarded` on close.
   * Test: tests/sendResult.test.ts "sendWithCallback: a message abandoned in the queue before close gets only abandoned, once"
   */
  private settleSendWaiter(
    waiter: {
      resolve: (result: SctpSendResult) => void;
      done?: boolean;
      deferred?: boolean;
    },
    result: SctpSendResult,
  ) {
    if (waiter.done) return;
    waiter.done = true;
    if (waiter.deferred) {
      queueMicrotask(() => waiter.resolve(result));
    } else {
      waiter.resolve(result);
    }
  }

  private resolveSendWaiters(sentChunk: DataChunk, result: SctpSendResult) {
    this.dropDoneSendWaiters();
    const head = this.sendWaiters.peek();
    if (head?.chunk === sentChunk) {
      this.settleSendWaiter(this.sendWaiters.shift()!, result);
      this.dropDoneSendWaiters();
    } else if (head && sentChunk.flags & SCTP_DATA_LAST_FRAG) {
      // Messages leave outboundQueue in queue order, so this is not expected;
      // settling out of order still never loses a send()'s completion.
      this.resolveSendWaiterOutOfOrder(sentChunk, result);
    }
  }

  private dropDoneSendWaiters() {
    while (this.sendWaiters.peek()?.done) this.sendWaiters.shift();
  }

  /** Resolves the send() of a message ahead of earlier ones (O(n), not expected). */
  private resolveSendWaiterOutOfOrder(
    chunk: DataChunk,
    result: SctpSendResult,
  ) {
    for (const waiter of this.sendWaiters) {
      if (waiter.chunk === chunk && !waiter.done) {
        this.settleSendWaiter(waiter, result);
        return;
      }
    }
  }

  /** Settles every pending send() so no caller is left waiting after close. */
  private releaseSendWaiters() {
    const waiters = this.sendWaiters;
    this.sendWaiters = new FifoQueue();
    for (const waiter of waiters) {
      // A waiter settled out of order (done) keeps its result.
      if (!waiter.done) this.settleSendWaiter(waiter, SctpSendResult.discarded);
    }
    const held = this.heldMessages;
    this.heldMessages = [];
    for (const message of held) message.settle(SctpSendResult.discarded);
  }

  /** Whether transmitOnce() has a chunk or control packet to send. */
  private hasPendingTransmission() {
    if (
      this.associationState === SCTP_STATE.COOKIE_WAIT ||
      this.associationState === SCTP_STATE.COOKIE_ECHOED
    ) {
      return false;
    }
    return (
      this.outboundQueue.length > 0 ||
      this.retransmitCount > 0 ||
      this.cookieAckPending ||
      this.reconfigRequestWanted ||
      !!(
        this.forwardTsnChunk &&
        this.forwardTsnPending &&
        this.remotePartialReliability
      )
    );
  }

  private transmitIfNeeded(): void | Promise<void> {
    if (!this.hasPendingTransmission()) {
      if (
        this.associationState !== SCTP_STATE.COOKIE_WAIT &&
        this.associationState !== SCTP_STATE.COOKIE_ECHOED
      ) {
        this.outboundExpiryCancelIfIdle();
        this.flush.execute();
      }
      return;
    }
    return this.transmit();
  }

  private transmit(
    onTransmitError?: (error: unknown) => void,
  ): void | Promise<void> {
    if (this.isStopped) return;
    if (this.transmitting || this.transmitHeld) {
      this.transmitRequested = true;
      return;
    }

    this.transmitting = true;
    return this.runTransmit(onTransmitError);
  }

  private async runTransmit(onTransmitError?: (error: unknown) => void) {
    let failed = false;
    let failure: unknown;
    try {
      do {
        this.transmitRequested = false;
        // Assume an asynchronous send until transmitOnce proves it returned
        // synchronously (an overridden transmitOnce may await without marking).
        this.transmitSuspended = true;
        this.transmitSyncFailed = false;
        const step = this.transmitOnce();
        if (this.transmitSuspended) {
          await step;
        } else if (this.transmitSyncFailed) {
          // The rejected promise is replaced by the synchronous error below.
          void step.catch(() => {});
          throw this.transmitSyncError;
        }
      } while (this.transmitRequested);
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      this.transmitting = false;
    }
    if (failed) {
      if (onTransmitError) onTransmitError(failure);
      else throw failure;
    }
  }

  /**
   * One transmission: the control chunks owed (COOKIE ACK, SACK, FORWARD-TSN,
   * a new RE-CONFIG request) and the DATA cwnd / rwnd allow, bundled into as
   * few packets as the MTU allows (RFC 9260 §6.10).
   *
   * Packets are built one at a time: the DATA of a packet (retransmissions
   * first, then new DATA, in the order the chunk-per-packet implementation
   * used) is chosen and committed (sentQueue, flightSize, sentCount, send()
   * results) right before that packet is handed to the transport, and the
   * next packet is chosen only after it. So the lifetime, abandoning and
   * retransmission state is checked against the state at each handoff (a
   * T3 expiry, SACK or close while a send was awaited applies to the next
   * packet), and DATA not yet handed over is never in flight or under T3.
   *
   * The control chunks go into the first packet as far as they fit in the
   * MTU next to each other (`selectControlChunks`); one that does not fit
   * stays owed and goes out first in the next round of transmit().
   * T3-rtx is started or restarted after the packet that carries the chunk
   * which asks for it.
   */
  private async transmitOnce() {
    try {
      this.transmitSuspended = false;
      if (this.isStopped) return;
      // RFC 9260 §5.1: nothing but the COOKIE ECHO packet goes out before the
      // COOKIE ACK (transmitCookieEcho), and nothing at all before the INIT ACK.
      // Repeated from src: no DATA while CLOSED, before the handshake.
      if (
        this.associationState === SCTP_STATE.CLOSED ||
        this.associationState === SCTP_STATE.COOKIE_WAIT ||
        this.associationState === SCTP_STATE.COOKIE_ECHOED
      ) {
        return;
      }

      // A SACK or a window update with nothing to send (the common case for an
      // acknowledgement-only peer) must not build packet objects.
      if (!this.hasPendingTransmission()) {
        this.outboundExpiryCancelIfIdle();
        this.flush.execute();
        return;
      }

      const capacity = this.mtu - SCTP_COMMON_HEADER_SIZE;
      const burstSize =
        this.fastRecoveryExit != undefined
          ? 2 * this.maxPayloadSize
          : 4 * this.maxPayloadSize;
      // The burst allowance is fixed when the transmission starts; a cwnd
      // lowered while a packet send is awaited (T3 expiry) applies at once.
      const burstLimit = this.flightSize + burstSize;
      // Set when expired data is abandoned here, so the FORWARD-TSN goes out.
      let abandoned = false;
      const scan: RetransmitScan = { earliestOpen: true };

      for (let first = true; ; first = false) {
        const cwnd = Math.min(burstLimit, this.cwnd);
        // One time for the whole packet: a lifetime that ran out between two
        // fragments would abandon the ones already in the packet.
        // Test: tests/sendClock.test.ts "a fragmented message is never sent with an empty payload (clock crosses after %i reads)"
        const now = Date.now();
        const fill: PacketFill = { chunks: [], used: 0 };
        const controls = first ? this.takeControlChunks(capacity) : undefined;
        if (controls) {
          fill.chunks = controls.chunks;
          fill.used = controls.used;
        }

        let taken = 0;
        if (this.retransmitCount > 0) {
          taken = this.takeRetransmissions(cwnd, fill, capacity, scan, now);
        }
        // Retransmissions go before any new DATA (RFC 9260 §6.1 C).
        if ((taken & (TAKE_BLOCKED | TAKE_FULL)) === 0) {
          taken |= this.takeNewData(cwnd, fill, capacity, now);
        }
        if ((taken & TAKE_ABANDONED) !== 0) abandoned = true;

        const chunks = fill.chunks;
        const removed = removeAbandoned(chunks);
        if (controls?.sackAt !== undefined) {
          // SACK last: built from the receive state right before the packet
          // goes out, and only bundled with something (RFC 9260 §6 "bundle it
          // with the outbound DATA chunk"); a lone SACK keeps its own
          // schedule. A control chunk left for the next round, or DATA that the
          // SACK's room pushed into the next packet, counts as something:
          // otherwise the same SACK would be in its way again and nothing
          // would ever be sent.
          // Test: tests/bundling.test.ts "SACK の分の空きがなく DATA が次のパケットに回るときは、SACK を先に送ってから DATA を送る"
          if (
            chunks.length > 1 ||
            controls.deferred ||
            (taken & TAKE_FULL) !== 0
          ) {
            this.takeSack();
          } else {
            chunks.splice(controls.sackAt, 1);
          }
        }
        if (chunks.length === 0) {
          if (removed) continue;
          break;
        }

        // Start the RE-CONFIG timer before awaiting the send: a response
        // can arrive while the send promise is pending, and cancelling it
        // must not be undone by a later start.
        if (controls?.reconfig) this.timerReconfigHandleStart();
        let sending: Promise<void>;
        try {
          sending =
            chunks.length === 1
              ? this.sendChunk(chunks[0])
              : this.sendPacket(chunks);
        } catch (err) {
          sending = Promise.reject(err);
        }
        // T3-rtx follows the handoff, not the completion of the send: DATA
        // handed to the transport is in flight even while its send is still
        // pending (a held lower-layer send must not leave it without T3).
        for (const chunk of chunks) {
          if (chunk === scan.earliest) {
            // RFC 9260 §6.3.2 R3: the earliest outstanding chunk was resent.
            this.timer3Restart();
            scan.earliest = undefined;
          } else if (
            // RFC 9260 §6.3.2 R1: any DATA sent (a retransmission too) starts
            // T3-rtx when it is not running.
            // Test: tests/sctp.test.ts "T3 満了後に先頭以外の DATA だけを再送しても T3 を起動する"
            (chunk instanceof DataChunk || chunk === controls?.forwardTsn) &&
            !this.timer3Handle
          ) {
            this.timer3Start();
          }
        }
        try {
          if (!isImmediateUdpSend(sending)) {
            this.transmitSuspended = true;
            await sending;
          }
        } catch (err) {
          log("send packet failed", (err as Error).message);
        }
        if (this.isStopped) return;

        // The next packet: more DATA than this one could hold, or DATA queued
        // (or marked for retransmission) while this one was being sent; the
        // same burst allowance still applies.
        if ((taken & TAKE_BLOCKED) !== 0) break;
        if (this.outboundQueue.length === 0 && this.retransmitCount === 0) {
          break;
        }
      }

      if (abandoned) {
        this.updateAdvancedPeerAckPoint();
        // Send the FORWARD-TSN in the next round of transmit().
        if (this.forwardTsnPending) this.transmitRequested = true;
      }
      this.outboundExpiryCancelIfIdle();
      this.flush.execute();
    } catch (error) {
      if (!this.transmitSuspended) {
        this.transmitSyncFailed = true;
        this.transmitSyncError = error;
      }
      throw error;
    }
  }

  /**
   * The control chunks owed now that go into the first packet of a
   * transmission, in packet order, committed (no longer owed) as they are
   * taken. One that does not fit next to the earlier ones stays owed and a
   * next round of transmit() is requested for it. The SACK's place is only
   * reserved (`sackAt`): transmitOnce() builds it once the packet's DATA is
   * known, or drops the reservation.
   */
  private takeControlChunks(capacity: number) {
    const cookie = this.cookieAckPending ? new CookieAckChunk() : undefined;
    const sackSize = this.pendingSackWireSize();
    // Never to a peer without PR-SCTP (RFC 3758 §3.3), e.g. one that stopped
    // announcing it on a restart after this FORWARD-TSN was built.
    const forwardTsn =
      this.forwardTsnChunk &&
      this.forwardTsnPending &&
      this.remotePartialReliability
        ? this.forwardTsnChunk
        : undefined;
    let reconfigPlan: ReconfigRequestPlan | undefined;
    if (this.reconfigRequestWanted) {
      reconfigPlan = this.planReconfigRequest();
      // No request may be made now (see planReconfigRequest).
      if (!reconfigPlan) this.reconfigRequestWanted = false;
    }
    if (!cookie && sackSize === 0 && !forwardTsn && !reconfigPlan) return;

    const selected = selectControlChunks(
      {
        cookie: cookie && bundleItem(cookie),
        // The shared SACK object takeSack() fills in.
        sack:
          sackSize > 0
            ? { type: SackChunk.type, size: sackSize, chunk: this.outboundSack }
            : undefined,
        forwardTsn: forwardTsn && bundleItem(forwardTsn),
        reconfig: reconfigPlan && bundleItem(reconfigPlan.chunk),
      },
      capacity,
    );
    const chunks: Chunk[] = [];
    let sackAt: number | undefined;
    let takenForwardTsn: Chunk | undefined;
    let takenReconfig: Chunk | undefined;
    for (const item of selected.chunks) {
      const chunk = item.chunk;
      if (chunk === cookie) {
        this.cookieAckPending = false;
      } else if (chunk === this.outboundSack) {
        sackAt = chunks.length;
      } else if (chunk === forwardTsn) {
        this.forwardTsnPending = false;
        takenForwardTsn = chunk;
      } else if (reconfigPlan && chunk === reconfigPlan.chunk) {
        this.reconfigRequestWanted = false;
        reconfigPlan.commit();
        takenReconfig = chunk;
      }
      chunks.push(chunk);
    }
    // A FORWARD-TSN or RE-CONFIG request that did not fit goes first in the
    // next round (a SACK left behind keeps its own schedule).
    // Test: tests/bundling.test.ts "制御チャンクの合計が MTU を超えるときは、収まらない分を次の周回に送り、どのパケットも MTU 以内に収める"
    const deferred = selected.deferred.some(
      (item) => item.chunk !== this.outboundSack,
    );
    if (deferred) this.transmitRequested = true;
    return {
      chunks,
      used: selected.used,
      sackAt,
      deferred,
      forwardTsn: takenForwardTsn,
      reconfig: takenReconfig,
    };
  }

  /**
   * Adds the chunks marked for retransmission to `fill`, in sentQueue order,
   * as far as cwnd and the packet's room allow, and commits each as resent.
   * Expired ones are abandoned instead. Returns a bitmask of
   * {@link TAKE_ABANDONED}, {@link TAKE_BLOCKED} (cwnd) and {@link TAKE_FULL}.
   */
  private takeRetransmissions(
    cwnd: number,
    fill: PacketFill,
    capacity: number,
    scan: RetransmitScan,
    now: number,
  ): number {
    let result = 0;
    for (const dataChunk of this.sentQueue) {
      if (dataChunk.retransmit && (dataChunk.acked || dataChunk.abandoned)) {
        // Acked or abandoned after being marked; nothing to resend.
        this.setRetransmitPending(dataChunk, false);
      }
      if (dataChunk.retransmit) {
        // The lifetime may have run out while the chunk waited for cwnd.
        if (
          this.isExpired(dataChunk, now) &&
          this.maybeAbandon(dataChunk, now)
        ) {
          result |= TAKE_ABANDONED;
          continue;
        }
        if (!this.fastRecoveryTransmit && this.flightSize >= cwnd) {
          result |= TAKE_BLOCKED;
          break;
        }
        const size = chunkWireSize(dataChunk);
        if (!fitsInPacket(fill.used, size, capacity)) {
          // The next packet; the Fast Retransmit allowance is kept for it.
          result |= TAKE_FULL;
          break;
        }
        this.fastRecoveryTransmit = false;
        this.flightSizeIncrease(dataChunk);

        dataChunk.misses = 0;
        this.setRetransmitPending(dataChunk, false);
        dataChunk.reneged = false;
        dataChunk.sentCount++;
        fill.chunks.push(dataChunk);
        fill.used += size;

        if (scan.earliestOpen) scan.earliest = dataChunk;
      }
      scan.earliestOpen = false;
      if (this.retransmitCount === 0) break;
    }
    return result;
  }

  /**
   * Moves the outbound DATA cwnd / rwnd allow and that fits in the packet
   * `fill` (up to `capacity` bytes) to sentQueue and `fill`, in queue order,
   * settling each message's send() as its last chunk is taken. Expired
   * messages at the head are abandoned unsent. Returns a bitmask of
   * {@link TAKE_ABANDONED}, {@link TAKE_BLOCKED} (cwnd / rwnd) and
   * {@link TAKE_FULL}.
   */
  private takeNewData(
    cwnd: number,
    fill: PacketFill,
    capacity: number,
    now: number,
  ): number {
    let result = 0;
    while (this.outboundQueue.length > 0) {
      const chunk = this.outboundQueue.peek()!;
      // A message that expired while waiting for cwnd/rwnd is never sent; its
      // TSNs are already assigned, so it is abandoned and skipped by FORWARD-TSN.
      // A message the expiry timer already abandoned in place goes the same way.
      if (chunk.abandoned || this.isExpired(chunk, now)) {
        this.outboundQueue.shift();
        this.sentQueue.push(chunk);
        // The expiry timer settled the send() of a chunk it abandoned.
        if (chunk.abandoned) this.dropDoneSendWaiters();
        else this.resolveSendWaiters(chunk, SctpSendResult.abandoned);
        this.abandonMessage(this.sentQueue.length - 1);
        result |= TAKE_ABANDONED;
        continue;
      }
      if (
        this.flightSize >= cwnd ||
        this.peerRwnd <= 0 ||
        (chunk.bookSize > this.peerRwnd && this.flightSize > 0)
      ) {
        result |= TAKE_BLOCKED;
        break;
      }
      const size = chunkWireSize(chunk);
      if (!fitsInPacket(fill.used, size, capacity)) {
        result |= TAKE_FULL;
        break;
      }
      this.outboundQueue.shift();

      this.sentQueue.push(chunk);
      // Settled right before the packet holding it is handed over (this runs
      // in the same synchronous step), in queue order like the waiters.
      this.resolveSendWaiters(chunk, SctpSendResult.sent);
      this.flightSizeIncrease(chunk);

      // # update counters
      chunk.sentCount++;
      chunk.sentTime = monotonicNow() / 1000;

      fill.chunks.push(chunk);
      fill.used += size;
    }
    return result;
  }

  /**
   * The COOKIE ECHO packet (RFC 9260 §5.1): COOKIE ECHO first, a SACK if one
   * is owed, then the queued DATA that fits in this one packet. A T1
   * retransmission resends the DATA of the first COOKIE ECHO (same TSNs),
   * counted as a retransmission. No other packet goes out until the COOKIE
   * ACK. Not serialized with transmit(): a send of the lower layer that stays
   * pending must hold back neither the T1 retransmission nor, after the
   * COOKIE ACK, the DATA.
   * Test: tests/receiveTurn.test.ts "T1 resends the COOKIE ECHO while the send of the first one is still pending"
   */
  private async transmitCookieEcho() {
    const echo = this.timer1Chunk;
    if (!(echo instanceof CookieEchoChunk)) return;

    const retransmission = this.cookieEchoData !== undefined;
    const echoSize = chunkWireSize(echo);
    const packetCapacity = this.mtu - SCTP_COMMON_HEADER_SIZE;
    const data: DataChunk[] = [];
    let abandoned = false;
    let sack: SackChunk | undefined;
    // One time for the whole packet, as in transmitOnce().
    const now = Date.now();
    if (!retransmission) {
      // Take the SACK before taking new DATA so the data capacity already
      // reserves room for it: every chunk taken (sentCount, flightSize) must
      // be in the one packet that is actually sent. A SACK that does not fit
      // next to the COOKIE ECHO waits for the COOKIE ACK (its delayed ACK
      // timer keeps running).
      if (echoSize + this.pendingSackWireSize() <= packetCapacity) {
        sack = this.takeSack();
      }
      const fill: PacketFill = {
        chunks: data,
        used: echoSize + (sack ? chunkWireSize(sack) : 0),
      };
      const cwnd = Math.min(
        this.flightSize + 4 * this.maxPayloadSize,
        this.cwnd,
      );
      abandoned =
        (this.takeNewData(cwnd, fill, packetCapacity, now) & TAKE_ABANDONED) !==
        0;
      removeAbandoned(data);
      this.cookieEchoData = [...data];
    } else {
      for (const chunk of this.cookieEchoData!) {
        if (chunk.acked || chunk.abandoned) continue;
        // The lifetime or retransmission limit may have run out meanwhile:
        // same rule as every other retransmission.
        if (this.maybeAbandon(chunk, now)) {
          abandoned = true;
          continue;
        }
        data.push(chunk);
      }
      removeAbandoned(data);
      // A SACK can wait for the COOKIE ACK when bundling it would push some
      // of the resent DATA out of this one packet.
      const dataSize = data.reduce(
        (sum, chunk) => sum + chunkWireSize(chunk),
        0,
      );
      if (echoSize + dataSize + this.pendingSackWireSize() <= packetCapacity) {
        sack = this.takeSack();
      }
    }

    const { packets } = bundleChunks({
      capacity: packetCapacity,
      control: bundleControl({ cookie: echo, sack }),
      data: data.map(bundleItem),
      firstPacketOnly: true,
    });
    const chunks = packets[0].map((item) => item.chunk);
    let resentData = false;
    if (retransmission) {
      // Count only the DATA that actually made it into the packet; the
      // capacity check above ensures all of it does.
      for (const item of packets[0]) {
        if (!(item.chunk instanceof DataChunk)) continue;
        const chunk = item.chunk;
        // A retransmission like any other: T3 may have taken it out of
        // flight and marked it meanwhile.
        this.flightSizeIncrease(chunk);
        chunk.misses = 0;
        this.setRetransmitPending(chunk, false);
        chunk.sentCount++;
        resentData = true;
      }
    }
    // Before the send is awaited: the COOKIE ACK may arrive meanwhile, and its
    // transmit() sends the FORWARD-TSN.
    if (abandoned) this.updateAdvancedPeerAckPoint();
    const sending = this.sendPacket(chunks);
    // T3-rtx follows the handoff, as in transmitOnce().
    if (resentData) {
      // Resent DATA restarts T3-rtx like any other retransmission (RFC 9260
      // §6.3.2 R3): T3 may have expired while COOKIE_ECHOED, and this resend
      // cleared the retransmit marks that would otherwise restart it.
      // Test: tests/bundling.test.ts "T3 が COOKIE_ECHOED 中に満了し T1 で DATA を再送しても、COOKIE ACK 後に T3 が動き、SACK がなければ再送する"
      this.timer3Restart();
    } else if (
      !this.timer3Handle &&
      chunks.some((chunk) => chunk instanceof DataChunk)
    ) {
      this.timer3Start();
    }
    try {
      if (!isImmediateUdpSend(sending)) await sending;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      log("send echo failed; T1 retransmits", err.message);
      // After COOKIE_ECHO the start is handed off, so this cancels nothing:
      // T1 keeps retransmitting (see timer1Expired).
      this.cancelStartIfPermissionRevoked(err);
    }
    if (this.isStopped) return;
    this.outboundExpiryCancelIfIdle();
    this.flush.execute();
  }

  /** Wire size of the SACK `takeSack()` would build from the current receive state. */
  private pendingSackWireSize(): number {
    if (!this.sackNeeded || this.lastReceivedTsn === undefined) return 0;
    let gaps = 0;
    if (this.sackMisOrdered.size > 0) {
      let gapNext: number | undefined;
      this.gapTsns().forEach((tsn) => {
        if (tsn !== gapNext) gaps++;
        gapNext = tsnPlusOne(tsn);
      });
    }
    return 16 + 4 * (gaps + this.sackDuplicates.length);
  }

  /**
   * Asks for a new Outgoing SSN Reset Request for the streams in
   * reconfigQueue. It goes into the first packet of the next transmission
   * (after COOKIE ACK / SACK / FORWARD-TSN, before DATA), as dcsctp bundles
   * it; the Re-configuration timer starts once that packet is sent. A request
   * asked for while a transmission runs goes in its next round.
   */
  async transmitReconfigRequest() {
    if (
      this.reconfigQueue.length > 0 &&
      this.associationState === SCTP_STATE.ESTABLISHED &&
      !this.reconfigRequest
    ) {
      this.reconfigRequestWanted = true;
      await this.transmit();
    }
  }

  /**
   * The RE-CONFIG chunk of a new request, built without recording it, and
   * `commit()` to record it as the outstanding request. transmitOnce() calls
   * both in the same synchronous step the packet is built in, so Sender's
   * Last Assigned TSN is the last TSN assigned when the request is sent
   * (RFC 6525 §4.1); a request that does not fit in the packet is not
   * committed and is built again for the next one. Undefined when no request
   * may be made now.
   */
  private planReconfigRequest(): ReconfigRequestPlan | undefined {
    if (
      this.reconfigQueue.length === 0 ||
      this.associationState !== SCTP_STATE.ESTABLISHED ||
      this.reconfigRequest
    ) {
      return;
    }
    // reconfigQueue is public: an ID that no stream can have is dropped here,
    // as the request could not be written and would fail every transmission.
    // Test: tests/bundling.test.ts "範囲外のストリーム ID がリセットのキューに入っても、DATA とほかのストリームのリセットは送られる"
    const uniqueStreams = [
      ...new Set(
        this.reconfigQueue
          .map((streamId) => toWireUint(streamId, UINT16_MAX))
          .filter((streamId) => streamId !== undefined),
      ),
    ];
    if (uniqueStreams.length === 0) {
      this.reconfigQueue = [];
      return;
    }
    const streams = uniqueStreams.slice(0, RECONFIG_MAX_STREAMS);
    const param = new OutgoingSSNResetRequestParam(
      this.reconfigRequestSeq,
      this.reconfigResponseSeq,
      tsnMinusOne(this.localTsn),
      streams,
    );
    return {
      chunk: reconfigChunkOf(param),
      commit: () => {
        this.reconfigQueue = uniqueStreams.slice(RECONFIG_MAX_STREAMS);
        this.reconfigRequestSeq = tsnPlusOne(this.reconfigRequestSeq);
        this.reconfigRequest = param;
        this.reconfigRequestInProgress = false;
        this.reconfigRequestDeferred = false;
        this.reconfigRequestDue = this.isResetBoundaryAcknowledged();
        this.reconfigEarlyAnswers = this.reconfigRequestDue ? 0 : 1;
        log("sendReconfigParam", param);
      },
    };
  }

  async sendReconfigParam(param: StreamParam) {
    log("sendReconfigParam", param);
    await this.sendChunk(reconfigChunkOf(param)).catch((err: Error) => {
      log("send reconfig failed", err.message);
    });
  }

  // https://github.com/pion/sctp/pull/44/files
  private async sendResetRequest(streamId: number) {
    log("sendResetRequest", streamId);
    const chunk = new DataChunk(0, undefined);
    chunk.streamId = streamId;
    this.outboundQueue.push(chunk);
    if (!this.timer3Handle) {
      await this.transmit();
    }
  }

  // flightSize always equals the bookSize sum of inFlight chunks in sentQueue,
  // so both helpers are idempotent per chunk.
  private flightSizeIncrease(chunk: DataChunk) {
    if (chunk.inFlight) return;
    chunk.inFlight = true;
    this.flightSize += chunk.bookSize;
  }

  /** No-op for chunks not counted in flightSize, so every exit path can call it. */
  private flightSizeDecrease(chunk: DataChunk) {
    if (!chunk.inFlight) return;
    chunk.inFlight = false;
    this.flightSize -= chunk.bookSize;
  }

  private setRetransmitPending(chunk: DataChunk, pending: boolean) {
    if (chunk.retransmit === pending) return;
    chunk.retransmit = pending;
    this.retransmitCount += pending ? 1 : -1;
    // Nothing is left to resend (sent, acked before it was resent, or expired
    // while waiting for cwnd): the one-chunk Fast Retransmit allowance must
    // not outlive it and let a later retransmission exceed cwnd.
    // Test: tests/maxRetransmits.test.ts "a Fast Retransmit allowance whose chunk is acked before transmit does not outlive it"
    if (this.retransmitCount === 0) this.fastRecoveryTransmit = false;
  }

  // # timers

  /**t1 is wait for initAck or cookieAck */
  private timer1Start(chunk: Chunk) {
    if (this.timer1Handle) throw new Error();
    this.timer1Chunk = chunk;
    this.timer1Failures = 0;
    this.timer1Handle = setTimeout(this.timer1Expired, this.rto * 1000);
  }

  private timer1Expired = () => {
    if (this.isStopped) return;
    this.timer1Failures++;
    this.timer1Handle = undefined;
    if (this.timer1Failures > SCTP_MAX_INIT_RETRANS) {
      this.setState(SCTP_STATE.CLOSED);
    } else {
      setImmediate(() => {
        if (this.isStopped) return;
        const chunk = this.timer1Chunk;
        // A response (or cancel) between the Timer1 expiry and this immediate
        // already ended the wait: do not send an already-cancelled chunk.
        if (!chunk) return;
        this.resendTimer1Chunk(chunk);
      });
      if (this.isStopped) return;
      this.timer1Handle = setTimeout(this.timer1Expired, this.rto * 1000);
    }
  };

  /** Resends the INIT, or the COOKIE ECHO, that T1 is running for. */
  private resendTimer1Chunk(chunk: Chunk) {
    if (
      chunk instanceof CookieEchoChunk &&
      this.associationState === SCTP_STATE.COOKIE_ECHOED
    ) {
      // Resent in a packet with the DATA bundled with the first one.
      this.transmitCookieEcho().catch((err: Error) => {
        log("send timer1 chunk failed", err.message);
      });
      return;
    }
    this.sendChunk(chunk).catch((error) => {
      const err = error instanceof Error ? error : new Error(String(error));
      log("send timer1 chunk failed", err.message);
      // After COOKIE_ECHO the peer may already be ESTABLISHED: keep T1
      // running (cancelStart refuses committed starts) so a later
      // retransmission or the max-retrans limit decides. Other send
      // failures are loss and T1 keeps retransmitting.
      this.cancelStartIfPermissionRevoked(err);
    });
  }

  private timer1Cancel() {
    if (this.timer1Handle) {
      clearTimeout(this.timer1Handle);
      this.timer1Handle = undefined;
      this.timer1Chunk = undefined;
    }
    this.cookieEchoData = undefined;
  }

  /**t2 is wait for shutdown */
  private t2Start(chunk: Chunk) {
    if (this.timer2Handle) throw new Error();
    this.timer2Chunk = chunk;
    this.timer2Failures = 0;
    this.timer2Handle = setTimeout(this.timer2Expired, this.rto * 1000);
  }

  private timer2Expired = () => {
    if (this.isStopped) return;
    this.timer2Failures++;
    this.timer2Handle = undefined;
    if (this.timer2Failures > SCTP_MAX_ASSOCIATION_RETRANS) {
      this.setState(SCTP_STATE.CLOSED);
    } else {
      setImmediate(() => {
        if (this.isStopped) return;
        this.sendChunk(this.timer2Chunk!).catch((err: Error) => {
          log("send timer2Chunk failed", err.message);
        });
      });
      if (this.isStopped) return;
      this.timer2Handle = setTimeout(this.timer2Expired, this.rto * 1000);
    }
  };

  private timer2Cancel() {
    if (this.timer2Handle) {
      clearTimeout(this.timer2Handle);
      this.timer2Handle = undefined;
      this.timer2Chunk = undefined;
    }
  }

  private createTimer3(delayMs: number) {
    let handle: any;
    handle = setTimeout(() => {
      // A parked (logically cancelled) timer that expired naturally does
      // nothing; a new send either reused it or created another handle.
      if (this.timer3Handle !== handle) {
        if (this.timer3Idle === handle) {
          this.timer3Idle = undefined;
          this.timer3IdleTimeoutMs = undefined;
        }
        return;
      }
      // The Timeout may have been scheduled for an earlier logical T3 expiry
      // (reused after a cancel); finish waiting for the current deadline.
      const remaining = this.timer3Deadline - monotonicNow();
      if (remaining > 0) {
        this.timer3Handle = this.createTimer3(remaining);
        return;
      }
      this.timer3Expired();
    }, delayMs);
    return handle;
  }

  private clearTimer3Idle() {
    if (this.timer3Idle) {
      clearTimeout(this.timer3Idle);
      this.timer3Idle = undefined;
      this.timer3IdleTimeoutMs = undefined;
    }
  }

  private armTimer3(timeoutMs: number) {
    this.timer3TimeoutMs = timeoutMs;
    this.timer3Deadline = monotonicNow() + timeoutMs;
    const idle = this.timer3Idle;
    if (idle && this.timer3IdleTimeoutMs === timeoutMs) {
      this.timer3Idle = undefined;
      this.timer3IdleTimeoutMs = undefined;
      this.timer3Handle = idle;
      return;
    }
    this.clearTimer3Idle();
    this.timer3Handle = this.createTimer3(timeoutMs);
  }

  /**
   * T3-rtx must run while DATA is in flight (RFC 9260 §6.3.2 R1). Called on
   * entering ESTABLISHED, where nothing else may start it for DATA sent with
   * the COOKIE ECHO.
   * Test: tests/bundling.test.ts "T3 が COOKIE_ECHOED 中に満了し T1 で DATA を再送しても、COOKIE ACK 後に T3 が動き、SACK がなければ再送する"
   */
  private ensureTimer3ForFlight() {
    if (this.isStopped || this.timer3Handle) return;
    if (this.flightSize > 0) this.timer3Start();
  }

  /**t3 is wait for data sack */
  private timer3Start() {
    if (this.isStopped) return;
    if (this.timer3Handle) throw new Error();
    // RFC 9260 T3-rtx runs on current RTO; rto is stored in seconds.
    this.armTimer3(this.rto * 1000);
  }

  private timer3Restart() {
    if (this.isStopped) return;
    // RFC 9260 requires restarting T3-rtx with current RTO (seconds -> JS ms).
    const timeoutMs = this.rto * 1000;
    if (this.timer3Handle && this.timer3TimeoutMs === timeoutMs) {
      // Re-arm logically without touching the Node Timeout; it fires no
      // later than the old deadline (<= the new one) and reschedules itself.
      this.timer3Deadline = monotonicNow() + timeoutMs;
      return;
    }
    if (this.timer3Handle) {
      clearTimeout(this.timer3Handle);
      this.timer3Handle = undefined;
      this.timer3TimeoutMs = undefined;
    }
    this.armTimer3(timeoutMs);
  }

  /**
   * Logically cancel T3 while keeping its Node Timeout parked for reuse by
   * the next chunk (high-rate traffic sends another packet before the RTO).
   */
  private timer3Park() {
    if (!this.timer3Handle) return;
    this.clearTimer3Idle();
    this.timer3Idle = this.timer3Handle;
    this.timer3IdleTimeoutMs = this.timer3TimeoutMs;
    this.timer3Handle = undefined;
    this.timer3TimeoutMs = undefined;
  }

  private timer3Expired = () => {
    if (this.isStopped) return;
    this.timer3Handle = undefined;
    this.timer3TimeoutMs = undefined;

    // # mark retransmit or abandoned chunks
    // RFC 9260 §6.3.3 (E3): only outstanding chunks; gap-acked ones are kept
    // for reneging but not retransmitted.
    this.sentQueue.forEach((chunk) => {
      if (chunk.acked || chunk.abandoned) return;
      // Resent by this timer: Fast Retransmit may resend it once more.
      chunk.fastRetransmitted = false;
      chunk.misses = 0;
      if (!this.maybeAbandon(chunk)) {
        this.setRetransmitPending(chunk, true);
      }
      this.flightSizeDecrease(chunk);
    });
    this.updateAdvancedPeerAckPoint();
    // An unacknowledged FORWARD-TSN may have been lost; resend it.
    if (this.forwardTsnChunk) {
      this.forwardTsnPending = true;
    }

    // # adjust congestion window
    this.fastRecoveryExit = undefined;
    this.partialBytesAcked = 0;

    this.ssthresh = Math.max(
      Math.floor(this.cwnd / 2),
      4 * this.maxPayloadSize,
    );
    this.cwnd = this.maxPayloadSize;
    this.slowStartAfterTimeout = true;

    // Lower-layer send failures are already caught per packet in
    // transmitOnce(); this catches an unexpected exception so it does not
    // become an unhandled rejection. The chunks stay in sentQueue marked for
    // retransmission, so T3 is armed again to retry them.
    // Test: tests/receiveListenerError.test.ts "a transmit failure after T3 expiry is not an unhandled rejection and T3 is armed again"
    const sending = this.transmit();
    if (sending) {
      sending.catch((err: unknown) => {
        log(
          "transmit on T3 expiry failed",
          err instanceof Error ? err.message : String(err),
        );
        if (!this.timer3Handle && this.sentQueue.length > 0) {
          this.timer3Start();
        }
      });
    }
  };

  /** Arms the outbound expiry timer for `expiry` unless an earlier one is armed. */
  private armOutboundExpiry(expiry: number) {
    if (this.isStopped) return;
    if (this.outboundExpiryHandle && this.outboundExpiryAt! <= expiry) return;
    this.outboundExpiryCancel();
    this.outboundExpiryAt = expiry;
    this.outboundExpiryHandle = setTimeout(
      this.outboundExpiryExpired,
      // setTimeout overflows above 2^31 - 1 ms; a later expiry re-arms on fire.
      Math.min(Math.max(0, expiry - Date.now()), 0x7fffffff),
    );
  }

  /**
   * Abandons every expired message still in outboundQueue, wherever it is.
   * Chunks stay in place so TSN order is kept: transmit() moves them to
   * sentQueue unsent when they reach the head, and FORWARD-TSN skips them.
   * Their send() resolves now, without waiting for earlier messages.
   */
  private outboundExpiryExpired = () => {
    this.outboundExpiryHandle = undefined;
    this.outboundExpiryAt = undefined;
    if (this.isStopped) return;
    // Without PR-SCTP on the peer nothing expires (see isExpired); re-arming
    // for an already passed expiry would only spin the timer.
    if (!this.remotePartialReliability) return;
    let nextExpiry: number | undefined;
    // One time for all: the fragments of a message are abandoned together.
    // Test: tests/sendClock.test.ts "the expiry timer abandons all queued fragments of a message or none, also when the wall clock steps back"
    const now = Date.now();
    for (const chunk of this.outboundQueue) {
      if (chunk.abandoned || chunk.expiry === undefined) continue;
      if (this.isExpired(chunk, now)) {
        this.markAbandoned(chunk);
      } else if (nextExpiry === undefined || chunk.expiry < nextExpiry) {
        nextExpiry = chunk.expiry;
      }
    }
    // One pass over the waiters: with thousands of expired messages, a search
    // per message would block the event loop.
    // Test: tests/receiveTurn.test.ts "moving messages the expiry timer already settled does not search the waiting sends again"
    for (const waiter of this.sendWaiters) {
      if (waiter.chunk.abandoned) {
        this.settleSendWaiter(waiter, SctpSendResult.abandoned);
      }
    }
    this.heldMessages = this.heldMessages.filter((message) => {
      const { expiry } = message;
      if (expiry === undefined) return true;
      if (expiry <= now) {
        message.settle(SctpSendResult.abandoned);
        return false;
      }
      nextExpiry = Math.min(nextExpiry ?? expiry, expiry);
      return true;
    });
    if (nextExpiry !== undefined) this.armOutboundExpiry(nextExpiry);
    const sending = this.transmit();
    if (sending) {
      sending.catch((err: Error) => {
        log("transmit on outbound expiry failed", err.message);
      });
    }
  };

  private outboundExpiryCancelIfIdle() {
    if (this.outboundQueue.length > 0 || this.heldMessages.length > 0) return;
    this.outboundExpiryCancel();
  }

  private outboundExpiryCancel() {
    if (this.outboundExpiryHandle) {
      clearTimeout(this.outboundExpiryHandle);
      this.outboundExpiryHandle = undefined;
    }
    this.outboundExpiryAt = undefined;
  }

  private timer3Cancel() {
    this.clearTimer3Idle();
    if (this.timer3Handle) {
      clearTimeout(this.timer3Handle);
      this.timer3Handle = undefined;
      this.timer3TimeoutMs = undefined;
    }
  }

  /**Re-configuration Timer */
  private timerReconfigHandleStart() {
    if (this.isStopped) return;
    if (this.timerReconfigHandle) return;
    // A completed request has no timer to run; never leave a stale one behind
    // that would bump the RTO or block the next request's timer.
    if (!this.reconfigRequest) return;
    log("timerReconfigHandleStart", { rto: this.rto });
    this.timerReconfigFailures = 0;
    this.timerReconfigHandle = setTimeout(
      this.timerReconfigHandleExpired,
      this.rto * 1000,
    );
  }

  private timerReconfigHandleExpired = async () => {
    if (this.isStopped) {
      this.timerReconfigHandle = undefined;
      return;
    }
    if (!this.reconfigRequest) {
      // The request completed while the timeout was pending.
      this.timerReconfigHandle = undefined;
      return;
    }
    // Repeated from src: what counts as a failure.
    if (this.reconfigRequestInProgress && !this.isResetBoundaryAcknowledged()) {
      this.timerReconfigFailures = 0;
    } else {
      this.timerReconfigFailures++;
    }
    this.reconfigRequestInProgress = false;
    // back off
    this.rto = Math.min(Math.ceil(this.rto * 1.5), SCTP_RTO_MAX);

    if (this.timerReconfigFailures > SCTP_MAX_ASSOCIATION_RETRANS) {
      log("timerReconfigFailures", this.timerReconfigFailures);
      this.setState(SCTP_STATE.CLOSED);

      this.timerReconfigHandle = undefined;
    } else if (this.reconfigRequest) {
      log("timerReconfigHandleExpired", this.timerReconfigFailures, this.rto);
      await this.sendReconfigRequest(this.reconfigRequest);
      if (this.isStopped) return;

      this.timerReconfigHandle = setTimeout(
        this.timerReconfigHandleExpired,
        this.rto * 1000,
      );
    }
  };

  private timerReconfigCancel() {
    if (this.timerReconfigHandle) {
      log("timerReconfigCancel");
      clearTimeout(this.timerReconfigHandle);
      this.timerReconfigHandle = undefined;
      // Reset failures counter when timer is successfully cancelled
      this.timerReconfigFailures = 0;
    }
  }

  private heartbeatStart() {
    if (
      this.timerHeartbeatHandle ||
      this.associationState !== SCTP_STATE.ESTABLISHED
    ) {
      return;
    }
    // RFC 9260 heartbeat timer is based on RTO + HB.interval for idle paths.
    this.timerHeartbeatHandle = setTimeout(
      this.timerHeartbeatExpired,
      (this.rto + this.heartbeatInterval) * 1000,
    );
  }

  private heartbeatRestart() {
    this.heartbeatCancel();
    this.heartbeatStart();
  }

  private heartbeatCancel() {
    if (this.timerHeartbeatHandle) {
      clearTimeout(this.timerHeartbeatHandle);
      this.timerHeartbeatHandle = undefined;
    }
  }

  private timerHeartbeatExpired = async () => {
    // Repeated from src: nothing but the ABORT once a stop began.
    if (this.isStopped) return;
    this.timerHeartbeatHandle = undefined;
    if (this.associationState !== SCTP_STATE.ESTABLISHED) return;

    if (this.flightSize === 0 && this.outboundQueue.length === 0) {
      const heartbeat = new HeartbeatChunk();
      const heartbeatTime = Buffer.allocUnsafe(4);
      heartbeatTime.writeUInt32BE(Math.floor(Date.now() / 1000), 0);
      heartbeat.params.push([1, heartbeatTime]);
      await this.sendChunk(heartbeat).catch((err: Error) => {
        log("send heartbeat failed", err.message);
      });
    }
    this.heartbeatStart();
  };

  setHeartbeatInterval(interval: number) {
    if (interval <= 0) {
      throw new Error("heartbeat interval must be > 0");
    }
    this.heartbeatInterval = interval;
    this.heartbeatRestart();
  }

  /** Drops the FORWARD-TSN once acknowledged; otherwise keeps T3 running to resend it. */
  private settleForwardTsn(sackedTsn: number) {
    if (!this.forwardTsnChunk) return;
    if (uint32Gte(sackedTsn, this.forwardTsnChunk.cumulativeTsn)) {
      this.forwardTsnChunk = undefined;
      this.forwardTsnPending = false;
      if (this.sentQueue.length === 0) this.timer3Park();
    } else if (!this.timer3Handle) {
      this.timer3Start();
    }
  }

  private updateAdvancedPeerAckPoint() {
    if (uint32Gt(this.lastSackedTsn, this.advancedPeerAckTsn)) {
      this.advancedPeerAckTsn = this.lastSackedTsn;
    }

    let done = 0;
    // Carry over streams of an unacknowledged FORWARD-TSN that this one replaces.
    let streams: { [key: number]: number } | undefined = this.forwardTsnChunk
      ? Object.fromEntries(this.forwardTsnChunk.streams)
      : undefined;
    // Repeated from src: the end at the boundary of an outstanding reset.
    const reset = this.reconfigRequest;
    if (reset && streams && this.isResetBoundaryAcknowledged()) {
      for (const streamId of reset.streams) delete streams[streamId];
    }
    while (this.sentQueue.length > 0 && this.sentQueue.peek()!.abandoned) {
      if (
        reset &&
        uint32Gt(this.sentQueue.peek()!.tsn, reset.lastTsn) &&
        reset.streams.some((streamId) => streams?.[streamId] !== undefined)
      ) {
        break;
      }
      const chunk = this.sentQueue.shift()!;
      this.flightSizeDecrease(chunk);
      this.advancedPeerAckTsn = chunk.tsn;
      done++;
      if (!(chunk.flags & SCTP_DATA_UNORDERED)) {
        streams ??= {};
        streams[chunk.streamId] = chunk.streamSeqNum;
      }
    }
    if (done) {
      this.forwardTsnPending = true;
      this.forwardTsnChunk = new ForwardTsnChunk(0, undefined);
      this.forwardTsnChunk.cumulativeTsn = this.advancedPeerAckTsn;
      this.forwardTsnChunk.streams = Object.entries(streams ?? {}).map(
        ([k, v]) => [Number(k), v],
      );
    }
  }

  private maybeAbandon(chunk: DataChunk, now = Date.now()): boolean {
    if (chunk.abandoned) return true;
    // The peer already holds an acked chunk (gap SACK); abandoning it would
    // make the FORWARD-TSN discard data the receiver could deliver.
    if (chunk.acked) return false;
    // Without PR-SCTP on the peer a message is never abandoned: a FORWARD-TSN
    // must not be sent (RFC 3758 §3.3), so the message is sent reliably.
    if (!this.remotePartialReliability) return false;
    const abandon =
      // maxRetransmits counts retransmissions after the first send, so 0 means
      // "never retransmit"; only undefined / null means fully reliable.
      (chunk.maxRetransmits != undefined &&
        chunk.maxRetransmits < chunk.sentCount) ||
      this.isExpired(chunk, now);
    if (!abandon) return false;

    const chunkPos = this.sentQueue.findIndex((v) => v === chunk);
    if (chunkPos < 0) return false;
    this.abandonMessage(chunkPos);
    return true;
  }

  /**
   * One miss indication for `chunk`; the third marks it for Fast Retransmit
   * (RFC 9260 §7.2.4). A chunk is fast-retransmitted once: the SACKs that
   * keep reporting it missing were mostly sent before its retransmission
   * arrived, so striking it again would resend it every 3 SACKs (a storm
   * under loss). A retransmission that is lost too is left to the T3-rtx
   * timer, which makes the chunk eligible again.
   */
  private strikeChunk(chunk: DataChunk) {
    // An abandoned chunk is never resent, so a miss report must not count as a
    // loss (it would halve cwnd again for nothing).
    if (chunk.abandoned || chunk.fastRetransmitted) return false;
    chunk.misses++;
    if (chunk.misses < 3) return false;
    chunk.misses = 0;
    chunk.fastRetransmitted = true;
    if (!this.maybeAbandon(chunk)) {
      this.setRetransmitPending(chunk, true);
    }
    chunk.acked = false;
    this.flightSizeDecrease(chunk);
    return true;
  }

  /** True when `chunk`'s lifetime ran out and PR-SCTP may abandon it (the peer announced PR-SCTP). */
  private isExpired(chunk: DataChunk, now = Date.now()) {
    return (
      this.remotePartialReliability &&
      chunk.expiry !== undefined &&
      chunk.expiry <= now
    );
  }

  /**
   * An abandoned chunk is never sent or retransmitted again, so its payload is
   * released; bookSize and the TSN / stream metadata FORWARD-TSN needs stay.
   */
  private markAbandoned(chunk: DataChunk) {
    if (!chunk.abandoned && (chunk.acked || chunk.reneged)) {
      this.renegingCandidateCount--;
    }
    chunk.abandoned = true;
    this.setRetransmitPending(chunk, false);
    chunk.userData = EMPTY_PAYLOAD;
  }

  /** Marks every fragment of the message at sentQueue[chunkPos] abandoned. */
  private abandonMessage(chunkPos: number) {
    // Abandon the whole message: walk back to its first fragment and forward
    // to its last fragment (RFC 3758 3.5 A3).
    for (let pos = chunkPos; pos >= 0; pos--) {
      const oChunk = this.sentQueue.at(pos)!;
      this.markAbandoned(oChunk);
      this.flightSizeDecrease(oChunk);
      if (oChunk.flags & SCTP_DATA_FIRST_FRAG) {
        break;
      }
    }

    let lastFragReached = false;
    for (let pos = chunkPos; pos < this.sentQueue.length; pos++) {
      const oChunk = this.sentQueue.at(pos)!;
      this.markAbandoned(oChunk);
      this.flightSizeDecrease(oChunk);
      if (oChunk.flags & SCTP_DATA_LAST_FRAG) {
        lastFragReached = true;
        break;
      }
    }

    // The remaining fragments may still be waiting in outboundQueue (cwnd/rwnd
    // limited). Sending them would leave the receiver with a headless message,
    // so move them to sentQueue as abandoned without transmitting; they are then
    // covered by the FORWARD-TSN like the rest of the message.
    while (!lastFragReached && this.outboundQueue.length > 0) {
      const oChunk = this.outboundQueue.shift()!;
      const settled = oChunk.abandoned;
      this.markAbandoned(oChunk);
      this.sentQueue.push(oChunk);
      if (settled) this.dropDoneSendWaiters();
      else this.resolveSendWaiters(oChunk, SctpSendResult.abandoned);
      if (oChunk.flags & SCTP_DATA_LAST_FRAG) {
        lastFragReached = true;
      }
    }
  }

  static getCapabilities() {
    return new RTCSctpCapabilities(65536);
  }

  setRemotePort(port: number) {
    this.remotePort = port;
  }

  async start(remotePort?: number) {
    if (!this.started) {
      this.started = true;
      // Keep "connected" when the peer's INIT already established it.
      if (this.associationState !== SCTP_STATE.ESTABLISHED) {
        this.setConnectionState("connecting");
      }

      if (remotePort) {
        this.setRemotePort(remotePort);
      }

      // The peer's INIT may already have established the association
      // before start(); a new INIT would reset it.
      if (!this.isServer && this.associationState === SCTP_STATE.CLOSED) {
        await this.init();
      }
    }
  }

  /** Repeated from src. */
  private get isBeforeHandshake() {
    return (
      this.associationState === SCTP_STATE.CLOSED ||
      this.associationState === SCTP_STATE.COOKIE_WAIT
    );
  }

  /** Waiting for INIT_ACK / COOKIE_ACK of our own INIT. */
  private get isInitiating() {
    return (
      this.associationState === SCTP_STATE.COOKIE_WAIT ||
      this.associationState === SCTP_STATE.COOKIE_ECHOED
    );
  }

  /**
   * @internal Passive side: send INIT ourselves when the peer's INIT never
   * came, e.g. when the peer also waits because it picks the SCTP initiator
   * by another rule. No-op once the peer's INIT arrived or the association
   * left CLOSED. A colliding INIT from the peer is answered as in RFC 9260
   * §5.2.1.
   * @returns whether an INIT was sent.
   */
  async startPassiveFallbackInit() {
    if (
      !this.isServer ||
      !this.started ||
      this.isStopped ||
      this.receivedInit ||
      this.associationState !== SCTP_STATE.CLOSED
    ) {
      return false;
    }
    log("passive side sends fallback INIT");
    await this.init();
    return true;
  }

  private async init() {
    const init = new InitChunk();
    init.initiateTag = this.localVerificationTag;
    init.advertisedRwnd = this.advertisedRwnd;
    init.outboundStreams = this._outboundStreamsCount;
    init.inboundStreams = this._inboundStreamsMax;
    init.initialTsn = this.initialTsn();
    this.setExtensions(init.params);
    log("send init", init);

    // # start T1 timer and enter COOKIE-WAIT state
    // Before handing INIT off, so an INIT_ACK that arrives while the send is
    // still pending is not dropped by the COOKIE_WAIT guard, and a failed
    // send is packet loss that T1 retransmits (or closes after max retries).
    this.timer1Start(init);
    this.setState(SCTP_STATE.COOKIE_WAIT);
    try {
      await this.sendChunk(init);
    } catch (error: any) {
      // The INIT_ACK may already have committed the start; then this is only
      // a late send error and T1 / the peer recover it.
      if (this.startHandedOff) return;
      // An ordinary send failure is packet loss: T1 is already running and
      // retransmits INIT (or closes the association after the max retries).
      if (!(error instanceof SCTPSendPermissionRevokedError)) {
        log("send init failed; T1 retransmits", error?.message);
        return;
      }
      // A revoked send permission cannot make progress. Surface it to the
      // owner and publish CLOSED so waiters cannot remain pending until an
      // unrelated timeout.
      this.setState(SCTP_STATE.CLOSED);
      throw error;
    }
  }

  /** Repeated from src: the first TSN ever until the association was up. */
  private initialTsn(): number {
    return this.wasEstablished ? this.localTsn : this.reconfigRequestSeq;
  }

  private setExtensions(params: [number, Buffer][]) {
    const extensions: number[] = [];
    if (this.localPartialReliability) {
      params.push([SCTP_PRSCTP_SUPPORTED, Buffer.from("")]);
      extensions.push(ForwardTsnChunk.type);
    }

    extensions.push(ReConfigChunk.type);
    params.push([SCTP_SUPPORTED_CHUNK_EXT, Buffer.from(extensions)]);
  }

  sendChunk(chunk: Chunk): Promise<void> {
    try {
      if (this.state === "closed") return Promise.resolve();
      if (this.remotePort === undefined) {
        return Promise.reject(new Error("invalid remote port"));
      }

      const packet = serializePacket(
        this.localPort,
        this.remotePort,
        // RFC 9260 §8.5.1: INIT is always sent with verification tag 0, also
        // when an INIT answered before start() taught us the peer's tag.
        chunk.type === InitChunk.type ? 0 : this.remoteVerificationTag,
        chunk,
      );
      const sending = this.transport.send(packet);
      return sending ?? Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** Sends `chunks` (no INIT among them) as one packet. */
  private sendPacket(chunks: readonly Chunk[]): Promise<void> {
    try {
      if (chunks.length === 1) return this.sendChunk(chunks[0]);
      if (this.state === "closed") return Promise.resolve();
      if (this.remotePort === undefined) {
        return Promise.reject(new Error("invalid remote port"));
      }
      const sending = this.transport.send(
        serializePacket(
          this.localPort,
          this.remotePort,
          this.remoteVerificationTag,
          chunks,
        ),
      );
      return sending ?? Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  setState(state: SCTP_STATE) {
    if (state != this.associationState) {
      this.associationState = state;
    }
    if (state === SCTP_STATE.ESTABLISHED) {
      this.wasEstablished = true;
      this.isStopping = false;
      this.isClosed = false;
      this.setConnectionState("connected");
      this.heartbeatStart();
      // Repeated from src: a reset asked before the handshake ended.
      if (this.reconfigQueue.length > 0 && !this.reconfigRequest) {
        this.reconfigRequestWanted = true;
      }
    } else if (state === SCTP_STATE.CLOSED) {
      this.isClosed = true;
      this.timer1Cancel();
      this.timer2Cancel();
      this.timer3Cancel();
      this.timerReconfigCancel();
      this.heartbeatCancel();
      this.outboundExpiryCancel();
      this.cancelSackAtTurnEnd();
      // Drop a deferred incoming stream reset and the DATA held for it.
      this.deferredReset = undefined;
      this.setConnectionState("closed");
      this.removeAllListeners();
      this.releaseSendWaiters();
    }
  }

  setConnectionState(state: SCTPConnectionState) {
    this.state = state;
    log("setConnectionState", state);
    this.stateChanged[state].execute();
  }

  async stop() {
    if (this.isStopped) {
      this.setState(SCTP_STATE.CLOSED);
      return;
    }
    this.isStopping = true;
    this.transport.onData = undefined;
    this.cancelSackAtTurnEnd();
    if (this.associationState !== SCTP_STATE.CLOSED) {
      await this.abort();
    }
    this.setState(SCTP_STATE.CLOSED);
    clearTimeout(this.timer1Handle);
    clearTimeout(this.timer2Handle);
    clearTimeout(this.timer3Handle);
    this.outboundExpiryCancel();
    clearTimeout(this.timerReconfigHandle);
    clearTimeout(this.timerHeartbeatHandle);
    this.cancelSackAtTurnEnd();
  }

  /** Cancel the start only when the send failed for a revoked permission. */
  private cancelStartIfPermissionRevoked(error: Error) {
    if (error instanceof SCTPSendPermissionRevokedError) {
      this.cancelStart(error);
    }
  }

  /**
   * Abort a pre-established association without waiting for T1. This is used
   * by early WebRTC paths when their permission or carrier generation is
   * revoked; an authenticated retry can then allocate a new SCTP instance.
   */
  cancelStart(error: Error = new SCTPStartCancelledError()): boolean {
    if (this.associationState === SCTP_STATE.ESTABLISHED) return false;
    // The peer may already be ESTABLISHED and will not send a new INIT.
    if (this.startHandedOff) return false;
    this._startCancellationError = error;
    this.isStopping = true;
    // Keep the carrier's receive slot callable.  A WebRTC DTLS transport can
    // still release fingerprint-gated application data after this association
    // is cancelled; assigning undefined here would make that delivery throw
    // before the authenticated retry installs its new SCTP handler.  The old
    // handler is harmless because handleData() drops packets while stopped.
    this.setState(SCTP_STATE.CLOSED);
    return true;
  }

  /**
   * @internal Retransmit the pending INIT / COOKIE_ECHO now instead of at the
   * next T1 expiry, e.g. after the carrier dropped an in-flight reply. The
   * COOKIE_ECHO goes with the DATA bundled with the first one, as at T1.
   * Test: tests/bundling.test.ts "retransmitStartNow resends the DATA bundled with the first COOKIE ECHO"
   */
  retransmitStartNow() {
    if (this.isStopped || !this.timer1Handle || !this.timer1Chunk) return;
    if (
      this.associationState !== SCTP_STATE.COOKIE_WAIT &&
      this.associationState !== SCTP_STATE.COOKIE_ECHOED
    ) {
      return;
    }
    clearTimeout(this.timer1Handle);
    this.timer1Handle = setTimeout(this.timer1Expired, this.rto * 1000);
    this.resendTimer1Chunk(this.timer1Chunk);
  }

  async abort() {
    const abort = new AbortChunk();
    await this.sendChunk(abort).catch((err: Error) => {
      log("send abort failed", err.message);
    });
  }

  private removeAllListeners() {
    Object.values(this.stateChanged).forEach((v) => v.allUnsubscribe());
  }
}

export class InboundStream {
  reassembly: DataChunk[] = [];
  streamSequenceNumber = 0; // SSN

  constructor() {}

  addChunk(chunk: DataChunk) {
    if (
      this.reassembly.length === 0 ||
      uint32Gt(chunk.tsn, this.reassembly[this.reassembly.length - 1].tsn)
    ) {
      this.reassembly.push(chunk);
      return;
    }

    for (const [i, v] of enumerate(this.reassembly)) {
      if (v.tsn === chunk.tsn) throw new Error("duplicate chunk in reassembly");

      if (uint32Gt(v.tsn, chunk.tsn)) {
        this.reassembly.splice(i, 0, chunk);
        break;
      }
    }
  }

  *popMessages(): Generator<[number, number, Buffer]> {
    let pos = 0;
    let startPos: number | undefined;
    let expectedTsn: number;
    let ordered: boolean | undefined;
    while (pos < this.reassembly.length) {
      const chunk = this.reassembly[pos];
      if (startPos === undefined) {
        ordered = !(chunk.flags & SCTP_DATA_UNORDERED);
        if (!(chunk.flags & SCTP_DATA_FIRST_FRAG)) {
          if (ordered) {
            break;
          } else {
            pos++;
            continue;
          }
        }
        if (
          ordered &&
          uint16Gt(chunk.streamSeqNum, this.streamSequenceNumber)
        ) {
          break;
        }
        expectedTsn = chunk.tsn;
        startPos = pos;
      } else if (chunk.tsn !== expectedTsn!) {
        if (ordered!) {
          break;
        } else {
          // The partial message is broken; this chunk may start the next one.
          startPos = undefined;
          continue;
        }
      }

      if (chunk.flags & SCTP_DATA_LAST_FRAG) {
        const end = pos + 1;
        let userData: Buffer;
        if (end - startPos === 1) {
          // Single-fragment message: a copy, as Buffer.concat made before. The
          // received slice shares its ArrayBuffer with the whole packet (the
          // DATA chunks of other messages, still to be delivered or
          // reassembled), and the application owns what it receives: it may
          // transfer (detach) its ArrayBuffer, e.g. postMessage(msg, [msg.buffer]).
          userData = ownedPayload(chunk.userData);
        } else {
          const parts: Buffer[] = [];
          for (let i = startPos; i < end; i++) {
            parts.push(this.reassembly[i].userData);
          }
          userData = Buffer.concat(parts);
        }

        this.reassembly.splice(startPos, end - startPos);
        if (ordered && chunk.streamSeqNum === this.streamSequenceNumber) {
          this.streamSequenceNumber = uint16Add(this.streamSequenceNumber, 1);
        }
        // The next message starts at the removed one's position and need not
        // be TSN-contiguous with it, so restart the search there.
        pos = startPos;
        startPos = undefined;
        yield [chunk.streamId, chunk.protocol, userData];
        continue;
      } else {
        pos++;
      }
      expectedTsn = tsnPlusOne(expectedTsn);
    }
  }

  /**
   * Applies a FORWARD-TSN entry (RFC 3758 3.6): ordered messages with SSN up to
   * `ssn` are no longer waited for. Complete ones are returned for delivery in
   * order, incomplete ones are dropped, and the expected SSN moves past `ssn`
   * (never backwards, so a stale/duplicated entry is harmless).
   */
  forwardSequenceNumber(ssn: number) {
    const messages: [number, number, Buffer][] = [];
    let prunedSize = 0;
    let fragments: DataChunk[] = [];
    const dropFragments = () => {
      for (const c of fragments) prunedSize += c.userData.length;
      fragments = [];
    };

    this.reassembly = this.reassembly.filter((chunk) => {
      if (
        chunk.flags & SCTP_DATA_UNORDERED ||
        uint16Gt(chunk.streamSeqNum, ssn)
      ) {
        return true;
      }
      const prev = fragments[fragments.length - 1];
      if (chunk.flags & SCTP_DATA_FIRST_FRAG) {
        dropFragments();
      } else if (
        !prev ||
        chunk.tsn !== tsnPlusOne(prev.tsn) ||
        chunk.streamSeqNum !== prev.streamSeqNum
      ) {
        dropFragments();
        prunedSize += chunk.userData.length;
        return false;
      }
      fragments.push(chunk);
      if (chunk.flags & SCTP_DATA_LAST_FRAG) {
        messages.push([
          chunk.streamId,
          chunk.protocol,
          Buffer.concat(fragments.map((c) => c.userData)),
        ]);
        fragments = [];
      }
      return false;
    });
    dropFragments();

    const nextSsn = uint16Add(ssn, 1);
    if (uint16Gt(nextSsn, this.streamSequenceNumber)) {
      this.streamSequenceNumber = nextSsn;
    }
    return { messages, prunedSize };
  }

  /** Removes unordered chunks with TSN up to `tsn`. */
  pruneUnorderedChunks(tsn: number) {
    let size = 0;
    this.reassembly = this.reassembly.filter((chunk) => {
      if (chunk.flags & SCTP_DATA_UNORDERED && uint32Gte(tsn, chunk.tsn)) {
        size += chunk.userData.length;
        return false;
      }
      return true;
    });
    return size;
  }

  pruneChunks(tsn: number) {
    // """
    // Prune chunks up to the given TSN.
    // """

    let pos = -1,
      size = 0;

    for (const [i, chunk] of this.reassembly.entries()) {
      if (uint32Gte(tsn, chunk.tsn)) {
        pos = i;
        size += chunk.userData.length;
      } else {
        break;
      }
    }

    this.reassembly = this.reassembly.slice(pos + 1);
    return size;
  }
}

export class RTCSctpCapabilities {
  public maxMessageSize: number;

  constructor(maxMessageSize: number) {
    this.maxMessageSize = maxMessageSize;
  }
}

function tsnMinusOne(a: number) {
  return (a - 1 + SCTP_TSN_MODULO) % SCTP_TSN_MODULO;
}

/** Serial-number distance from `base` to `tsn` (RFC 1982), 0..2^32-1. */
function tsnDistance(base: number, tsn: number) {
  return (tsn - base + SCTP_TSN_MODULO) % SCTP_TSN_MODULO;
}

/** Sorts TSNs in serial-number order after `base`, so the order holds across a wrap. */
function sortTsns(tsns: Iterable<number>, base: number) {
  return [...tsns].sort((a, b) => tsnDistance(base, a) - tsnDistance(base, b));
}

function tsnPlusOne(a: number) {
  return (a + 1) % SCTP_TSN_MODULO;
}

/** A chunk with what `bundleChunks` needs of it. */
type BundleItem = { type: number; size: number; chunk: Chunk };

/** Length of `chunk` on the wire, padding included. */
function chunkWireSize(chunk: Chunk): number {
  return chunk instanceof DataChunk
    ? dataChunkBookSize(chunk.userData.length)
    : chunk.byteLength;
}

function bundleItem(chunk: Chunk): BundleItem {
  return { type: chunk.type, size: chunkWireSize(chunk), chunk };
}

function bundleControl(control: {
  cookie?: Chunk;
  sack?: Chunk;
  forwardTsn?: Chunk;
  reconfig?: Chunk;
}) {
  return {
    cookie: control.cookie && bundleItem(control.cookie),
    sack: control.sack && bundleItem(control.sack),
    forwardTsn: control.forwardTsn && bundleItem(control.forwardTsn),
    reconfig: control.reconfig && bundleItem(control.reconfig),
  };
}

function reconfigChunkOf(param: StreamParam) {
  const chunk = new ReconfigChunk();
  chunk.params.push([param.type, param.bytes]);
  return chunk;
}
