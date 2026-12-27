// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * The SCTP association as a state machine: every protocol decision of werift's
 * SCTP is here, shared by the JavaScript `SCTP` (`socket.ts`) and the native
 * library (`native/slices/sctp.mts`). A host feeds it packets, sends, the time
 * and send failures, and takes out events, packets and the next deadline.
 */

import { createHmac, randomBytes } from "crypto";

import { bundleChunks, fitsInPacket, selectControlChunks } from "./bundle";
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
import { SCTP_STATE } from "./const";
import {
  FifoQueue,
  random32,
  uint16Add,
  uint16Gt,
  uint32Gt,
  uint32Gte,
} from "./imports/commonSansIo";
import {
  OutgoingSSNResetRequestParam,
  ReconfigResponseParam,
  type ReconfigResult,
  reconfigResult,
  StreamAddOutgoingParam,
  type StreamParam,
} from "./param";

/** What a processed chunk means for the rest of its packet. */
const CHUNK_DONE = 0;
/** The host runs its microtasks before the next chunk (see `resumeReceive`). */
const CHUNK_YIELD = 1;
/** The rest of the packet is discarded. */
const CHUNK_DISCARD = 2;

/** A received packet whose next chunks wait for `resumeReceive()`. */
export interface PartlyReceivedPacket {
  readonly chunks: Chunk[];
  /** Index of the first chunk not processed yet. */
  next: number;
  /** A chunk refused the rest of the packet. */
  discarded: boolean;
  /** The pause before a deferred reset is over. */
  resetTurn: boolean;
}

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

/** What a host may give a {@link SctpAssociation}. */
export interface SctpAssociationOptions extends SCTPOptions {
  port?: number;
  isServer?: boolean;
  /**
   * Wall clock in milliseconds since the epoch, for `expiry` and the state
   * cookie. Default: `Date.now()`.
   */
  now?: () => number;
  /**
   * Monotonic clock in milliseconds, for the timers and RTT samples. It may
   * have any origin. Default: `performance.now()`.
   */
  monotonicNow?: () => number;
  /**
   * Called when an event or a packet is ready, also in the middle of an input.
   * A host that takes them out right there acts at the same moment as the
   * protocol does; one that polls after each input leaves this out. It must
   * not throw.
   */
  onOutput?: () => void;
  log?: SctpLog;
}

type SctpLog = (message: string, detail?: unknown, detail2?: unknown) => void;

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

export type SCTPConnectionState = "new" | "closed" | "connected" | "connecting";

/**
 * What an outgoing packet is for ({@link SctpAssociation.polledPacketKind}).
 * Only `transmission` packets wait for each other: the next one is built after
 * {@link SctpAssociation.packetSent}. The others go out whenever they are ready.
 * @internal
 */
export const SctpPacketKind = {
  transmission: 0,
  init: 1,
  initAck: 2,
  cookieEcho: 3,
  timer1: 4,
  timer2: 5,
  sack: 6,
  heartbeat: 7,
  heartbeatAck: 8,
  shutdownAck: 9,
  error: 10,
  reconfig: 11,
  abort: 12,
} as const;

function sendFailureText(kind: number): string {
  switch (kind) {
    case SctpPacketKind.init:
      return "send init failed; T1 retransmits";
    case SctpPacketKind.initAck:
      return "send initAck failed";
    case SctpPacketKind.cookieEcho:
      return "send echo failed; T1 retransmits";
    case SctpPacketKind.timer1:
      return "send timer1 chunk failed";
    case SctpPacketKind.timer2:
      return "send timer2Chunk failed";
    case SctpPacketKind.sack:
      return "send sack failed";
    case SctpPacketKind.heartbeat:
      return "send heartbeat failed";
    case SctpPacketKind.heartbeatAck:
      return "send heartbeat ack failed";
    case SctpPacketKind.shutdownAck:
      return "send shutdown ack failed";
    case SctpPacketKind.error:
      return "send errorChunk failed";
    case SctpPacketKind.reconfig:
      return "send reconfig failed";
    case SctpPacketKind.abort:
      return "send abort failed";
    default:
      return "send packet failed";
  }
}

/** A message handed to the application. */
export interface SctpMessageEvent {
  readonly type: "message";
  readonly streamId: number;
  readonly ppId: number;
  readonly data: Buffer;
}
export interface SctpStateEvent {
  readonly type: "state";
  readonly state: SCTPConnectionState;
}
/** See `SCTP.onReconfigStreams`. */
export interface SctpStreamsResetEvent {
  readonly type: "streamsReset";
  readonly streamIds: number[];
  readonly direction: "outgoing" | "incoming";
}
/** How the {@link SctpAssociation.send} that returned `id` ended; once each. */
export interface SctpSendResultEvent {
  readonly type: "sendResult";
  readonly id: number;
  readonly result: SctpSendResult;
}
/** `flush`: a transmission ended. `sackReceived`: a SACK was processed. */
export interface SctpSignalEvent {
  readonly type: "flush" | "sackReceived";
}
export type SctpEvent =
  | SctpMessageEvent
  | SctpStateEvent
  | SctpStreamsResetEvent
  | SctpSendResultEvent
  | SctpSignalEvent;

const FLUSH_EVENT: SctpSignalEvent = { type: "flush" };
const SACK_RECEIVED_EVENT: SctpSignalEvent = { type: "sackReceived" };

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
 * when the field cannot hold it: as `Buffer.writeUInt16BE` / `writeUInt32BE`
 * always wrote it, a fraction is truncated and NaN is 0. A value those would
 * throw on must never get into a chunk: it would fail the whole packet, and
 * with it the other chunks bundled there.
 * Test: tests/sendInput.test.ts "an out-of-range %s rejects and the messages around it are all delivered (%s)"
 * Test: tests/sendInput.test.ts "a %s that develop delivered is still delivered (%s)"
 */
function toWireUint(value: number, max: number): number | undefined {
  return value < 0 || value > max ? undefined : value >>> 0;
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

/** The packet buildTransmissionPacket() is filling: its chunks and their wire size. */
type PacketFill = { chunks: Chunk[]; used: number };

/**
 * RFC 9260 §6.3.2 R3 across the packets of one transmission: whether the
 * earliest outstanding chunk is still to be looked at, and the chunk resent
 * as it (T3-rtx restarts after its packet).
 */
type RetransmitScan = { earliestOpen: boolean; earliest?: DataChunk };

/** A new Outgoing SSN Reset Request, built but not yet recorded. */
type ReconfigRequestPlan = {
  chunk: ReconfigChunk;
  param: OutgoingSSNResetRequestParam;
  /** What stays in reconfigQueue once the request is recorded. */
  rest: number[];
};

/** A send() on a stream whose reset the peer has not answered yet. */
interface HeldMessage {
  readonly id: number;
  readonly streamId: number;
  readonly protocol: number;
  readonly userData: Buffer;
  readonly expiry: number | undefined;
  readonly maxRetransmits: number | undefined;
  readonly ordered: boolean;
}

/** A send() waiting for its last chunk to leave outboundQueue. */
interface SendWaiter {
  readonly chunk: DataChunk;
  readonly id: number;
  /** Settled out of order because its message expired in outboundQueue. */
  done: boolean;
}

/** An incoming reset that waits for DATA (RFC 6525 §5.2.2). */
interface DeferredReset {
  request: OutgoingSSNResetRequestParam;
  heldChunks: DataChunk[];
}

/** Timers in the order they run when they are due at the same time. */
const TIMER_NONE = 0;
const TIMER_T1 = 1;
const TIMER_T2 = 2;
const TIMER_RECONFIG = 3;
const TIMER_T3 = 4;
const TIMER_EXPIRY = 5;
const TIMER_HEARTBEAT = 6;

/**
 * How a `SCTP.send` call ended.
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

/**
 * One SCTP association (RFC 9260, 3758, 6525) without I/O.
 *
 * Inputs: {@link receive} / {@link resumeReceive}, {@link send},
 * {@link start}, {@link resetStreams}, {@link handleTimeout}, {@link close},
 * {@link packetSent} and {@link packetFailed}. Outputs: {@link pollEvent},
 * {@link pollPacket} and {@link nextTimeoutAt}.
 *
 * After an input a host
 *
 * 1. takes every event out (`pollEvent`) and acts on it,
 * 2. takes one packet out (`pollPacket`), hands it over and says so
 *    (`packetSent`),
 *
 * and repeats both until there is neither. A packet is built when it is taken
 * out, so what the application sends on an event still goes into it (DATA on
 * `connected` into the COOKIE ACK), and what happened while the last one was
 * on its way counts for the next.
 */
export class SctpAssociation {
  port: number;

  associationState: SCTP_STATE = SCTP_STATE.CLOSED;
  started = false;
  state: SCTPConnectionState = "new";
  isServer: boolean;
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
  private inboundStreams = new Map<number, InboundStream>();
  _inboundStreamsCount = 0;
  _inboundStreamsMax = MAX_STREAMS;
  private lastReceivedTsn?: number; // Transmission Sequence Number
  /** Reused chunk list of the synchronous per-packet parse. */
  private readonly receiveChunks: Chunk[] = [];
  /** Depth of synchronous handleData calls sharing this association. */
  private receiveChunksDepth = 0;
  /** A chunk processed since this was last cleared delivered a message. */
  private messageDelivered = false;
  /** The packet whose next chunks wait for the microtasks (`yieldPacket`, `resumeReceive`). */
  private yieldedPacket?: PartlyReceivedPacket;
  private sackDuplicates: number[] = [];
  /** Reused SACK for outbound acknowledgements (serialized synchronously). */
  private readonly outboundSack = new SackChunk(0, undefined);
  private sackMisOrdered = new Set<number>();
  private sackNeeded = false;
  private sackPacketCount = 0;
  private sackHasNewDataInPacket = false;
  private sackImmediate = false;
  /** A SACK is owed at the end of this event-loop turn (scheduleSack). */
  sackAtTurnEnd = false;
  /** Counts the times a SACK was scheduled, so a host can tell them apart. */
  sackTurn = 0;
  /**
   * While positive, no DATA packet shares its SACK with the next one. dcsctp
   * (Chrome) grows cwnd by at most one packet per SACK in slow start, however
   * much the SACK acknowledges, so fewer SACKs would slow its start down.
   * Only a SACK that would have been shared uses it up.
   */
  private packetSacksLeft = 0;
  /** When the last DATA packet came (monotonic clock). */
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
   * notice and it becomes private in v0.30.0. Use the value `SCTP.send`
   * resolves with ({@link SctpSendResult}) to know when a message left it, or
   * `RTCDataChannel.bufferedAmount` / `bufferedamountlow` in werift.
   */
  readonly outboundQueue = new FifoQueue<DataChunk>();
  /**
   * Pending send() calls in queue order, each waiting for its last chunk to
   * leave outboundQueue. Resolved head-first, so completion is O(1) per call.
   */
  private sendWaiters = new FifoQueue<SendWaiter>();
  /**
   * Messages for the streams of the outstanding `reconfigRequest`, in send()
   * order. They get their TSN and SSN when the peer performed the reset (RFC
   * 6525 §5.1.2): with the old SSNs it could never deliver them. Those of an
   * unordered message wait too, as the reset drops incomplete messages.
   * Test: tests/reconfig.test.ts "messages sent while a reset waits for its answer arrive after it, in order (%s)"
   */
  private heldMessages: HeldMessage[] = [];
  private outboundStreamSeq = new Map<number, number>();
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
  /** From transmit() until its last round ended. */
  private transmitting = false;
  /** transmit() was called while a transmission runs: do one more round. */
  private transmitRequested = false;
  // # the round of the transmission that runs (see nextTransmissionPacket)
  private roundActive = false;
  /** A round ended; its flush event may ask for another one. */
  private roundEnded = false;
  private roundFirstPacket = false;
  /** Expired data was abandoned in this round, so the FORWARD-TSN goes out. */
  private roundAbandoned = false;
  /** The takeNewData / takeRetransmissions bits of the last packet. */
  private roundTaken = 0;
  private roundBurstLimit = 0;
  /**
   * The wall clock for the packet being built, read when the first message
   * with a lifetime asks for it: most packets have none.
   */
  private packetTime?: number;
  /** When the new DATA of the packet being built was sent; T3 starts then too. */
  private packetSentAt?: number;
  private roundScan: RetransmitScan = { earliestOpen: true };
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
  /** The host holds the transmission a SACK allows (see holdSackTransmission). */
  private sackTransmissionHeld = false;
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
  /**
   * The peer has our outstanding reset request and answered it with In
   * progress (RFC 6525 §5.2.7), so the next expiry of the Re-configuration
   * timer is not a failure.
   */
  private reconfigRequestInProgress = false;
  /** The peer did not confirm yet that it performed the outstanding request. */
  private reconfigRequestDeferred = false;
  /**
   * The request was last sent when the peer had acknowledged all DATA up to
   * the boundary: nothing is left to wait for.
   */
  private reconfigRequestDue = false;
  /**
   * How many answers to the outstanding request may still come that the peer
   * gave before it had all DATA up to the boundary: the times the request was
   * sent before the peer acknowledged that DATA, less the answers received.
   */
  private reconfigEarlyAnswers = 0;
  /**
   * RFC 6525 §5.2.2 deferred reset: an incoming Outgoing SSN Reset Request whose
   * Sender's Last Assigned TSN has not been received yet. DATA for the reset
   * streams beyond lastTsn belongs to the new streams and is held until the reset.
   */
  private deferredReset?: DeferredReset;

  // rtt calculation
  private srtt?: number;
  private rttvar?: number;

  // timers: when each one is due on the monotonic clock, undefined when it
  // does not run
  private rto = SCTP_RTO_INITIAL;
  /**t1 is wait for initAck or cookieAck */
  private timer1At?: number;
  private timer1Chunk?: Chunk;
  private timer1Failures = 0;
  /**t2 is wait for shutdown */
  private timer2At?: number;
  private timer2Chunk?: Chunk;
  private timer2Failures = 0;
  /**t3 is wait for data sack */
  private timer3At?: number;
  /**
   * Due at the earliest expiry of a message in outboundQueue, so expired
   * messages are abandoned even if nothing else (SACK, window update, send)
   * runs transmit.
   */
  private outboundExpiryTimerAt?: number;
  /** That expiry, on the wall clock. */
  private outboundExpiryAt?: number;
  /**Re-configuration Timer */
  private timerReconfigAt?: number;
  private timerReconfigFailures = 0;
  private timerHeartbeatAt?: number;
  private heartbeatInterval = SCTP_HEARTBEAT_INTERVAL;

  // outputs
  // A host with `onOutput` takes each one out as it comes, so the oldest has a
  // field of its own: a queue that empties every time allocates every time.
  /** The oldest event; `events` has the ones after it. */
  private firstEvent?: SctpEvent;
  private readonly events = new FifoQueue<SctpEvent>();
  /** The oldest of the packets that wait for nothing, already serialized. */
  private firstDirectPacket?: DirectPacket;
  private readonly directPackets = new FifoQueue<DirectPacket>();
  /** A transmission packet was taken out and packetSent() did not follow yet. */
  private packetPending = false;
  /** pollPacket() builds a packet: its events wait for the host's next poll. */
  private polling = false;
  /** The `SctpPacketKind` of the packet pollPacket() returned last. */
  polledPacketKind: number = SctpPacketKind.transmission;
  /** The ID the next send() returns, and its `sendResult` event carries. */
  nextSendId = 1;

  private readonly wallClock?: () => number;
  private readonly monotonicClock?: () => number;
  private readonly onOutput?: () => void;
  private readonly log?: SctpLog;

  // etc
  private ssthresh?: number; // slow start threshold

  constructor(options: SctpAssociationOptions = {}) {
    this.port = options.port ?? 5000;
    this.isServer = options.isServer ?? true;
    this.wallClock = options.now;
    this.monotonicClock = options.monotonicNow;
    this.onOutput = options.onOutput;
    this.log = options.log;
    this.mtu = options.mtu ?? DEFAULT_SCTP_MTU;
    validateSctpMtu(this.mtu);
    this.maxPayloadSize = maxPayloadSizeForMtu(this.mtu);
    this.cwnd = 3 * this.maxPayloadSize;
    this.localPort = this.port;
  }

  /** Wall clock, only for the absolute lifetime of a message and the cookie. */
  private now(): number {
    return this.wallClock?.() ?? Date.now();
  }

  /**
   * Monotonic milliseconds for elapsed time (the timers, RTT samples). The
   * wall clock may jump backwards or forwards (time synchronization), which
   * would stall or rush retransmission; it is only used for the absolute
   * lifetime (`expiry`) of a message.
   * Test: tests/sctp.test.ts "T3 は壁時計が%s RTO どおりに満了して再送する (%s ms)"
   */
  monotonicNow(): number {
    return this.monotonicClock?.() ?? performance.now();
  }

  // # outputs

  private pushEvent(event: SctpEvent) {
    if (this.firstEvent === undefined) this.firstEvent = event;
    else this.events.push(event);
    this.wake();
  }

  /** Something may be ready to be taken out. */
  private wake() {
    if (!this.polling) this.onOutput?.();
  }

  /** Takes the oldest event out. */
  pollEvent(): SctpEvent | undefined {
    const first = this.firstEvent;
    if (first !== undefined) this.firstEvent = this.events.shift();
    return first;
  }

  /** Whether {@link pollEvent} has an event. */
  get hasEvent(): boolean {
    return this.firstEvent !== undefined;
  }

  /**
   * Whether {@link pollPacket} has something to do: a packet, or a
   * transmission to go on with, which may also only end.
   */
  get hasPacketWork(): boolean {
    return (
      this.firstDirectPacket !== undefined ||
      (this.transmitting && !this.packetPending)
    );
  }

  /**
   * Takes the next packet out; see `polledPacketKind` for what it is. A
   * transmission packet is built now, from the current state, and T3-rtx
   * starts with it: DATA handed over is in flight even while the lower layer
   * still holds it. Building one can also end sends and transmissions, so
   * events may be ready afterwards, also when there is no packet.
   */
  pollPacket(): Buffer | undefined {
    const direct = this.firstDirectPacket;
    if (direct !== undefined) {
      this.firstDirectPacket = this.directPackets.shift();
      this.polledPacketKind = direct.kind;
      return direct.data;
    }
    if (!this.transmitting || this.packetPending) return undefined;
    if (this.roundEnded && !this.transmitRequested) {
      // The poll after the last packet of a round, and nobody asked for
      // another round. Every send and every SACK ends with one.
      this.roundEnded = false;
      this.transmitting = false;
      return undefined;
    }
    this.polling = true;
    try {
      const packet = this.nextTransmissionPacket();
      if (packet) {
        this.polledPacketKind = SctpPacketKind.transmission;
        this.packetPending = true;
      }
      return packet;
    } catch (error) {
      // An unexpected exception ends this transmission. The chunks stay in
      // sentQueue, so T3 has to run to retry them.
      // Test: tests/receiveListenerError.test.ts "a transmit failure after T3 expiry is not an unhandled rejection and T3 is armed again"
      this.transmitting = false;
      this.roundActive = false;
      this.roundEnded = false;
      if (this.timer3At === undefined && this.sentQueue.length > 0) {
        this.timer3Start();
      }
      throw error;
    } finally {
      this.polling = false;
    }
  }

  /**
   * The transmission packet taken out was handed over (or lost): the next one
   * may be built. Nothing to call for the other kinds.
   */
  packetSent(): void {
    this.packetPending = false;
  }

  /**
   * A packet of `kind` could not be sent. That is packet loss, left to the
   * retransmission timers, except when the permission an association start
   * was sending under was revoked: only that cancels the start.
   * @returns whether the failure ended the start that sent an INIT.
   */
  packetFailed(kind: number, error: Error): boolean {
    const revoked = error instanceof SCTPSendPermissionRevokedError;
    if (kind === SctpPacketKind.init) {
      // The INIT_ACK may already have committed the start; then this is only
      // a late send error and T1 / the peer recover it.
      if (this.startHandedOff) return false;
      if (revoked) {
        // A revoked send permission cannot make progress. Publish CLOSED so
        // waiters cannot remain pending until an unrelated timeout.
        this.setState(SCTP_STATE.CLOSED);
        return true;
      }
    }
    this.log?.(sendFailureText(kind), error.message);
    if (
      revoked &&
      (kind === SctpPacketKind.initAck ||
        kind === SctpPacketKind.cookieEcho ||
        kind === SctpPacketKind.timer1)
    ) {
      // After COOKIE_ECHO / COOKIE_ACK the peer may already be ESTABLISHED:
      // cancelStart refuses, and T1 or the max-retrans limit decides.
      this.cancelStart(error);
    }
    return false;
  }

  /** `chunks` as a packet to the peer; undefined when it cannot be sent. */
  private serialize(
    chunks: readonly Chunk[],
    kind: number,
  ): Buffer | undefined {
    if (this.state === "closed") return undefined;
    const remotePort = this.remotePort;
    if (remotePort === undefined) {
      this.log?.(sendFailureText(kind), "invalid remote port");
      return undefined;
    }
    return serializePacket(
      this.localPort,
      remotePort,
      // RFC 9260 §8.5.1: INIT is always sent with verification tag 0, also
      // when an INIT answered before start() taught us the peer's tag.
      chunks[0].type === InitChunk.type ? 0 : this.remoteVerificationTag,
      chunks,
    );
  }

  /**
   * {@link serialize} for a packet the association sends itself. One that
   * cannot be written (a port outside 0..65535, say) is a lost packet: the
   * timers that call this have nobody to throw to, and a stop() has to get on.
   * Test: tests/associationTimers.test.ts "a port that cannot be written loses the packets and nothing throws (%s)"
   */
  private serializeOrDrop(
    chunks: readonly Chunk[],
    kind: number,
  ): Buffer | undefined {
    try {
      return this.serialize(chunks, kind);
    } catch (error) {
      this.log?.(sendFailureText(kind), (error as Error).message);
      return undefined;
    }
  }

  /** Queues `chunks` as one packet that waits for no other. */
  private sendDirect(chunks: readonly Chunk[], kind: number) {
    const data = this.serializeOrDrop(chunks, kind);
    if (!data) return;
    const packet: DirectPacket = { data, kind };
    if (this.firstDirectPacket === undefined) this.firstDirectPacket = packet;
    else this.directPackets.push(packet);
    this.wake();
  }

  /**
   * `chunk` alone in a packet, for a host that sends it itself; undefined on a
   * closed association.
   */
  serializeChunk(chunk: Chunk): Buffer | undefined {
    if (this.state !== "closed" && this.remotePort === undefined) {
      throw new Error("invalid remote port");
    }
    return this.serialize([chunk], SctpPacketKind.transmission);
  }

  // # time

  /**
   * When to call {@link handleTimeout}, on the monotonic clock; undefined when
   * nothing waits. A SACK owed at the end of the turn is due at once: call it
   * when the packets that are already there have been received.
   */
  get nextTimeoutAt(): number | undefined {
    if (this.sackAtTurnEnd) return this.lastDataAt;
    return this.nextTimerAt;
  }

  /** {@link nextTimeoutAt} without the SACK, for a host with event-loop turns. */
  get nextTimerAt(): number | undefined {
    // Nothing is due any more once a stop began: it only hands over its ABORT.
    // Test: tests/associationTimers.test.ts "no timer waits while the ABORT of a stop() is pending in the transport"
    if (this.isStopped) return undefined;
    // Asked after every operation, so without the loop of earliestTimer().
    let at = this.timerHeartbeatAt;
    const t3 = this.timer3At;
    if (t3 !== undefined && (at === undefined || t3 < at)) at = t3;
    const expiry = this.outboundExpiryTimerAt;
    if (expiry !== undefined && (at === undefined || expiry < at)) at = expiry;
    const reconfig = this.timerReconfigAt;
    if (reconfig !== undefined && (at === undefined || reconfig < at)) {
      at = reconfig;
    }
    const t1 = this.timer1At;
    if (t1 !== undefined && (at === undefined || t1 < at)) at = t1;
    const t2 = this.timer2At;
    if (t2 !== undefined && (at === undefined || t2 < at)) at = t2;
    return at;
  }

  private timerAt(timer: number): number | undefined {
    switch (timer) {
      case TIMER_T1:
        return this.timer1At;
      case TIMER_T2:
        return this.timer2At;
      case TIMER_T3:
        return this.timer3At;
      case TIMER_RECONFIG:
        return this.timerReconfigAt;
      case TIMER_EXPIRY:
        return this.outboundExpiryTimerAt;
      default:
        return this.timerHeartbeatAt;
    }
  }

  /** The timer due first, the lowest number among equals, without those in the bit set `skip`. */
  private earliestTimer(skip: number): number {
    let earliest = TIMER_NONE;
    let earliestAt = 0;
    for (let timer = TIMER_T1; timer <= TIMER_HEARTBEAT; timer++) {
      if ((skip & (1 << timer)) !== 0) continue;
      const at = this.timerAt(timer);
      if (at === undefined) continue;
      if (earliest === TIMER_NONE || at < earliestAt) {
        earliest = timer;
        earliestAt = at;
      }
    }
    return earliest;
  }

  /** Does what is due now: the SACK owed for the turn, then the timers. */
  handleTimeout(): void {
    this.handleTurnEnd();
    this.handleTimers();
  }

  /** Sends the SACK owed at the end of the turn. */
  handleTurnEnd(): void {
    if (!this.sackAtTurnEnd) return;
    this.sackAtTurnEnd = false;
    this.sendSack();
  }

  /**
   * Runs the timers that are due, the one due first first and in a fixed order
   * among equals (T1, T2, RE-CONFIG, T3, message expiry, heartbeat), each once.
   *
   * @param reached A time that has certainly come: a host timer set for it
   * fired, whatever fraction of a millisecond the clock still lacks.
   */
  handleTimers(reached?: number): void {
    const clock = this.monotonicNow();
    const now = reached !== undefined && reached > clock ? reached : clock;
    let done = 0;
    for (;;) {
      const timer = this.earliestTimer(done);
      if (timer === TIMER_NONE) return;
      const at = this.timerAt(timer);
      if (at === undefined || at > now) return;
      done |= 1 << timer;
      switch (timer) {
        case TIMER_T1:
          this.timer1Expired();
          break;
        case TIMER_T2:
          this.timer2Expired();
          break;
        case TIMER_T3:
          this.timer3Expired();
          break;
        case TIMER_RECONFIG:
          this.timerReconfigExpired();
          break;
        case TIMER_EXPIRY:
          this.outboundExpiryExpired();
          break;
        default:
          this.timerHeartbeatExpired();
          break;
      }
    }
  }

  get isStopped() {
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

  /**
   * Processes one received packet. Throws on a malformed one.
   *
   * Between two messages of a packet (and after a chunk that made this
   * endpoint answer) it stops and returns the packet, for the host to call
   * {@link resumeReceive} with it. A JavaScript host lets the microtasks run in
   * between, as they do when the chunks come in separate datagrams: code that
   * awaits one message (or `connected`) and only then subscribes for the next
   * one misses nothing.
   * Test: tests/receiveTurn.test.ts "a receiver that waits for one message at a time gets all of them (%i microtasks between)"
   */
  receive(data: Buffer): PartlyReceivedPacket | undefined {
    if (this.isStopped) return undefined;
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
          throw new Error("INIT is bundled with other chunks");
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
        return undefined;
      }

      this.finishYieldedPacket();
      if (this.isStopped) return undefined;
      this.sackHasNewDataInPacket = false;
      for (let i = 0; i < chunks.length; i++) {
        this.messageDelivered = false;
        const result = this.receiveChunk(chunks[i]);
        const last = i + 1 === chunks.length;
        if (result === CHUNK_DISCARD && !last) return undefined;
        if (
          (result === CHUNK_YIELD || this.messageDelivered) &&
          (!last || this.deferredReset)
        ) {
          // The reusable array is overwritten by the next datagram while the
          // rest of the packet waits.
          return this.yieldPacket({
            chunks: chunks.slice(),
            next: i + 1,
            discarded: false,
            resetTurn: last,
          });
        }
      }
      this.finishReceive();
      return undefined;
    } finally {
      this.receiveChunksDepth--;
    }
  }

  /** Goes on with a packet {@link receive} returned; the result is the same. */
  resumeReceive(
    packet: PartlyReceivedPacket,
  ): PartlyReceivedPacket | undefined {
    if (this.yieldedPacket === packet) this.yieldedPacket = undefined;
    if (packet.discarded) return undefined;
    if (packet.next < packet.chunks.length) {
      // As for a datagram that arrives after stop().
      // Test: tests/receiveTurn.test.ts "messages after the one whose handler stops the association are not delivered"
      if (this.isStopped) return undefined;
      this.receiveUntil(packet, true);
      if (packet.discarded) return undefined;
      if (packet.next < packet.chunks.length) return this.yieldPacket(packet);
    }
    if (this.deferredReset && !packet.resetTurn) {
      packet.resetTurn = true;
      return this.yieldPacket(packet);
    }
    this.finishReceive();
    return undefined;
  }

  private yieldPacket(packet: PartlyReceivedPacket): PartlyReceivedPacket {
    this.yieldedPacket = packet;
    return packet;
  }

  /**
   * Processes the next chunks of `packet`, with `untilDelivery` up to one that
   * delivers a message or makes this endpoint answer.
   */
  private receiveUntil(packet: PartlyReceivedPacket, untilDelivery: boolean) {
    this.messageDelivered = false;
    while (packet.next < packet.chunks.length && !this.isStopped) {
      // Advanced first: a chunk that throws is not processed again.
      const chunk = packet.chunks[packet.next++];
      const result = this.receiveChunk(chunk);
      if (result === CHUNK_DISCARD && packet.next < packet.chunks.length) {
        packet.discarded = true;
        return;
      }
      if (untilDelivery && (result === CHUNK_YIELD || this.messageDelivered)) {
        return;
      }
    }
  }

  /**
   * A packet handed over before the microtasks ran (several packets in one
   * TCP read) does not overtake the chunks left of a packet that waits for
   * resumeReceive(): they are processed now, without waiting any longer.
   * Test: tests/receiveTurn.test.ts "a packet handed over in the same tick does not overtake the rest of the previous one"
   */
  private finishYieldedPacket() {
    const packet = this.yieldedPacket;
    if (!packet) return;
    this.yieldedPacket = undefined;
    while (
      packet.next < packet.chunks.length &&
      !packet.discarded &&
      !this.isStopped
    ) {
      try {
        this.receiveUntil(packet, false);
      } catch (error) {
        // The packet handed over now has nothing to do with it.
        // Test: tests/receiveTurn.test.ts "a chunk that throws while a paused packet is finished costs neither the chunks behind it nor the next packet"
        this.log?.("receive packet failed", (error as Error).message);
      }
    }
  }

  /** After the last chunk of a packet. */
  private finishReceive() {
    // Messages of this packet are delivered by now, so the last message before
    // the reset boundary reaches the application before the reset does.
    this.maybePerformDeferredReset();
    this.scheduleSackAfterReceive();
  }

  private scheduleSackAfterReceive(): void {
    if (!this.sackNeeded) return;
    // RFC 9260 delayed ACK guidance is per packet ("every second packet").
    if (this.sackHasNewDataInPacket) {
      this.sackPacketCount++;
    }
    if (this.sackPacketCount >= 2) {
      this.sackImmediate = true;
    }
    this.scheduleSack();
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
  private scheduleSack(): void {
    if (this.isStopped) return;
    if (!this.sackNeeded) return;
    if (this.sackImmediate) {
      this.cancelSackAtTurnEnd();
      this.sendSack();
      return;
    }
    if (this.sackAtTurnEnd) return;
    this.sackAtTurnEnd = true;
    this.sackTurn++;
  }

  private cancelSackAtTurnEnd() {
    this.sackAtTurnEnd = false;
  }

  private sendSack(): void {
    if (this.isStopped) return;
    const sack = this.takeSack();
    if (sack) this.sendDirect([sack], SctpPacketKind.sack);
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
      let first = -1;
      let last = -1;
      for (const tsn of this.gapTsns()) {
        const pos = tsnDistance(this.lastReceivedTsn, tsn);
        if (first >= 0 && pos !== last + 1) sack.gaps.push([first, last]);
        if (first < 0 || pos !== last + 1) first = pos;
        last = pos;
      }
      if (first >= 0) sack.gaps.push([first, last]);
    }
    for (const tsn of this.sackDuplicates) sack.duplicates.push(tsn);

    if (this.sackDuplicates.length > 0) this.sackDuplicates = [];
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

  /** Returns one of the CHUNK_* results. */
  private receiveChunk(chunk: Chunk): number {
    switch (chunk.type) {
      case DataChunk.type:
        // RFC 9260 §8.4: DATA means nothing before the association has the
        // peer's TSN for good: an INIT ACK (COOKIE-WAIT), or a repeated INIT
        // (CLOSED), sets it anew, and a chunk kept from before failed in
        // reassembly when it came again. The peer retransmits it.
        // Test: tests/associationTimers.test.ts "DATA that arrives before the handshake fixed the peer's TSN is ignored (%s)"
        if (this.isBeforeHandshake) return CHUNK_DONE;
        this.receiveDataChunk(chunk as DataChunk);
        return CHUNK_DONE;
      case SackChunk.type:
        // What the SACK allowed to be sent may still be pending in the lower
        // layer; the next chunks do not wait for that.
        // Test: tests/receiveTurn.test.ts "DATA behind a SACK is delivered while the send that SACK allowed is still pending"
        return this.receiveSackChunk(chunk as SackChunk)
          ? CHUNK_YIELD
          : CHUNK_DONE;
      case ForwardTsnChunk.type:
        // As for DATA: there is no cumulative TSN to move yet.
        if (this.isBeforeHandshake) return CHUNK_DONE;
        this.receiveForwardTsnChunk(chunk as ForwardTsnChunk);
        return CHUNK_DONE;
      case AbortChunk.type:
        {
          const { params } = chunk as AbortChunk;
          this._peerAbortCauseCode = params.length > 0 ? params[0][0] : null;
        }
        this.setState(SCTP_STATE.CLOSED);
        return CHUNK_DONE;
      case ErrorChunk.type:
        // 3.3.10.  Operation Error (ERROR) (9)
        // An Operation Error is not considered fatal in and of itself, but may be
        // used with an ABORT chunk to report a fatal condition.  It has the
        // following parameters:
        this.log?.("ErrorChunk", (chunk as ErrorChunk).descriptions);
        return CHUNK_DONE;
      case ShutdownCompleteChunk.type:
        if (this.associationState != SCTP_STATE.SHUTDOWN_ACK_SENT)
          return CHUNK_DONE;
        this.timer2Cancel();
        this.setState(SCTP_STATE.CLOSED);
        return CHUNK_DONE;
      default:
        return this.receiveControlChunk(chunk) ? CHUNK_YIELD : CHUNK_DISCARD;
    }
  }

  /** Returns false when the rest of the packet is to be discarded. */
  private receiveControlChunk(chunk: Chunk): boolean {
    switch (chunk.type) {
      case InitChunk.type:
        {
          // RFC 9260 §5.2.1: an initiator that receives the peer's INIT in
          // COOKIE-WAIT / COOKIE-ECHOED (both sides sent INIT) answers it
          // with an INIT_ACK. A peer that picks the SCTP initiator by
          // another rule (an older werift used the ICE role, this one the
          // DTLS role) may also send INIT and ignore ours.
          if (!this.isServer && !this.isInitiating) return true;
          const init = chunk as InitChunk;
          this.receivedInit = true;

          this.log?.("receive init", init);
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
          const time = Math.floor(this.now() / 1000);
          const cookieTime = Buffer.allocUnsafe(4);
          cookieTime.writeUInt32BE(time, 0);
          const cookie = Buffer.concat([
            cookieTime,
            createHmac("sha1", this.hmacKey).update(cookieTime).digest(),
          ]);
          ack.params.push([SCTP_STATE_COOKIE, cookie]);
          this.log?.("send initAck", ack);
          // A failed send is packet loss unless the permission was revoked:
          // the peer's T1 retransmits INIT and a new INIT_ACK is sent then.
          this.sendDirect([ack], SctpPacketKind.initAck);
        }
        break;
      case InitAckChunk.type:
        {
          if (this.associationState != SCTP_STATE.COOKIE_WAIT) return true;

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
          this.transmitCookieEcho();
        }
        break;
      case HeartbeatChunk.type:
        {
          const ack = new HeartbeatAckChunk();
          ack.params = (chunk as HeartbeatChunk).params;
          this.sendDirect([ack], SctpPacketKind.heartbeatAck);
        }
        break;
      case ShutdownChunk.type:
        {
          this.timer2Cancel();
          this.setState(SCTP_STATE.SHUTDOWN_RECEIVED);
          const ack = new ShutdownAckChunk();
          this.sendDirect([ack], SctpPacketKind.shutdownAck);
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
            return false;
          }
          const data = chunk as CookieEchoChunk;
          const cookie = data.body!;
          const digest = createHmac("sha1", this.hmacKey)
            .update(cookie.subarray(0, 4))
            .digest();
          if (
            cookie.length != COOKIE_LENGTH ||
            Buffer.compare(cookie.subarray(4), digest) !== 0
          ) {
            this.log?.("x State cookie is invalid");
            return false;
          }
          const now = Math.floor(this.now() / 1000);
          const stamp = cookie.readUInt32BE(0);
          if (stamp < now - COOKIE_LIFETIME || stamp > now) {
            const error = new ErrorChunk(0, undefined);
            error.params.push([
              ErrorChunk.CODE.StaleCookieError,
              Buffer.alloc(8),
            ]);
            this.sendDirect([error], SctpPacketKind.error);
            return false;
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
            // COOKIE_ACK.
            this.transmitHeld = true;
            this.setState(SCTP_STATE.ESTABLISHED);
            this.transmitHeld = false;
            // DATA our own COOKIE_ECHO carried (an INIT collision) is still
            // in flight and needs T3-rtx, as after a COOKIE_ACK.
            this.ensureTimer3ForFlight();
          }
          this.transmit();
        }
        break;
      case CookieAckChunk.type:
        {
          if (this.associationState != SCTP_STATE.COOKIE_ECHOED) return true;
          this.timer1Cancel();
          this.setState(SCTP_STATE.ESTABLISHED);
          this.ensureTimer3ForFlight();
          // DATA held back while COOKIE_ECHOED (only the COOKIE ECHO packet
          // may be outstanding, RFC 9260 §5.1) goes out now.
          if (this.hasPendingTransmission()) {
            this.transmit();
          }
        }
        break;
      // extensions
      case ReconfigChunk.type:
        {
          if (this.associationState != SCTP_STATE.ESTABLISHED) return true;
          const reconfig = chunk as ReconfigChunk;
          for (const [type, body] of reconfig.params) {
            this.receiveReconfigParam(type, body);
          }
        }
        break;
    }
    return true;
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
        const extensions: number[] = [];
        for (let i = 0; i < v.length; i++) extensions.push(v[i]);
        this.remoteExtensions = extensions;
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
        if (nextExpiry === undefined || expiry < nextExpiry) {
          nextExpiry = expiry;
        }
      }
      if (nextExpiry !== undefined) this.armOutboundExpiry(nextExpiry);
    }
  }

  private receiveReconfigParam(type: number, body: Buffer) {
    switch (type) {
      case OutgoingSSNResetRequestParam.type:
        this.log?.("receiveReconfigParam", "OutgoingSSNResetRequestParam");
        this.receiveOutgoingSSNResetRequest(
          OutgoingSSNResetRequestParam.parse(body),
        );
        break;
      case ReconfigResponseParam.type:
        {
          this.log?.("receiveReconfigParam", "ReconfigResponseParam");
          const reset = ReconfigResponseParam.parse(body);
          const request = this.reconfigRequest;
          if (
            request === undefined ||
            reset.responseSequence !== request.requestSequence
          ) {
            break;
          }
          switch (reset.result) {
            case reconfigResult.ReconfigResultSuccessPerformed:
              this.completeOutgoingReset();
              break;
            case reconfigResult.SuccessNothingToDo:
              // dcsctp up to m104 answers every retransmission with it, also
              // while it still waits for DATA before the boundary.
              // Test: tests/reconfig.test.ts "a retransmitted reset answered with nothing to do completes (dcsctp m104)"
              if (this.isResetBoundaryAcknowledged()) {
                this.completeOutgoingReset();
              } else {
                this.reconfigRequestDeferredByPeer(request);
              }
              break;
            case reconfigResult.InProgress:
              // The peer deferred the reset (RFC 6525 §5.2.2). Keep the request so the
              // Re-configuration timer retransmits it.
              this.log?.("OutgoingSSNResetRequestParam in progress");
              this.reconfigRequestDeferredByPeer(request);
              break;
            default:
              this.log?.(
                "OutgoingSSNResetRequestParam failed",
                reconfigResultName(reset.result),
              );
              this.reconfigRequestInProgress = false;
              break;
          }
        }
        break;
      case StreamAddOutgoingParam.type:
        {
          this.log?.("receiveReconfigParam", "StreamAddOutgoingParam");
          const add = StreamAddOutgoingParam.parse(body);
          this._inboundStreamsCount += add.newStreams;
          this.reconfigResponseSeq = add.requestSequence;
          this.lastReconfigResult =
            reconfigResult.ReconfigResultSuccessPerformed;
          this.respondToReconfig(
            add.requestSequence,
            reconfigResult.ReconfigResultSuccessPerformed,
          );
        }
        break;
    }
  }

  private respondToReconfig(requestSequence: number, result: ReconfigResult) {
    this.sendReconfigParam(new ReconfigResponseParam(requestSequence, result));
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

  /** The peer acknowledged all DATA up to the boundary of our request. */
  private isResetBoundaryAcknowledged() {
    const request = this.reconfigRequest;
    return (
      request !== undefined && uint32Gte(this.lastSackedTsn, request.lastTsn)
    );
  }

  /** The peer answered In progress, or as if it was: it may wait for DATA. */
  private reconfigRequestDeferredByPeer(request: OutgoingSSNResetRequestParam) {
    const isEarly = this.reconfigEarlyAnswers > 0;
    if (isEarly) this.reconfigEarlyAnswers--;
    if (this.reconfigRequestDue) {
      if (isEarly) {
        // Maybe an answer from before the peer had the DATA, overtaken by the
        // SACK: the peer may have performed the reset since. Ask once more; it
        // counts down with every answer, also when some of them were lost.
        this.restartReconfigTimer(this.timerReconfigFailures);
        this.sendReconfigRequest(request);
      } else {
        this.renumberReconfigRequest(request);
      }
      return;
    }
    this.reconfigRequestInProgress = true;
    this.reconfigRequestDeferred = true;
    // The peer answered, so this is not a reachability failure. But when it
    // has all it could wait for, only the failures end the retransmissions.
    const failures = this.isResetBoundaryAcknowledged()
      ? this.timerReconfigFailures
      : 0;
    // RFC 6525 §5.2.7 H2: restart the timer for this request.
    this.restartReconfigTimer(failures);
  }

  private restartReconfigTimer(failures: number) {
    this.timerReconfigCancel();
    this.timerReconfigStart();
    this.timerReconfigFailures = failures;
  }

  /** Sends the outstanding request (again). */
  private sendReconfigRequest(request: OutgoingSSNResetRequestParam) {
    this.reconfigRequestDue = this.isResetBoundaryAcknowledged();
    if (!this.reconfigRequestDue) this.reconfigEarlyAnswers++;
    this.sendReconfigParam(request);
  }

  /**
   * Makes a request again under a new number that the peer answers with In
   * progress although it has all DATA up to the boundary. dcsctp repeats that
   * answer for the old number for good, and since m125 it does not even
   * perform the reset before a request with a new number comes. Not done on
   * an answer that may be older than that DATA (`reconfigEarlyAnswers`): a
   * peer that performed the reset since would perform and report it a second
   * time. That holds however late the answers come; only a lower layer that
   * repeats packets (DTLS drops repeats) could make an old one look new.
   * Test: tests/reconfig.test.ts "a deferred reset is asked for under a new number when the peer has its DATA and still says In progress (dcsctp)"
   * Test: tests/reconfig.test.ts "a late In progress that the SACK and the retransmitted request overtook does not reset the peer twice"
   */
  private renumberReconfigRequest(request: OutgoingSSNResetRequestParam) {
    const renumbered = new OutgoingSSNResetRequestParam(
      this.reconfigRequestSeq,
      this.reconfigResponseSeq,
      request.lastTsn,
      request.streams,
    );
    this.reconfigRequestSeq = tsnPlusOne(this.reconfigRequestSeq);
    this.reconfigRequest = renumbered;
    this.reconfigRequestInProgress = false;
    this.reconfigRequestDeferred = false;
    // The next new number has to wait for the timer, or a peer that only ever
    // says In progress would get one with every round trip.
    this.reconfigRequestDue = false;
    this.reconfigEarlyAnswers = 0;
    this.restartReconfigTimer(this.timerReconfigFailures);
    this.sendReconfigParam(renumbered);
  }

  /** The peer performed our outstanding reset request. */
  private completeOutgoingReset() {
    const request = this.reconfigRequest!;
    const streamIds = request.streams.slice();
    for (const streamId of streamIds) this.outboundStreamSeq.delete(streamId);
    this.forgetOldSequenceNumbers(request);

    this.pushEvent({ type: "streamsReset", streamIds, direction: "outgoing" });

    this.reconfigRequest = undefined;
    this.reconfigRequestInProgress = false;
    this.reconfigRequestDeferred = false;
    this.timerReconfigCancel();
    // Reset RTO backoff on successful reconfiguration
    this.rto = SCTP_RTO_INITIAL;
    this.timerReconfigFailures = 0;
    // Before the next request, whose boundary (Sender's Last Assigned TSN)
    // then covers them when it resets one of these streams again.
    const held = this.heldMessages;
    this.heldMessages = [];
    for (const message of held) {
      this.enqueue(
        message.id,
        message.streamId,
        message.protocol,
        message.userData,
        message.expiry,
        message.maxRetransmits,
        message.ordered,
      );
    }
    // Skips what waited for the reset in updateAdvancedPeerAckPoint().
    this.updateAdvancedPeerAckPoint();
    if (this.reconfigQueue.length > 0) {
      this.transmitReconfigRequest();
    } else if (held.length > 0 || this.forwardTsnPending) {
      this.transmit();
    }
  }

  /**
   * The peer performed `request`, so it has all DATA up to the boundary, but
   * the SACK for it may be lost. A later FORWARD-TSN must not name the SSN of
   * such DATA: it would move the expected SSN of the new sequence.
   * Test: tests/reconfig.test.ts "a FORWARD-TSN after a reset does not name the old SSN of the stream"
   */
  private forgetOldSequenceNumbers(request: OutgoingSSNResetRequestParam) {
    for (const chunk of this.sentQueue) {
      if (uint32Gt(chunk.tsn, request.lastTsn)) break;
      // An unordered chunk has no SSN to skip; it is not needed any more.
      if (request.streams.includes(chunk.streamId)) {
        chunk.flags |= SCTP_DATA_UNORDERED;
      }
    }
    if (this.forwardTsnChunk) {
      this.forwardTsnChunk.streams = this.forwardTsnChunk.streams.filter(
        (entry) => !request.streams.includes(entry[0]),
      );
    }
  }

  /** RFC 6525 §4.1: an empty stream list means every stream. */
  private resetTargetStreams(request: OutgoingSSNResetRequestParam) {
    if (request.streams.length > 0) return request.streams;
    const streams = sortedKeys(this.inboundStreams);
    for (const streamId of sortedKeys(this.outboundStreamSeq)) {
      if (!this.inboundStreams.has(streamId)) streams.push(streamId);
    }
    return streams;
  }

  /** RFC 6525 §5.2.1 sequence check, then §5.2.2 immediate or deferred reset. */
  private receiveOutgoingSSNResetRequest(
    request: OutgoingSSNResetRequestParam,
  ) {
    const sequence = request.requestSequence;

    if (request.requestSequence === this.reconfigResponseSeq) {
      // Retransmission of an already processed request: resend the same result.
      this.respondToReconfig(
        sequence,
        this.lastReconfigResult ?? reconfigResult.BadSequenceNumber,
      );
      return;
    }

    // Only one request is deferred at a time, so it is the expected one.
    const pending = this.deferredReset;
    if (
      pending &&
      request.requestSequence === tsnPlusOne(pending.request.requestSequence)
    ) {
      this.replaceDeferredRequest(pending, request);
    }
    const expected = pending
      ? pending.request.requestSequence
      : tsnPlusOne(this.reconfigResponseSeq);
    if (request.requestSequence !== expected) {
      this.respondToReconfig(sequence, reconfigResult.BadSequenceNumber);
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
      this.timerReconfigStart();
    }

    const target = pending ? pending.request : request;
    if (!this.reachedResetBoundary(target)) {
      // Some DATA up to Sender's Last Assigned TSN is still missing. A
      // retransmitted request is evaluated again, so reconfigResponseSeq stays.
      if (!pending) this.deferredReset = { request: target, heldChunks: [] };
      this.respondToReconfig(sequence, reconfigResult.InProgress);
      return;
    }

    this.finishIncomingReset(target);
  }

  /**
   * dcsctp makes a request that was answered with In progress again under the
   * next number, and takes a Bad Sequence Number for a failed reset.
   * Test: tests/reconfig.test.ts "a deferred request made again under the next number replaces the old one (dcsctp)"
   */
  private replaceDeferredRequest(
    pending: DeferredReset,
    request: OutgoingSSNResetRequestParam,
  ) {
    const old = pending.request;
    this.reconfigResponseSeq = old.requestSequence;
    this.lastReconfigResult = reconfigResult.InProgress;
    // The same streams and boundary, unless the peer changed its mind: then
    // both requests are performed at the later boundary. An empty list is
    // every stream.
    const streams: number[] = [];
    if (old.streams.length > 0 && request.streams.length > 0) {
      for (const id of old.streams) streams.push(id);
      for (const id of request.streams) {
        if (!streams.includes(id)) streams.push(id);
      }
    }
    pending.request = new OutgoingSSNResetRequestParam(
      request.requestSequence,
      request.responseSequence,
      uint32Gt(old.lastTsn, request.lastTsn) ? old.lastTsn : request.lastTsn,
      streams,
    );
  }

  private reachedResetBoundary(request: OutgoingSSNResetRequestParam) {
    return (
      this.lastReceivedTsn !== undefined &&
      uint32Gte(this.lastReceivedTsn, request.lastTsn)
    );
  }

  private maybePerformDeferredReset(): void {
    const pending = this.deferredReset;
    if (!pending || !this.reachedResetBoundary(pending.request)) return;
    this.finishIncomingReset(pending.request);
  }

  private finishIncomingReset(request: OutgoingSSNResetRequestParam) {
    this.performIncomingStreamReset(request);
    // RFC 6525 §5.2.2: answer Success - Performed once the reset is done.
    this.respondToReconfig(
      request.requestSequence,
      reconfigResult.ReconfigResultSuccessPerformed,
    );
    // The reset of our own outgoing streams.
    this.transmitReconfigRequest();
  }

  /** Resets the inbound streams of `request` and queues ours for a reset. */
  private performIncomingStreamReset(request: OutgoingSSNResetRequestParam) {
    const pending = this.deferredReset;
    const heldChunks =
      pending && pending.request === request ? pending.heldChunks : [];
    this.deferredReset = undefined;
    this.reconfigResponseSeq = request.requestSequence;
    this.lastReconfigResult = reconfigResult.ReconfigResultSuccessPerformed;

    const resetStreams = this.resetTargetStreams(request);
    for (const streamId of resetStreams) {
      const inboundStream = this.inboundStreams.get(streamId);
      if (inboundStream) {
        // Incomplete messages of the old stream are discarded.
        for (const chunk of inboundStream.reassembly) {
          this.advertisedRwnd += chunk.userData.length;
        }
        this.inboundStreams.delete(streamId);
      }
      if ((this.outboundStreamSeq.get(streamId) ?? 0) !== 0) {
        // Only add to reconfigQueue if not already present
        if (!this.reconfigQueue.includes(streamId)) {
          this.reconfigQueue.push(streamId);
        }
      }
    }

    // # close data channel
    this.pushEvent({
      type: "streamsReset",
      streamIds: resetStreams,
      direction: "incoming",
    });

    // DATA beyond the boundary belongs to the reset streams (SSN starts at 0).
    const streamIds = new Set<number>();
    for (const chunk of heldChunks) {
      this.getInboundStream(chunk.streamId).addChunk(chunk);
      streamIds.add(chunk.streamId);
    }
    for (const streamId of streamIds) {
      this.deliverMessages(this.getInboundStream(streamId));
    }
  }

  private deliverMessages(inboundStream: InboundStream) {
    // One at a time: the application may act on a message (send, stop) before
    // the next one is taken out.
    let message = inboundStream.popMessage();
    while (message) {
      this.advertisedRwnd += message[2].length;
      this.deliver(message[0], message[1], message[2]);
      message = inboundStream.popMessage();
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
    const now = this.monotonicNow();
    if (now - this.lastDataAt >= SCTP_PACKET_SACK_PAUSE_MS) {
      this.packetSacksLeft = SCTP_PACKET_SACKS;
    }
    this.lastDataAt = now;
    if (this.sackNeeded && !this.sackImmediate && this.packetSacksLeft > 0) {
      this.packetSacksLeft--;
      this.sendSack();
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
      this.deliver(
        chunk.streamId,
        chunk.protocol,
        ownedPayload(chunk.userData),
      );
      return;
    }
    inboundStream.addChunk(chunk);
    // Whatever was complete before was delivered then, so a message can only
    // be completed by its last fragment or by one that fills a gap: a bulk
    // transfer does not look through the fragments again for each of them.
    // Test: tests/reassembly.test.ts "fragments in any order complete each message once, with the fragment that completes it (unordered: $unordered)"
    if (
      (chunk.flags & SCTP_DATA_LAST_FRAG) === 0 &&
      inboundStream.reassembly[inboundStream.reassembly.length - 1] === chunk
    ) {
      return;
    }
    this.deliverMessages(inboundStream);
  }

  /** Returns whether it started a transmission. */
  private receiveSackChunk(chunk: SackChunk): boolean {
    // """
    // Handle a SACK chunk.
    // """

    if (uint32Gt(this.lastSackedTsn, chunk.cumulativeTsn)) return false;

    const receivedAt = this.monotonicNow();
    const receivedTime = receivedAt / 1000;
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
      const gapAcked = new Set<number>();
      seen = gapAcked;
      let highestSeenTsn = chunk.cumulativeTsn;
      for (const [first, last] of chunk.gaps) {
        for (let pos = first; pos < last + 1; pos++) {
          highestSeenTsn = (chunk.cumulativeTsn + pos) % SCTP_TSN_MODULO;
          gapAcked.add(highestSeenTsn);
        }
      }

      for (const sChunk of this.sentQueue) {
        if (uint32Gt(sChunk.tsn, highestSeenTsn)) {
          break;
        }
        if (gapAcked.has(sChunk.tsn) && !sChunk.acked) {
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
      this.timer3Cancel();
    } else if (done > 0) {
      this.timer3Restart(receivedAt);
    } else if (reneged && this.timer3At === undefined) {
      this.timer3Start(receivedAt);
    }

    // RFC 9260 §6.2.1(D-ii): keep latest peer a_rwnd; available window is derived via flightSize.
    this.peerAdvertisedRwnd = chunk.advertisedRwnd;

    this.updateAdvancedPeerAckPoint();
    this.settleForwardTsn(chunk.cumulativeTsn);
    if (isResetWaiting && this.isResetBoundaryAcknowledged()) {
      // The peer can perform the reset now: ask without waiting for the timer.
      this.restartReconfigTimer(0);
      this.sendReconfigRequest(this.reconfigRequest!);
    }
    this.sackTransmissionHeld = false;
    this.pushEvent(SACK_RECEIVED_EVENT);
    if (this.sackTransmissionHeld) {
      this.sackTransmissionHeld = false;
      return true;
    }
    return this.transmitIfNeeded();
  }

  /**
   * On a `sackReceived` event taken out in `onOutput`: the host calls
   * {@link transmitIfNeeded} itself, later.
   */
  holdSackTransmission(): void {
    this.sackTransmissionHeld = true;
  }

  receiveForwardTsnChunk(chunk: ForwardTsnChunk) {
    this.sackNeeded = true;
    this.sackImmediate = true;

    if (uint32Gte(this.lastReceivedTsn!, chunk.cumulativeTsn)) {
      return;
    }

    // # advance cumulative TSN
    this.lastReceivedTsn = chunk.cumulativeTsn;
    this.sackMisOrdered = tsnsAfter(this.sackMisOrdered, this.lastReceivedTsn);
    for (const tsn of sortTsns(this.sackMisOrdered, this.lastReceivedTsn)) {
      if (tsn === tsnPlusOne(this.lastReceivedTsn)) {
        this.lastReceivedTsn = tsn;
      } else {
        break;
      }
    }

    // # filter out obsolete entries
    const last = this.lastReceivedTsn;
    this.sackDuplicates = this.sackDuplicates.filter((x) => uint32Gt(x, last));
    this.sackMisOrdered = tsnsAfter(this.sackMisOrdered, last);

    // # update reassembly (RFC 3758 3.6)
    for (const [streamId, streamSeqNum] of chunk.streams) {
      const inboundStream = this.getInboundStream(streamId);

      // # deliver stranded complete messages, drop broken ones, then advance
      const { messages, prunedSize } =
        inboundStream.forwardSequenceNumber(streamSeqNum);
      this.advertisedRwnd += prunedSize;
      for (const message of inboundStream.popMessages()) messages.push(message);
      for (const message of messages) {
        this.advertisedRwnd += message[2].length;
        this.deliver(message[0], message[1], message[2]);
      }
    }

    // # unordered chunks covered by the cumulative TSN will never complete
    this.inboundStreams.forEach((inboundStream) => {
      this.advertisedRwnd += inboundStream.pruneUnorderedChunks(
        chunk.cumulativeTsn,
      );
    });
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

  private deliver(streamId: number, ppId: number, data: Buffer) {
    // A handler may have called stop() while the packet was being processed.
    // Test: tests/sendClock.test.ts "no message is delivered after stop(), also from packets handed over in the same tick"
    if (this.isStopped) return;
    this.pushEvent({ type: "message", streamId, ppId, data });
    this.messageDelivered = true;
  }

  private getInboundStream(streamId: number) {
    let stream = this.inboundStreams.get(streamId);
    if (!stream) {
      stream = new InboundStream();
      this.inboundStreams.set(streamId, stream);
    }
    return stream;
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
      this.sackMisOrdered = tsnsAfter(
        this.sackMisOrdered,
        this.lastReceivedTsn!,
      );
    }

    return false;
  }

  /**
   * Queues a message and starts a transmission. Its result comes as a
   * `sendResult` event with the returned ID ({@link nextSendId}).
   *
   * `expiry` is an absolute time of the wall clock and `maxRetransmits` an
   * upper bound on retransmissions (PR-SCTP, RFC 3758); undefined is no limit.
   *
   * On a stream whose reset waits for the peer's answer the message is held
   * back until then (see `heldMessages`): its lifetime goes on, and it is
   * `discarded` if the association ends first, as it does when the peer keeps
   * refusing the reset.
   *
   * Checks every argument before it changes any state: a call that throws uses
   * no ID, TSN or stream sequence number and queues nothing.
   * Test: tests/pbt/sendInput/sendInputProperty.test.ts "a sent message arrives byte for byte, a rejected one changes nothing"
   * @see tests/sendResult.test.ts "TSNs are assigned synchronously, before send() first awaits"
   * @see tests/sendResult.test.ts "an empty message creates no chunk, resolves sent and keeps the stream sequence number"
   */
  send(
    streamIdInput: number,
    ppId: number,
    userData: Buffer,
    expiryInput: number | undefined,
    maxRetransmits: number | undefined,
    ordered: boolean,
  ): number {
    if (this.isStopped) return this.settledSend(SctpSendResult.discarded);
    const streamId = toWireUint(streamIdInput, UINT16_MAX);
    if (streamId === undefined) {
      throw new RangeError("streamId must be in the range 0-65535");
    }
    const protocol = toWireUint(ppId, UINT32_MAX);
    if (protocol === undefined) {
      throw new RangeError("ppId must be in the range 0-4294967295");
    }
    if (userData.length === 0) return this.settledSend(SctpSendResult.sent);
    // NaN never expires, as `undefined`; a timer must not be armed for it.
    const expiry =
      expiryInput === undefined || Number.isNaN(expiryInput)
        ? undefined
        : expiryInput;
    const id = this.nextSendId++;
    if (
      this.reconfigRequest !== undefined &&
      this.reconfigRequest.streams.includes(streamId)
    ) {
      this.heldMessages.push({
        id,
        streamId,
        protocol,
        userData,
        expiry,
        maxRetransmits,
        ordered,
      });
      if (expiry !== undefined) this.armOutboundExpiry(expiry);
      return id;
    }
    this.enqueue(
      id,
      streamId,
      protocol,
      userData,
      expiry,
      maxRetransmits,
      ordered,
    );
    this.transmit();
    return id;
  }

  /** Cuts a message into chunks and gives them their TSNs and SSN. */
  private enqueue(
    id: number,
    streamId: number,
    protocol: number,
    userData: Buffer,
    expiry: number | undefined,
    maxRetransmits: number | undefined,
    ordered: boolean,
  ) {
    const streamSeqNum = ordered
      ? (this.outboundStreamSeq.get(streamId) ?? 0)
      : 0;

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
      this.outboundStreamSeq.set(streamId, uint16Add(streamSeqNum, 1));
    }

    // Resolves once this call's last chunk is handed to the network (moved to
    // sentQueue), not when the whole outboundQueue drains, so N queued sends
    // do not wake N waiters on every transmit.
    // Test: tests/sendResult.test.ts "a send() resolves when its own message is handed over, not when a later message's transport send completes"
    this.sendWaiters.push({ chunk: lastChunk!, id, done: false });
  }

  /** A send() that ends at once. */
  private settledSend(result: SctpSendResult): number {
    const id = this.nextSendId++;
    this.pushEvent({ type: "sendResult", id, result });
    return id;
  }

  /**
   * Settles one send() exactly once: a waiter already settled (out of order,
   * when its message expired in outboundQueue) is never settled again, so it
   * cannot get a second result such as `discarded` on close.
   * Test: tests/sendResult.test.ts "sendWithCallback: a message abandoned in the queue before close gets only abandoned, once"
   */
  private settleSendWaiter(waiter: SendWaiter, result: SctpSendResult) {
    if (waiter.done) return;
    waiter.done = true;
    this.pushEvent({ type: "sendResult", id: waiter.id, result });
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
    this.sendWaiters = new FifoQueue<SendWaiter>();
    for (const waiter of waiters) {
      // A waiter settled out of order (done) keeps its result.
      if (!waiter.done) this.settleSendWaiter(waiter, SctpSendResult.discarded);
    }
    const held = this.heldMessages;
    this.heldMessages = [];
    for (const { id } of held) {
      this.pushEvent({
        type: "sendResult",
        id,
        result: SctpSendResult.discarded,
      });
    }
  }

  /** Whether a transmission has a chunk or control packet to send. */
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

  /** Returns whether it started a transmission. */
  transmitIfNeeded(): boolean {
    if (!this.hasPendingTransmission()) {
      if (
        this.associationState !== SCTP_STATE.COOKIE_WAIT &&
        this.associationState !== SCTP_STATE.COOKIE_ECHOED
      ) {
        this.outboundExpiryCancelIfIdle();
        this.pushEvent(FLUSH_EVENT);
      }
      return false;
    }
    return this.transmit();
  }

  /**
   * Starts a transmission, or asks the running one for another round. Returns
   * whether it started one. The host takes its packets out with pollPacket().
   */
  private transmit(): boolean {
    if (this.isStopped) return false;
    if (this.transmitting || this.transmitHeld) {
      this.transmitRequested = true;
      return false;
    }

    this.transmitting = true;
    this.roundActive = false;
    this.roundEnded = false;
    this.wake();
    return true;
  }

  /**
   * The next packet of the running transmission. Each of its rounds sends the
   * control chunks owed (COOKIE ACK, SACK, FORWARD-TSN, a new RE-CONFIG
   * request) and the DATA cwnd / rwnd allow, bundled into as few packets as the
   * MTU allows (RFC 9260 §6.10).
   *
   * Packets are built one at a time: the DATA of a packet (retransmissions
   * first, then new DATA, in the order the chunk-per-packet implementation
   * used) is chosen and committed (sentQueue, flightSize, sentCount, send()
   * results) right before that packet is handed to the transport, and the
   * next packet is chosen only after it. So the lifetime, abandoning and
   * retransmission state is checked against the state at each handoff (a
   * T3 expiry, SACK or close before packetSent() applies to the next packet),
   * and DATA not yet handed over is never in flight or under T3.
   *
   * The control chunks go into the first packet as far as they fit in the
   * MTU next to each other (`selectControlChunks`); one that does not fit
   * stays owed and goes out first in the next round of transmit().
   * T3-rtx is started or restarted with the packet that carries the chunk
   * which asks for it.
   *
   * Undefined when a round ended (its flush event is taken out before the next
   * round starts) or the transmission did.
   */
  private nextTransmissionPacket(): Buffer | undefined {
    for (;;) {
      if (!this.roundActive) {
        if (!this.beginRound()) return undefined;
      } else if (!this.roundFirstPacket) {
        if (this.isStopped) {
          this.roundActive = false;
          this.transmitting = false;
          return undefined;
        }
        // The next packet: more DATA than the last one could hold, or DATA
        // queued (or marked for retransmission) while it was being sent; the
        // same burst allowance still applies.
        if (
          (this.roundTaken & TAKE_BLOCKED) !== 0 ||
          (this.outboundQueue.length === 0 && this.retransmitCount === 0)
        ) {
          this.endRound();
          return undefined;
        }
      }
      const chunks = this.buildTransmissionPacket();
      if (chunks.length === 0) {
        this.endRound();
        return undefined;
      }
      const packet = this.serializeOrDrop(chunks, SctpPacketKind.transmission);
      this.startTimer3For(chunks);
      if (packet) return packet;
    }
  }

  /** Starts a round; false when there is none to start (now). */
  private beginRound(): boolean {
    this.roundEnded = false;
    this.transmitRequested = false;
    // RFC 9260 §5.1: nothing but the COOKIE ECHO packet goes out before the
    // COOKIE ACK (transmitCookieEcho), and nothing at all before the INIT ACK.
    // CLOSED is before the handshake here (a stop is isStopped): the peer
    // would drop the DATA, and a partially reliable message is not resent.
    // Test: tests/associationTimers.test.ts "a message sent before the handshake is sent once connected (%s, %s)"
    if (
      this.isStopped ||
      this.associationState === SCTP_STATE.CLOSED ||
      this.associationState === SCTP_STATE.COOKIE_WAIT ||
      this.associationState === SCTP_STATE.COOKIE_ECHOED
    ) {
      this.transmitting = false;
      return false;
    }
    // A SACK or a window update with nothing to send (the common case for an
    // acknowledgement-only peer) must not build packet objects.
    if (!this.hasPendingTransmission()) {
      this.outboundExpiryCancelIfIdle();
      this.roundEnded = true;
      this.pushEvent(FLUSH_EVENT);
      return false;
    }
    this.roundActive = true;
    this.roundFirstPacket = true;
    this.roundAbandoned = false;
    this.roundTaken = 0;
    // The burst allowance is fixed when the round starts; a cwnd lowered
    // while a packet is on its way (T3 expiry) applies at once.
    this.roundBurstLimit =
      this.flightSize +
      (this.fastRecoveryExit !== undefined
        ? 2 * this.maxPayloadSize
        : 4 * this.maxPayloadSize);
    this.roundScan.earliestOpen = true;
    this.roundScan.earliest = undefined;
    return true;
  }

  private endRound() {
    this.roundActive = false;
    this.roundEnded = true;
    if (this.roundAbandoned) {
      this.updateAdvancedPeerAckPoint();
      // Send the FORWARD-TSN in the next round.
      if (this.forwardTsnPending) this.transmitRequested = true;
    }
    this.outboundExpiryCancelIfIdle();
    this.pushEvent(FLUSH_EVENT);
  }

  /** The chunks of the round's next packet, committed; empty when nothing is left. */
  private buildTransmissionPacket(): Chunk[] {
    const capacity = this.mtu - SCTP_COMMON_HEADER_SIZE;
    for (;;) {
      const cwnd = Math.min(this.roundBurstLimit, this.cwnd);
      // One time for the whole packet: a lifetime that ran out between two
      // fragments would abandon the ones already in the packet.
      // Test: tests/sendClock.test.ts "a fragmented message is never sent with an empty payload (clock crosses after %i reads)"
      this.packetTime = undefined;
      const fill: PacketFill = { chunks: [], used: 0 };
      const controls = this.roundFirstPacket
        ? this.takeControlChunks(capacity)
        : undefined;
      this.roundFirstPacket = false;
      if (controls) {
        fill.chunks = controls.chunks;
        fill.used = controls.used;
      }

      let taken = 0;
      this.packetSentAt = undefined;
      if (this.retransmitCount > 0) {
        taken = this.takeRetransmissions(cwnd, fill, capacity, this.roundScan);
      }
      // Retransmissions go before any new DATA (RFC 9260 §6.1 C).
      if ((taken & (TAKE_BLOCKED | TAKE_FULL)) === 0) {
        taken |= this.takeNewData(cwnd, fill, capacity);
      }
      if ((taken & TAKE_ABANDONED) !== 0) this.roundAbandoned = true;
      this.roundTaken = taken;

      const chunks = fill.chunks;
      // Nothing but the two calls above can abandon DATA of this packet: the
      // events they caused wait until it is built.
      const removed = (taken & TAKE_ABANDONED) !== 0 && removeAbandoned(chunks);
      if (controls && controls.sackAt !== undefined) {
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
      if (chunks.length === 0 && removed) continue;
      // The RE-CONFIG timer starts with the packet: a response can arrive
      // while the send is pending, and cancelling the timer must not be undone
      // by a later start.
      if (controls && controls.reconfig) this.timerReconfigStart();
      return chunks;
    }
  }

  /** T3-rtx for a packet of a transmission that is being handed over. */
  private startTimer3For(chunks: readonly Chunk[]) {
    const scan = this.roundScan;
    for (const chunk of chunks) {
      if (chunk === scan.earliest) {
        // RFC 9260 §6.3.2 R3: the earliest outstanding chunk was resent.
        this.timer3Restart(this.packetSentAt);
        scan.earliest = undefined;
      } else if (
        // RFC 9260 §6.3.2 R1: any DATA sent (a retransmission too) starts
        // T3-rtx when it is not running.
        // Test: tests/sctp.test.ts "T3 満了後に先頭以外の DATA だけを再送しても T3 を起動する"
        (chunk instanceof DataChunk || chunk instanceof ForwardTsnChunk) &&
        this.timer3At === undefined
      ) {
        this.timer3Start(this.packetSentAt);
      }
    }
  }

  /**
   * The control chunks owed now that go into the first packet of a
   * transmission, in packet order, committed (no longer owed) as they are
   * taken. One that does not fit next to the earlier ones stays owed and a
   * next round of transmit() is requested for it. The SACK's place is only
   * reserved (`sackAt`): buildTransmissionPacket() builds it once the packet's DATA is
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
    if (!cookie && !forwardTsn && !reconfigPlan) {
      if (sackSize === 0) return;
      if (sackSize <= capacity) {
        // The SACK alone, which nearly every packet of an exchange carries:
        // nothing to select.
        return {
          chunks: [this.outboundSack] as Chunk[],
          used: sackSize,
          sackAt: 0,
          deferred: false,
          reconfig: false,
        };
      }
    }

    const selected = selectControlChunks(
      {
        cookie: cookie ? bundleItem(cookie) : undefined,
        // The shared SACK object takeSack() fills in.
        sack:
          sackSize > 0
            ? { type: SackChunk.type, size: sackSize, chunk: this.outboundSack }
            : undefined,
        forwardTsn: forwardTsn ? bundleItem(forwardTsn) : undefined,
        reconfig: reconfigPlan ? bundleItem(reconfigPlan.chunk) : undefined,
      },
      capacity,
    );
    const chunks: Chunk[] = [];
    let sackAt: number | undefined;
    let reconfig = false;
    for (const item of selected.chunks) {
      const chunk = item.chunk;
      if (chunk === cookie) {
        this.cookieAckPending = false;
      } else if (chunk === this.outboundSack) {
        sackAt = chunks.length;
      } else if (chunk === forwardTsn) {
        this.forwardTsnPending = false;
      } else if (reconfigPlan && chunk === reconfigPlan.chunk) {
        this.reconfigRequestWanted = false;
        this.commitReconfigRequest(reconfigPlan);
        reconfig = true;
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
      reconfig,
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
  ): number {
    let result = 0;
    for (const dataChunk of this.sentQueue) {
      if (dataChunk.retransmit && (dataChunk.acked || dataChunk.abandoned)) {
        // Acked or abandoned after being marked; nothing to resend.
        this.setRetransmitPending(dataChunk, false);
      }
      if (dataChunk.retransmit) {
        // The lifetime may have run out while the chunk waited for cwnd.
        if (this.isExpired(dataChunk) && this.maybeAbandon(dataChunk)) {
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
  ): number {
    let result = 0;
    let sentAt: number | undefined;
    while (this.outboundQueue.length > 0) {
      const chunk = this.outboundQueue.peek()!;
      // A message that expired while waiting for cwnd/rwnd is never sent; its
      // TSNs are already assigned, so it is abandoned and skipped by FORWARD-TSN.
      // A message the expiry timer already abandoned in place goes the same way.
      if (chunk.abandoned || this.isExpired(chunk)) {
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
      sentAt ??= this.monotonicNow();
      chunk.sentTime = sentAt / 1000;

      fill.chunks.push(chunk);
      fill.used += size;
    }
    this.packetSentAt = sentAt;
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
  private transmitCookieEcho() {
    const echo = this.timer1Chunk;
    if (!(echo instanceof CookieEchoChunk)) return;

    const retransmission = this.cookieEchoData !== undefined;
    const echoSize = chunkWireSize(echo);
    const packetCapacity = this.mtu - SCTP_COMMON_HEADER_SIZE;
    const data: DataChunk[] = [];
    let abandoned = false;
    let sack: SackChunk | undefined;
    // One time for the whole packet, as in buildTransmissionPacket().
    this.packetTime = undefined;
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
        (this.takeNewData(cwnd, fill, packetCapacity) & TAKE_ABANDONED) !== 0;
      removeAbandoned(data);
      this.cookieEchoData = data.slice();
    } else {
      for (const chunk of this.cookieEchoData!) {
        if (chunk.acked || chunk.abandoned) continue;
        // The lifetime or retransmission limit may have run out meanwhile:
        // same rule as every other retransmission.
        if (this.maybeAbandon(chunk)) {
          abandoned = true;
          continue;
        }
        data.push(chunk);
      }
      removeAbandoned(data);
      // A SACK can wait for the COOKIE ACK when bundling it would push some
      // of the resent DATA out of this one packet.
      let dataSize = 0;
      for (const chunk of data) dataSize += chunkWireSize(chunk);
      if (echoSize + dataSize + this.pendingSackWireSize() <= packetCapacity) {
        sack = this.takeSack();
      }
    }

    const { packets } = bundleChunks({
      capacity: packetCapacity,
      control: {
        cookie: bundleItem(echo),
        sack: sack ? bundleItem(sack) : undefined,
      },
      data: data.map((chunk) => bundleItem(chunk)),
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
    // The transmit() of the COOKIE ACK sends the FORWARD-TSN.
    if (abandoned) this.updateAdvancedPeerAckPoint();
    if (resentData) {
      // Resent DATA restarts T3-rtx like any other retransmission (RFC 9260
      // §6.3.2 R3): T3 may have expired while COOKIE_ECHOED, and this resend
      // cleared the retransmit marks that would otherwise restart it.
      // Test: tests/bundling.test.ts "T3 が COOKIE_ECHOED 中に満了し T1 で DATA を再送しても、COOKIE ACK 後に T3 が動き、SACK がなければ再送する"
      this.timer3Restart();
    } else if (
      this.timer3At === undefined &&
      chunks.some((chunk) => chunk instanceof DataChunk)
    ) {
      this.timer3Start();
    }
    this.sendDirect(chunks, SctpPacketKind.cookieEcho);
    if (this.isStopped) return;
    this.outboundExpiryCancelIfIdle();
    this.pushEvent(FLUSH_EVENT);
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
  transmitReconfigRequest() {
    if (
      this.reconfigQueue.length > 0 &&
      this.associationState === SCTP_STATE.ESTABLISHED &&
      !this.reconfigRequest
    ) {
      this.reconfigRequestWanted = true;
      this.transmit();
    }
  }

  /** Resets our outgoing streams `streamIds` (RFC 6525). */
  resetStreams(streamIds: readonly number[]): void {
    for (const streamId of streamIds) {
      if (!this.reconfigQueue.includes(streamId)) {
        this.reconfigQueue.push(streamId);
      }
    }
    this.transmitReconfigRequest();
  }

  /**
   * The RE-CONFIG chunk of a new request, built without recording it
   * (`commitReconfigRequest` does). Both happen while the packet is built, so
   * Sender's Last Assigned TSN is the last TSN assigned when the request is
   * sent (RFC 6525 §4.1); a request that does not fit in the packet is not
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
    const uniqueStreams: number[] = [];
    for (const queued of this.reconfigQueue) {
      const streamId = toWireUint(queued, UINT16_MAX);
      if (streamId === undefined || uniqueStreams.includes(streamId)) continue;
      uniqueStreams.push(streamId);
    }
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
      param,
      rest: uniqueStreams.slice(RECONFIG_MAX_STREAMS),
    };
  }

  /** Records `plan` as the outstanding request. */
  private commitReconfigRequest(plan: ReconfigRequestPlan) {
    this.reconfigQueue = plan.rest;
    this.reconfigRequestSeq = tsnPlusOne(this.reconfigRequestSeq);
    this.reconfigRequest = plan.param;
    this.reconfigRequestInProgress = false;
    this.reconfigRequestDeferred = false;
    this.reconfigRequestDue = this.isResetBoundaryAcknowledged();
    this.reconfigEarlyAnswers = this.reconfigRequestDue ? 0 : 1;
    this.log?.("sendReconfigParam", plan.param);
  }

  sendReconfigParam(param: StreamParam) {
    this.log?.("sendReconfigParam", param);
    this.sendDirect([reconfigChunkOf(param)], SctpPacketKind.reconfig);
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

  /**
   * When a timer of the current RTO (in seconds) started now is due. Whole
   * milliseconds, as a Node timer counts them.
   */
  private rtoFromNow(now = this.monotonicNow()): number {
    return now + Math.floor(this.rto * 1000);
  }

  /**t1 is wait for initAck or cookieAck */
  private timer1Start(chunk: Chunk) {
    if (this.timer1At !== undefined) throw new Error("T1 is running");
    this.timer1Chunk = chunk;
    this.timer1Failures = 0;
    this.timer1At = this.rtoFromNow();
  }

  private timer1Expired() {
    // An expired deadline goes first, whatever follows: one that stays in the
    // past would make the host call handleTimeout() for ever.
    this.timer1At = undefined;
    if (this.isStopped) return;
    this.timer1Failures++;
    if (this.timer1Failures > SCTP_MAX_INIT_RETRANS) {
      this.setState(SCTP_STATE.CLOSED);
      return;
    }
    this.timer1At = this.rtoFromNow();
    this.resendTimer1Chunk();
  }

  /** Resends the INIT, or the COOKIE ECHO, that T1 is running for. */
  private resendTimer1Chunk() {
    const chunk = this.timer1Chunk;
    if (!chunk) return;
    if (
      chunk instanceof CookieEchoChunk &&
      this.associationState === SCTP_STATE.COOKIE_ECHOED
    ) {
      // Resent in a packet with the DATA bundled with the first one.
      this.transmitCookieEcho();
      return;
    }
    this.sendDirect([chunk], SctpPacketKind.timer1);
  }

  private timer1Cancel() {
    if (this.timer1At !== undefined) {
      this.timer1At = undefined;
      this.timer1Chunk = undefined;
    }
    this.cookieEchoData = undefined;
  }

  /**t2 is wait for shutdown */
  private t2Start(chunk: Chunk) {
    if (this.timer2At !== undefined) throw new Error("T2 is running");
    this.timer2Chunk = chunk;
    this.timer2Failures = 0;
    this.timer2At = this.rtoFromNow();
  }

  private timer2Expired() {
    // An expired deadline goes first, whatever follows: one that stays in the
    // past would make the host call handleTimeout() for ever.
    this.timer2At = undefined;
    if (this.isStopped) return;
    this.timer2Failures++;
    if (this.timer2Failures > SCTP_MAX_ASSOCIATION_RETRANS) {
      this.setState(SCTP_STATE.CLOSED);
      return;
    }
    this.timer2At = this.rtoFromNow();
    const chunk = this.timer2Chunk;
    if (chunk) this.sendDirect([chunk], SctpPacketKind.timer2);
  }

  private timer2Cancel() {
    if (this.timer2At !== undefined) {
      this.timer2At = undefined;
      this.timer2Chunk = undefined;
    }
  }

  /**
   * T3-rtx must run while DATA is in flight (RFC 9260 §6.3.2 R1). Called on
   * entering ESTABLISHED, where nothing else may start it for DATA sent with
   * the COOKIE ECHO.
   * Test: tests/bundling.test.ts "T3 が COOKIE_ECHOED 中に満了し T1 で DATA を再送しても、COOKIE ACK 後に T3 が動き、SACK がなければ再送する"
   */
  private ensureTimer3ForFlight() {
    if (this.isStopped || this.timer3At !== undefined) return;
    if (this.flightSize > 0) this.timer3Start();
  }

  /**t3 is wait for data sack */
  private timer3Start(now?: number) {
    if (this.isStopped) return;
    if (this.timer3At !== undefined) throw new Error("T3 is running");
    this.timer3Restart(now);
  }

  private timer3Restart(now?: number) {
    if (this.isStopped) return;
    // RFC 9260 requires restarting T3-rtx with the current RTO.
    this.timer3At = this.rtoFromNow(now);
  }

  private timer3Cancel() {
    this.timer3At = undefined;
  }

  private timer3Expired() {
    this.timer3At = undefined;
    if (this.isStopped) return;

    // # mark retransmit or abandoned chunks
    // RFC 9260 §6.3.3 (E3): only outstanding chunks; gap-acked ones are kept
    // for reneging but not retransmitted.
    this.sentQueue.forEach((chunk) => {
      if (chunk.acked || chunk.abandoned) return;
      // Resent by this timer: Fast Retransmit may resend it once more.
      chunk.fastRetransmitted = false;
      chunk.misses = 0;
      if (!this.maybeAbandon(chunk, this.now())) {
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

    this.transmit();
  }

  /** Arms the outbound expiry timer for `expiry` unless an earlier one is armed. */
  private armOutboundExpiry(expiry: number) {
    if (this.isStopped) return;
    if (
      this.outboundExpiryAt !== undefined &&
      this.outboundExpiryAt <= expiry
    ) {
      return;
    }
    this.outboundExpiryAt = expiry;
    // The rest of the lifetime, measured on the wall clock, runs on the clock
    // of the timers. Clamped for setTimeout, which overflows above
    // 2^31 - 1 ms; a later expiry re-arms on fire.
    // Rounded up: with a fraction left, rounding down would give "now" again
    // and again.
    // Test: tests/associationTimers.test.ts "a lifetime of %s ms expires when the host advances to nextTimeoutAt"
    this.outboundExpiryTimerAt =
      this.monotonicNow() +
      Math.ceil(Math.min(Math.max(0, expiry - this.now()), 0x7fffffff));
  }

  /**
   * Abandons every expired message still in outboundQueue, wherever it is.
   * Chunks stay in place so TSN order is kept: transmit() moves them to
   * sentQueue unsent when they reach the head, and FORWARD-TSN skips them.
   * Their send() resolves now, without waiting for earlier messages. An
   * expired message in heldMessages has no TSN yet and is just dropped.
   */
  private outboundExpiryExpired() {
    this.outboundExpiryCancel();
    if (this.isStopped) return;
    // Without PR-SCTP on the peer nothing expires (see isExpired); re-arming
    // for an already passed expiry would only spin the timer.
    if (!this.remotePartialReliability) return;
    let nextExpiry: number | undefined;
    // One time for all: the fragments of a message are abandoned together.
    // Test: tests/sendClock.test.ts "the expiry timer abandons all queued fragments of a message or none, also when the wall clock steps back"
    const now = this.now();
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
    if (this.heldMessages.length > 0) {
      const held = this.heldMessages;
      this.heldMessages = [];
      for (const message of held) {
        const { expiry } = message;
        if (expiry !== undefined && expiry <= now) {
          this.pushEvent({
            type: "sendResult",
            id: message.id,
            result: SctpSendResult.abandoned,
          });
          continue;
        }
        this.heldMessages.push(message);
        if (
          expiry !== undefined &&
          (nextExpiry === undefined || expiry < nextExpiry)
        ) {
          nextExpiry = expiry;
        }
      }
    }
    if (nextExpiry !== undefined) this.armOutboundExpiry(nextExpiry);
    this.transmit();
  }

  /** Once no message that may expire waits to be sent. */
  private outboundExpiryCancelIfIdle() {
    if (this.outboundQueue.length > 0 || this.heldMessages.length > 0) return;
    this.outboundExpiryCancel();
  }

  private outboundExpiryCancel() {
    this.outboundExpiryTimerAt = undefined;
    this.outboundExpiryAt = undefined;
  }

  /**Re-configuration Timer */
  private timerReconfigStart() {
    if (this.isStopped) return;
    if (this.timerReconfigAt !== undefined) return;
    // A completed request has no timer to run; never leave a stale one behind
    // that would bump the RTO or block the next request's timer.
    if (!this.reconfigRequest) return;
    this.log?.("timerReconfigHandleStart", { rto: this.rto });
    this.timerReconfigFailures = 0;
    this.timerReconfigAt = this.rtoFromNow();
  }

  private timerReconfigExpired() {
    this.timerReconfigAt = undefined;
    if (this.isStopped) return;
    const request = this.reconfigRequest;
    // The request completed while the timeout was pending.
    if (!request) return;
    // RFC 6525 §5.2.7: no error count for the expiry after an In progress. It
    // counts when the peer has all DATA the reset could wait for, and when a
    // retransmission gets no answer: a peer that never performs the reset
    // must not keep the held messages waiting for good.
    // Test: tests/reconfig.test.ts "In progress ends the association only when the peer has all DATA or stops answering"
    if (this.reconfigRequestInProgress && !this.isResetBoundaryAcknowledged()) {
      this.timerReconfigFailures = 0;
    } else {
      this.timerReconfigFailures++;
    }
    this.reconfigRequestInProgress = false;
    // back off
    this.rto = Math.min(Math.ceil(this.rto * 1.5), SCTP_RTO_MAX);

    if (this.timerReconfigFailures > SCTP_MAX_ASSOCIATION_RETRANS) {
      this.log?.("timerReconfigFailures", this.timerReconfigFailures);
      this.setState(SCTP_STATE.CLOSED);
      return;
    }
    this.log?.(
      "timerReconfigHandleExpired",
      this.timerReconfigFailures,
      this.rto,
    );
    this.timerReconfigAt = this.rtoFromNow();
    this.sendReconfigRequest(request);
  }

  private timerReconfigCancel() {
    if (this.timerReconfigAt !== undefined) {
      this.log?.("timerReconfigCancel");
      this.timerReconfigAt = undefined;
      // Reset failures counter when timer is successfully cancelled
      this.timerReconfigFailures = 0;
    }
  }

  private heartbeatStart() {
    if (
      this.timerHeartbeatAt !== undefined ||
      this.associationState !== SCTP_STATE.ESTABLISHED
    ) {
      return;
    }
    // RFC 9260 heartbeat timer is based on RTO + HB.interval for idle paths.
    this.timerHeartbeatAt =
      this.monotonicNow() +
      Math.floor((this.rto + this.heartbeatInterval) * 1000);
  }

  private heartbeatCancel() {
    this.timerHeartbeatAt = undefined;
  }

  private timerHeartbeatExpired() {
    this.timerHeartbeatAt = undefined;
    if (this.associationState !== SCTP_STATE.ESTABLISHED) return;

    if (this.flightSize === 0 && this.outboundQueue.length === 0) {
      const heartbeat = new HeartbeatChunk();
      const heartbeatTime = Buffer.allocUnsafe(4);
      heartbeatTime.writeUInt32BE(Math.floor(this.now() / 1000), 0);
      heartbeat.params.push([1, heartbeatTime]);
      this.sendDirect([heartbeat], SctpPacketKind.heartbeat);
    }
    this.heartbeatStart();
  }

  setHeartbeatInterval(interval: number) {
    if (interval <= 0) {
      throw new Error("heartbeat interval must be > 0");
    }
    this.heartbeatInterval = interval;
    this.heartbeatCancel();
    this.heartbeatStart();
  }

  /** Drops the FORWARD-TSN once acknowledged; otherwise keeps T3 running to resend it. */
  private settleForwardTsn(sackedTsn: number) {
    if (!this.forwardTsnChunk) return;
    if (uint32Gte(sackedTsn, this.forwardTsnChunk.cumulativeTsn)) {
      this.forwardTsnChunk = undefined;
      this.forwardTsnPending = false;
      if (this.sentQueue.length === 0) this.timer3Cancel();
    } else if (this.timer3At === undefined) {
      this.timer3Start();
    }
  }

  private updateAdvancedPeerAckPoint() {
    if (uint32Gt(this.lastSackedTsn, this.advancedPeerAckTsn)) {
      this.advancedPeerAckTsn = this.lastSackedTsn;
    }
    // Nearly every SACK: nothing to skip, so nothing to build.
    if (!this.sentQueue.peek()?.abandoned) return;

    // Carry over streams of an unacknowledged FORWARD-TSN that this one replaces.
    const streams = new Map<number, number>();
    if (this.forwardTsnChunk) {
      for (const [streamId, seq] of this.forwardTsnChunk.streams) {
        streams.set(streamId, seq);
      }
    }
    const reset = this.reconfigRequest;
    if (reset && this.isResetBoundaryAcknowledged()) {
      // The peer moved past the old sequences itself.
      for (const streamId of reset.streams) streams.delete(streamId);
    }
    let skipped = false;
    while (this.sentQueue.length > 0 && this.sentQueue.peek()!.abandoned) {
      // The peer may perform the reset before this FORWARD-TSN arrives. Up to
      // the boundary it then ignores it; beyond, the old SSN would move the
      // new sequence. The rest follows when the boundary is acknowledged.
      // Test: tests/reconfig.test.ts "a FORWARD-TSN that names a stream being reset ends at the boundary of the reset"
      if (
        reset &&
        uint32Gt(this.sentQueue.peek()!.tsn, reset.lastTsn) &&
        reset.streams.some((streamId) => streams.has(streamId))
      ) {
        break;
      }
      skipped = true;
      const chunk = this.sentQueue.shift()!;
      this.flightSizeDecrease(chunk);
      this.advancedPeerAckTsn = chunk.tsn;
      if (!(chunk.flags & SCTP_DATA_UNORDERED)) {
        streams.set(chunk.streamId, chunk.streamSeqNum);
      }
    }
    if (!skipped) return;
    this.forwardTsnPending = true;
    const forwardTsn = new ForwardTsnChunk(0, undefined);
    forwardTsn.cumulativeTsn = this.advancedPeerAckTsn;
    for (const streamId of sortedKeys(streams)) {
      forwardTsn.streams.push([streamId, streams.get(streamId) ?? 0]);
    }
    this.forwardTsnChunk = forwardTsn;
  }

  /** `now`: as for {@link isExpired}. */
  private maybeAbandon(chunk: DataChunk, now?: number): boolean {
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
    if (!this.maybeAbandon(chunk, this.now())) {
      this.setRetransmitPending(chunk, true);
    }
    chunk.acked = false;
    this.flightSizeDecrease(chunk);
    return true;
  }

  /** True when `chunk`'s lifetime ran out and PR-SCTP may abandon it (the peer announced PR-SCTP). */
  private isExpired(chunk: DataChunk, now?: number): boolean {
    if (chunk.expiry === undefined || !this.remotePartialReliability) {
      return false;
    }
    if (now !== undefined) return chunk.expiry <= now;
    if (this.packetTime === undefined) this.packetTime = this.now();
    return chunk.expiry <= this.packetTime;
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

  setRemotePort(port: number) {
    this.remotePort = port;
  }

  /**
   * Starts the association: an initiator sends INIT, a responder waits for it.
   * Only the first call does anything, and nothing once a stop began: a closed
   * association stays closed.
   * Test: tests/associationTimers.test.ts "start() after close() sends nothing and the association stays closed"
   */
  start(remotePort?: number): void {
    if (!this.started) {
      this.started = true;
      if (this.isStopped) return;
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
        this.init();
      }
    }
  }

  /** CLOSED or COOKIE-WAIT: the peer's Initial TSN may still change. */
  private get isBeforeHandshake(): boolean {
    return (
      this.associationState === SCTP_STATE.CLOSED ||
      this.associationState === SCTP_STATE.COOKIE_WAIT
    );
  }

  /** Waiting for INIT_ACK / COOKIE_ACK of our own INIT. */
  private get isInitiating(): boolean {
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
  startPassiveFallbackInit(): boolean {
    if (
      !this.isServer ||
      !this.started ||
      this.isStopped ||
      this.receivedInit ||
      this.associationState !== SCTP_STATE.CLOSED
    ) {
      return false;
    }
    this.log?.("passive side sends fallback INIT");
    this.init();
    return true;
  }

  private init() {
    const init = new InitChunk();
    init.initiateTag = this.localVerificationTag;
    init.advertisedRwnd = this.advertisedRwnd;
    init.outboundStreams = this._outboundStreamsCount;
    init.inboundStreams = this._inboundStreamsMax;
    init.initialTsn = this.initialTsn();
    this.setExtensions(init.params);
    this.log?.("send init", init);

    // # start T1 timer and enter COOKIE-WAIT state
    // Before handing INIT off, so an INIT_ACK that arrives while the send is
    // still pending is not dropped by the COOKIE_WAIT guard, and a failed
    // send is packet loss that T1 retransmits (or closes after max retries).
    this.timer1Start(init);
    this.setState(SCTP_STATE.COOKIE_WAIT);
    // Except when its permission was revoked (packetFailed).
    this.sendDirect([init], SctpPacketKind.init);
  }

  /**
   * The Initial TSN of an INIT or INIT ACK. Until the association was up it is
   * the first TSN ever, in every one of them: messages sent before have their
   * TSNs already and the peer still has to get them (announcing a later TSN
   * would make it drop them as duplicates), and stream resets count their
   * sequence numbers from it (RFC 6525 §5.1), which is where
   * reconfigRequestSeq stays until a request is made.
   * Test: tests/associationTimers.test.ts "a message sent before the handshake is delivered and a later reset completes (%s first)"
   */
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
      // A reset asked before the handshake ended goes out with the next
      // transmission, which every caller of this starts.
      // Test: tests/associationTimers.test.ts "a reset asked before the handshake is sent once connected (%s)"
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
      // Reported once: a second close(), or a stop() of a closed association,
      // changes nothing.
      // Test: tests/associationTimers.test.ts "closed is reported once"
      if (this.state !== "closed") this.setConnectionState("closed");
      this.releaseSendWaiters();
    }
  }

  setConnectionState(state: SCTPConnectionState) {
    this.state = state;
    this.log?.("setConnectionState", state);
    this.pushEvent({ type: "state", state });
  }

  /**
   * First half of a stop: nothing is received or sent any more, except the
   * ABORT it queues unless the association is CLOSED. {@link setState} with
   * CLOSED, once the ABORT was handed over, is the second half.
   * @returns whether it queued an ABORT.
   */
  beginStop(): boolean {
    this.isStopping = true;
    this.cancelSackAtTurnEnd();
    if (this.associationState === SCTP_STATE.CLOSED) return false;
    this.abort();
    return true;
  }

  /**
   * Ends the association at once: queues an ABORT for the peer, reports
   * `closed` and settles every pending send() as `discarded`.
   */
  close(): void {
    if (!this.isStopped) this.beginStop();
    this.setState(SCTP_STATE.CLOSED);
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
    // handler is harmless because receive() drops packets while stopped.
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
    if (this.isStopped || this.timer1At === undefined) return;
    if (
      this.associationState !== SCTP_STATE.COOKIE_WAIT &&
      this.associationState !== SCTP_STATE.COOKIE_ECHOED
    ) {
      return;
    }
    this.timer1At = this.rtoFromNow();
    this.resendTimer1Chunk();
  }

  /** Sends an ABORT; the state of the association does not change. */
  abort() {
    this.sendDirect([new AbortChunk()], SctpPacketKind.abort);
  }
}

/** A packet that waits for no other one. */
interface DirectPacket {
  readonly data: Buffer;
  readonly kind: number;
}

/** A message out of a stream: stream ID, PPID and payload. */
type StreamMessage = [number, number, Buffer];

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

    for (let i = 0; i < this.reassembly.length; i++) {
      const v = this.reassembly[i];
      if (v.tsn === chunk.tsn) throw new Error("duplicate chunk in reassembly");

      if (uint32Gt(v.tsn, chunk.tsn)) {
        this.reassembly.splice(i, 0, chunk);
        break;
      }
    }
  }

  /** Takes out every message that can be delivered now. */
  popMessages(): StreamMessage[] {
    const messages: StreamMessage[] = [];
    let message = this.popMessage();
    while (message) {
      messages.push(message);
      message = this.popMessage();
    }
    return messages;
  }

  /** Takes out the next message that can be delivered now. */
  popMessage(): StreamMessage | undefined {
    let pos = 0;
    let startPos = -1;
    let expectedTsn = 0;
    let ordered = false;
    while (pos < this.reassembly.length) {
      const chunk = this.reassembly[pos];
      if (startPos < 0) {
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
      } else if (chunk.tsn !== expectedTsn) {
        if (ordered) {
          break;
        } else {
          // The partial message is broken; this chunk may start the next one.
          startPos = -1;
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
        return [chunk.streamId, chunk.protocol, userData];
      }
      pos++;
      expectedTsn = tsnPlusOne(expectedTsn);
    }
    return undefined;
  }

  /**
   * Applies a FORWARD-TSN entry (RFC 3758 3.6): ordered messages with SSN up to
   * `ssn` are no longer waited for. Complete ones are returned for delivery in
   * order, incomplete ones are dropped, and the expected SSN moves past `ssn`
   * (never backwards, so a stale/duplicated entry is harmless).
   */
  forwardSequenceNumber(ssn: number) {
    const messages: StreamMessage[] = [];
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

    for (let i = 0; i < this.reassembly.length; i++) {
      const chunk = this.reassembly[i];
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

function tsnMinusOne(a: number) {
  return (a - 1 + SCTP_TSN_MODULO) % SCTP_TSN_MODULO;
}

/** Serial-number distance from `base` to `tsn` (RFC 1982), 0..2^32-1. */
function tsnDistance(base: number, tsn: number) {
  return (tsn - base + SCTP_TSN_MODULO) % SCTP_TSN_MODULO;
}

/** Sorts TSNs in serial-number order after `base`, so the order holds across a wrap. */
function sortTsns(tsns: Set<number>, base: number): number[] {
  const sorted: number[] = [];
  for (const tsn of tsns) sorted.push(tsn);
  return sorted.sort((a, b) => tsnDistance(base, a) - tsnDistance(base, b));
}

/** The TSNs of `tsns` after `last`. */
function tsnsAfter(tsns: Set<number>, last: number): Set<number> {
  const after = new Set<number>();
  for (const tsn of tsns) {
    if (uint32Gt(tsn, last)) after.add(tsn);
  }
  return after;
}

/** The keys of a map by stream ID, in ascending order. */
function sortedKeys<T>(map: Map<number, T>): number[] {
  const keys: number[] = [];
  map.forEach((_, key) => {
    keys.push(key);
  });
  return keys.sort((a, b) => a - b);
}

function reconfigResultName(result: number): string | undefined {
  switch (result) {
    case reconfigResult.SuccessNothingToDo:
      return "SuccessNothingToDo";
    case reconfigResult.Denied:
      return "Denied";
    case reconfigResult.ErrorWrongSSN:
      return "ErrorWrongSSN";
    case reconfigResult.ErrorRequestAlreadyInProgress:
      return "ErrorRequestAlreadyInProgress";
    case reconfigResult.BadSequenceNumber:
      return "BadSequenceNumber";
    default:
      return undefined;
  }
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

function reconfigChunkOf(param: StreamParam) {
  const chunk = new ReconfigChunk();
  chunk.params.push([param.type, param.bytes]);
  return chunk;
}
