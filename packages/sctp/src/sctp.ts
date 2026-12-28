// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * The SCTP association as a state machine: every protocol decision of werift's
 * SCTP is here, shared by the JavaScript `SCTP` (`socket.ts`) and the native
 * library (`native/slices/sctp.mts`). A host feeds it packets, sends, the time
 * and send failures, and takes out events, packets and the next deadline.
 *
 * This file has the inputs and outputs, the handshake and the timers; the
 * parts in `association/` have the rest, each with the state it works on:
 * `receiver`, `outboundData` (send queue, lifetimes), `sender` (SACK,
 * retransmission), `streamReset` and `transmission` (packets).
 */

import { randomBytes } from "crypto";
import { CongestionControl } from "./association/congestion";
import {
  type SctpAssociationOptions,
  SctpContext,
} from "./association/context";
import {
  SCTPSendPermissionRevokedError,
  SCTPStartCancelledError,
} from "./association/errors";
import {
  SACK_RECEIVED_EVENT,
  type SCTPConnectionState,
  type SctpEvent,
} from "./association/event";
import {
  createStateCookie,
  isStateCookieStale,
  isStateCookieValid,
  parseExtensionParams,
  pushExtensionParams,
  SCTP_STATE_COOKIE,
} from "./association/handshake";
import { OutboundData } from "./association/outboundData";
import { SctpPacketKind, sendFailureText } from "./association/packetKind";
import { DataReceiver } from "./association/receiver";
import { RttEstimator, SCTP_MAX_ASSOCIATION_RETRANS } from "./association/rtt";
import { DataSender } from "./association/sender";
import { StreamReset } from "./association/streamReset";
import { Transmission } from "./association/transmission";
import { tsnMinusOne } from "./association/tsn";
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
  ReconfigChunk,
  SackChunk,
  ShutdownAckChunk,
  ShutdownChunk,
  ShutdownCompleteChunk,
} from "./chunk";
import { SCTP_STATE } from "./const";
import { type FifoQueue, random32 } from "./imports/commonSansIo";
import type { OutgoingSSNResetRequestParam, StreamParam } from "./param";

export type {
  SCTPOptions,
  SctpAssociationOptions,
} from "./association/context";
export {
  SCTPSendPermissionRevokedError,
  SCTPStartCancelledError,
} from "./association/errors";
export type {
  SCTPConnectionState,
  SctpEvent,
  SctpMessageEvent,
  SctpSendResultEvent,
  SctpSignalEvent,
  SctpStateEvent,
  SctpStreamsResetEvent,
} from "./association/event";
export { SctpSendResult } from "./association/event";
export { InboundStream } from "./association/inboundStream";
export {
  DEFAULT_SCTP_MTU,
  dataChunkBookSize,
  maxPayloadSizeForMtu,
  validateSctpMtu,
} from "./association/mtu";
/** @internal Like the declaration, which the published types leave out. */
export { SctpPacketKind } from "./association/packetKind";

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

const MAX_STREAMS = 65535;
const SCTP_MAX_INIT_RETRANS = 8;
// RFC 9260 HB.interval recommended default is 30 seconds.
const SCTP_HEARTBEAT_INTERVAL = 30;

/** Timers in the order they run when they are due at the same time. */
const TIMER_NONE = 0;
const TIMER_T1 = 1;
const TIMER_T2 = 2;
const TIMER_RECONFIG = 3;
const TIMER_T3 = 4;
const TIMER_EXPIRY = 5;
const TIMER_HEARTBEAT = 6;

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
  started = false;
  isServer: boolean;
  private wasEstablished = false;
  private _peerAbortCauseCode?: number | null;
  private startHandedOff = false;
  private _startCancellationError?: Error;
  /** An INIT from the peer was accepted (answered with INIT_ACK). */
  private receivedInit = false;

  private hmacKey = randomBytes(16);
  private localVerificationTag = random32();

  remoteExtensions: number[] = [];
  _inboundStreamsMax = MAX_STREAMS;
  _outboundStreamsCount = MAX_STREAMS;
  /** Reused chunk list of the synchronous per-packet parse. */
  private readonly receiveChunks: Chunk[] = [];
  /** Depth of synchronous handleData calls sharing this association. */
  private receiveChunksDepth = 0;
  /** The packet whose next chunks wait for the microtasks (`yieldPacket`, `resumeReceive`). */
  private yieldedPacket?: PartlyReceivedPacket;
  /** The host holds the transmission a SACK allows (see holdSackTransmission). */
  private sackTransmissionHeld = false;

  // timers: when each one is due on the monotonic clock, undefined when it
  // does not run
  /**t1 is wait for initAck or cookieAck */
  private timer1At?: number;
  private timer1Chunk?: Chunk;
  private timer1Failures = 0;
  /**t2 is wait for shutdown */
  private timer2At?: number;
  private timer2Chunk?: Chunk;
  private timer2Failures = 0;
  private timerHeartbeatAt?: number;
  private heartbeatInterval = SCTP_HEARTBEAT_INTERVAL;
  /** The `SctpPacketKind` of the packet pollPacket() returned last. */
  polledPacketKind: number = SctpPacketKind.transmission;

  private readonly context: SctpContext;
  private readonly rtt: RttEstimator;
  private readonly congestion: CongestionControl;
  private readonly receiver: DataReceiver;
  private readonly outbound: OutboundData;
  private readonly sender: DataSender;
  private readonly reset: StreamReset;
  private readonly transmission: Transmission;

  constructor(options: SctpAssociationOptions = {}) {
    this.port = options.port ?? 5000;
    this.isServer = options.isServer ?? true;
    // Each part knows only the ones made before it.
    const context = new SctpContext(options);
    const rtt = new RttEstimator(context);
    const congestion = new CongestionControl(context.maxPayloadSize);
    const receiver = new DataReceiver(context);
    const outbound = new OutboundData(context, congestion);
    const sender = new DataSender(context, rtt, congestion, outbound);
    const reset = new StreamReset(context, rtt, receiver, outbound, sender);
    this.context = context;
    this.rtt = rtt;
    this.congestion = congestion;
    this.receiver = receiver;
    this.outbound = outbound;
    this.sender = sender;
    this.reset = reset;
    this.transmission = new Transmission(
      context,
      receiver,
      congestion,
      outbound,
      sender,
      reset,
    );
  }

  // # the state of the parts that a host sees

  get associationState(): SCTP_STATE {
    return this.context.associationState;
  }
  set associationState(value: SCTP_STATE) {
    this.context.associationState = value;
  }

  get state(): SCTPConnectionState {
    return this.context.state;
  }
  set state(value: SCTPConnectionState) {
    this.context.state = value;
  }

  /**
   * Whether the peer announced PR-SCTP in its INIT / INIT-ACK (Forward-TSN-
   * Supported parameter, or FORWARD-TSN in Supported Extensions). Until it
   * does, messages are not abandoned by `expiry` / `maxRetransmits` and no
   * FORWARD-TSN is sent: they are delivered reliably (RFC 3758 §3.3).
   * @see tests/maxRetransmits.test.ts "a peer that did not announce PR-SCTP gets maxRetransmits: 0 messages reliably and no FORWARD-TSN"
   */
  get remotePartialReliability(): boolean {
    return this.context.remotePartialReliability;
  }
  set remotePartialReliability(value: boolean) {
    this.context.remotePartialReliability = value;
  }

  get isStopped(): boolean {
    return this.context.isStopped;
  }

  get mtu(): number {
    return this.context.mtu;
  }

  get _inboundStreamsCount(): number {
    return this.receiver._inboundStreamsCount;
  }
  set _inboundStreamsCount(value: number) {
    this.receiver._inboundStreamsCount = value;
  }

  /** A SACK is owed at the end of this event-loop turn (scheduleSack). */
  get sackAtTurnEnd(): boolean {
    return this.receiver.sackAtTurnEnd;
  }

  /** Counts the times a SACK was scheduled, so a host can tell them apart. */
  get sackTurn(): number {
    return this.receiver.sackTurn;
  }

  /**
   * DATA chunks waiting to be transmitted for the first time.
   * @internal
   * @deprecated Internal send queue; its type and contents may change without
   * notice and it becomes private in v0.30.0. Use the value `SCTP.send`
   * resolves with ({@link SctpSendResult}) to know when a message left it, or
   * `RTCDataChannel.bufferedAmount` / `bufferedamountlow` in werift.
   */
  get outboundQueue(): FifoQueue<DataChunk> {
    return this.outbound.outboundQueue;
  }

  /** The ID the next send() returns, and its `sendResult` event carries. */
  get nextSendId(): number {
    return this.outbound.nextSendId;
  }

  /**初期TSNと同じ値に初期化される単調に増加する数です. これは、新しいre-configuration requestパラメーターを送信するたびに1ずつ増加します */
  get reconfigRequestSeq(): number {
    return this.reset.reconfigRequestSeq;
  }
  set reconfigRequestSeq(value: number) {
    this.reset.reconfigRequestSeq = value;
  }

  /**このフィールドは、incoming要求のre-configuration requestシーケンス番号を保持します. 他の場合では、次に予想されるre-configuration requestシーケンス番号から1を引いた値が保持されます */
  get reconfigResponseSeq(): number {
    return this.reset.reconfigResponseSeq;
  }
  set reconfigResponseSeq(value: number) {
    this.reset.reconfigResponseSeq = value;
  }

  get reconfigRequest(): OutgoingSSNResetRequestParam | undefined {
    return this.outbound.reconfigRequest;
  }
  set reconfigRequest(value: OutgoingSSNResetRequestParam | undefined) {
    this.outbound.reconfigRequest = value;
  }

  get reconfigQueue(): number[] {
    return this.reset.reconfigQueue;
  }
  set reconfigQueue(value: number[]) {
    this.reset.reconfigQueue = value;
  }

  /**
   * Monotonic milliseconds for elapsed time (the timers, RTT samples). The
   * wall clock may jump backwards or forwards (time synchronization), which
   * would stall or rush retransmission; it is only used for the absolute
   * lifetime (`expiry`) of a message.
   * Test: tests/sctp.test.ts "T3 は壁時計が%s RTO どおりに満了して再送する (%s ms)"
   */
  monotonicNow(): number {
    return this.context.monotonicNow();
  }

  // # outputs

  /** Takes the oldest event out. */
  pollEvent(): SctpEvent | undefined {
    return this.context.pollEvent();
  }

  /** Whether {@link pollEvent} has an event. */
  get hasEvent(): boolean {
    return this.context.hasEvent;
  }

  /**
   * Whether {@link pollPacket} has something to do: a packet, or a
   * transmission to go on with, which may also only end.
   */
  get hasPacketWork(): boolean {
    return this.context.hasPacketWork;
  }

  /**
   * Takes the next packet out; see `polledPacketKind` for what it is. A
   * transmission packet is built now, from the current state, and T3-rtx
   * starts with it: DATA handed over is in flight even while the lower layer
   * still holds it. Building one can also end sends and transmissions, so
   * events may be ready afterwards, also when there is no packet.
   */
  pollPacket(): Buffer | undefined {
    const direct = this.context.takeDirectPacket();
    if (direct !== undefined) {
      this.polledPacketKind = direct.kind;
      return direct.data;
    }
    const packet = this.transmission.pollPacket();
    if (packet) this.polledPacketKind = SctpPacketKind.transmission;
    return packet;
  }

  /**
   * The transmission packet taken out was handed over (or lost): the next one
   * may be built. Nothing to call for the other kinds.
   */
  packetSent(): void {
    this.context.packetPending = false;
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
    this.context.log?.(sendFailureText(kind), error.message);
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

  /**
   * `chunk` alone in a packet, for a host that sends it itself; undefined on a
   * closed association.
   */
  serializeChunk(chunk: Chunk): Buffer | undefined {
    if (
      this.context.state !== "closed" &&
      this.context.remotePort === undefined
    ) {
      throw new Error("invalid remote port");
    }
    return this.context.serialize([chunk], SctpPacketKind.transmission);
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
    streamId: number,
    ppId: number,
    userData: Buffer,
    expiry: number | undefined,
    maxRetransmits: number | undefined,
    ordered: boolean,
  ): number {
    return this.outbound.send(
      streamId,
      ppId,
      userData,
      expiry,
      maxRetransmits,
      ordered,
    );
  }

  /** Returns whether it started a transmission. */
  transmitIfNeeded(): boolean {
    return this.transmission.transmitIfNeeded();
  }

  receiveForwardTsnChunk(chunk: ForwardTsnChunk): void {
    this.receiver.receiveForwardTsnChunk(chunk);
  }

  /** Resets our outgoing streams `streamIds` (RFC 6525). */
  resetStreams(streamIds: readonly number[]): void {
    this.reset.resetStreams(streamIds);
  }

  /**
   * A reset of outgoing stream `streamId` is queued or waits for the peer's
   * response (RFC 6525).
   * @see tests/reconfig.test.ts "the requester sees outgoing, the peer incoming; pending until the peer answers"
   */
  isOutgoingResetPending(streamId: number): boolean {
    return this.reset.isOutgoingResetPending(streamId);
  }

  /**
   * Asks for a new Outgoing SSN Reset Request for the streams in
   * reconfigQueue. It goes into the first packet of the next transmission
   * (after COOKIE ACK / SACK / FORWARD-TSN, before DATA), as dcsctp bundles
   * it; the Re-configuration timer starts once that packet is sent. A request
   * asked for while a transmission runs goes in its next round.
   */
  transmitReconfigRequest(): void {
    this.reset.transmitReconfigRequest();
  }

  sendReconfigParam(param: StreamParam): void {
    this.reset.sendReconfigParam(param);
  }

  // # time

  /**
   * When to call {@link handleTimeout}, on the monotonic clock; undefined when
   * nothing waits. A SACK owed at the end of the turn is due at once: call it
   * when the packets that are already there have been received.
   */
  get nextTimeoutAt(): number | undefined {
    if (this.receiver.sackAtTurnEnd) return this.receiver.lastDataAt;
    return this.nextTimerAt;
  }

  /** {@link nextTimeoutAt} without the SACK, for a host with event-loop turns. */
  get nextTimerAt(): number | undefined {
    // Nothing is due any more once a stop began: it only hands over its ABORT.
    // Test: tests/associationTimers.test.ts "no timer waits while the ABORT of a stop() is pending in the transport"
    if (this.context.isStopped) return undefined;
    // Asked after every operation, so without the loop of earliestTimer().
    let at = this.timerHeartbeatAt;
    const t3 = this.sender.timer3At;
    if (t3 !== undefined && (at === undefined || t3 < at)) at = t3;
    const expiry = this.outbound.outboundExpiryTimerAt;
    if (expiry !== undefined && (at === undefined || expiry < at)) at = expiry;
    const reconfig = this.reset.timerReconfigAt;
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
        return this.sender.timer3At;
      case TIMER_RECONFIG:
        return this.reset.timerReconfigAt;
      case TIMER_EXPIRY:
        return this.outbound.outboundExpiryTimerAt;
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
    if (!this.receiver.sackAtTurnEnd) return;
    this.receiver.sackAtTurnEnd = false;
    this.receiver.sendSack();
  }

  /**
   * Runs the timers that are due, the one due first first and in a fixed order
   * among equals (T1, T2, RE-CONFIG, T3, message expiry, heartbeat), each once.
   *
   * @param reached A time that has certainly come: a host timer set for it
   * fired, whatever fraction of a millisecond the clock still lacks.
   */
  handleTimers(reached?: number): void {
    const clock = this.context.monotonicNow();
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
          this.sender.timer3Expired();
          break;
        case TIMER_RECONFIG:
          this.timerReconfigExpired();
          break;
        case TIMER_EXPIRY:
          this.outbound.outboundExpiryExpired();
          break;
        default:
          this.timerHeartbeatExpired();
          break;
      }
    }
  }

  get maxChannels() {
    if (this.receiver._inboundStreamsCount > 0) {
      return Math.min(
        this.receiver._inboundStreamsCount,
        this._outboundStreamsCount,
      );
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
    if (this.context.isStopped) return undefined;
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
      if (this.context.isStopped) return undefined;
      this.receiver.sackHasNewDataInPacket = false;
      for (let i = 0; i < chunks.length; i++) {
        this.receiver.messageDelivered = false;
        const result = this.receiveChunk(chunks[i]);
        const last = i + 1 === chunks.length;
        if (result === CHUNK_DISCARD && !last) return undefined;
        if (
          (result === CHUNK_YIELD || this.receiver.messageDelivered) &&
          (!last || this.receiver.deferredReset)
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
      if (this.context.isStopped) return undefined;
      this.receiveUntil(packet, true);
      if (packet.discarded) return undefined;
      if (packet.next < packet.chunks.length) return this.yieldPacket(packet);
    }
    if (this.receiver.deferredReset && !packet.resetTurn) {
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
    this.receiver.messageDelivered = false;
    while (packet.next < packet.chunks.length && !this.context.isStopped) {
      // Advanced first: a chunk that throws is not processed again.
      const chunk = packet.chunks[packet.next++];
      const result = this.receiveChunk(chunk);
      if (result === CHUNK_DISCARD && packet.next < packet.chunks.length) {
        packet.discarded = true;
        return;
      }
      if (
        untilDelivery &&
        (result === CHUNK_YIELD || this.receiver.messageDelivered)
      ) {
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
      !this.context.isStopped
    ) {
      try {
        this.receiveUntil(packet, false);
      } catch (error) {
        // The packet handed over now has nothing to do with it.
        // Test: tests/receiveTurn.test.ts "a chunk that throws while a paused packet is finished costs neither the chunks behind it nor the next packet"
        this.context.log?.("receive packet failed", (error as Error).message);
      }
    }
  }

  /** After the last chunk of a packet. */
  private finishReceive() {
    // Messages of this packet are delivered by now, so the last message before
    // the reset boundary reaches the application before the reset does.
    this.reset.maybePerformDeferredReset();
    this.receiver.scheduleSackAfterReceive();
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
        this.receiver.receiveDataChunk(chunk as DataChunk);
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
        this.receiver.receiveForwardTsnChunk(chunk as ForwardTsnChunk);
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
        this.context.log?.("ErrorChunk", (chunk as ErrorChunk).descriptions);
        return CHUNK_DONE;
      case ShutdownCompleteChunk.type:
        if (this.context.associationState != SCTP_STATE.SHUTDOWN_ACK_SENT)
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

          this.context.log?.("receive init", init);
          // Take the peer's initial TSN only before the handshake got past
          // it (CLOSED / COOKIE-WAIT). In COOKIE-ECHOED our INIT_ACK handling
          // already took it, and once ESTABLISHED a delayed duplicate INIT
          // must not rewind the cumulative TSN of DATA received since.
          // A different initiate tag is a restarted peer: start its TSNs over.
          if (
            this.context.associationState === SCTP_STATE.CLOSED ||
            this.context.associationState === SCTP_STATE.COOKIE_WAIT ||
            init.initiateTag !== this.context.remoteVerificationTag
          ) {
            this.receiver.restart(init.initialTsn);
            this.reset.restartResponses(init.initialTsn);
            this.reset.forgetLastResult();
          }
          this.context.remoteVerificationTag = init.initiateTag;
          this.congestion.ssthresh = init.advertisedRwnd;
          this.sender.peerAdvertisedRwnd = init.advertisedRwnd;
          this.getExtensions(init.params);

          this.receiver._inboundStreamsCount = Math.min(
            init.outboundStreams,
            this._inboundStreamsMax,
          );
          this._outboundStreamsCount = Math.min(
            this._outboundStreamsCount,
            init.inboundStreams,
          );

          const ack = new InitAckChunk();
          ack.initiateTag = this.localVerificationTag;
          ack.advertisedRwnd = this.receiver.advertisedRwnd;
          ack.outboundStreams = this._outboundStreamsCount;
          ack.inboundStreams = this.receiver._inboundStreamsCount;
          ack.initialTsn = this.initialTsn();
          pushExtensionParams(ack.params);

          ack.params.push([
            SCTP_STATE_COOKIE,
            createStateCookie(this.hmacKey, this.context.now()),
          ]);
          this.context.log?.("send initAck", ack);
          // A failed send is packet loss unless the permission was revoked:
          // the peer's T1 retransmits INIT and a new INIT_ACK is sent then.
          this.context.sendDirect([ack], SctpPacketKind.initAck);
        }
        break;
      case InitAckChunk.type:
        {
          if (this.context.associationState != SCTP_STATE.COOKIE_WAIT)
            return true;

          const initAck = chunk as InitAckChunk;
          this.timer1Cancel();
          this.receiver.lastReceivedTsn = tsnMinusOne(initAck.initialTsn);
          this.reset.restartResponses(initAck.initialTsn);
          this.context.remoteVerificationTag = initAck.initiateTag;
          this.congestion.ssthresh = initAck.advertisedRwnd;
          this.sender.peerAdvertisedRwnd = initAck.advertisedRwnd;
          this.getExtensions(initAck.params);

          this.receiver._inboundStreamsCount = Math.min(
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
          this.transmission.cookieEchoData = undefined;
          this.transmitCookieEcho();
        }
        break;
      case HeartbeatChunk.type:
        {
          const ack = new HeartbeatAckChunk();
          ack.params = (chunk as HeartbeatChunk).params;
          this.context.sendDirect([ack], SctpPacketKind.heartbeatAck);
        }
        break;
      case ShutdownChunk.type:
        {
          this.timer2Cancel();
          this.setState(SCTP_STATE.SHUTDOWN_RECEIVED);
          const ack = new ShutdownAckChunk();
          this.context.sendDirect([ack], SctpPacketKind.shutdownAck);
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
                this.context.associationState === SCTP_STATE.ESTABLISHED)
            )
          ) {
            return false;
          }
          const data = chunk as CookieEchoChunk;
          const cookie = data.body!;
          if (!isStateCookieValid(this.hmacKey, cookie)) {
            this.context.log?.("x State cookie is invalid");
            return false;
          }
          if (isStateCookieStale(cookie, this.context.now())) {
            const error = new ErrorChunk(0, undefined);
            error.params.push([
              ErrorChunk.CODE.StaleCookieError,
              Buffer.alloc(8),
            ]);
            this.context.sendDirect([error], SctpPacketKind.error);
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
          this.transmission.cookieAckPending = true;
          if (this.context.associationState !== SCTP_STATE.ESTABLISHED) {
            // Hold transmit() over the connected event so its DATA joins the
            // COOKIE_ACK.
            this.context.transmitHeld = true;
            this.setState(SCTP_STATE.ESTABLISHED);
            this.context.transmitHeld = false;
            // DATA our own COOKIE_ECHO carried (an INIT collision) is still
            // in flight and needs T3-rtx, as after a COOKIE_ACK.
            this.sender.ensureTimer3ForFlight();
          }
          this.context.transmit();
        }
        break;
      case CookieAckChunk.type:
        {
          if (this.context.associationState != SCTP_STATE.COOKIE_ECHOED)
            return true;
          this.timer1Cancel();
          this.setState(SCTP_STATE.ESTABLISHED);
          this.sender.ensureTimer3ForFlight();
          // DATA held back while COOKIE_ECHOED (only the COOKIE ECHO packet
          // may be outstanding, RFC 9260 §5.1) goes out now.
          if (this.transmission.hasPendingTransmission()) {
            this.context.transmit();
          }
        }
        break;
      // extensions
      case ReconfigChunk.type:
        {
          if (this.context.associationState != SCTP_STATE.ESTABLISHED)
            return true;
          const reconfig = chunk as ReconfigChunk;
          for (const [type, body] of reconfig.params) {
            this.reset.receiveReconfigParam(type, body);
          }
        }
        break;
    }
    return true;
  }

  private getExtensions(params: [number, Buffer][]) {
    // Every INIT / INIT-ACK states the peer's capabilities anew (a restarted
    // peer may no longer support PR-SCTP), so nothing carries over.
    const peer = parseExtensionParams(params);
    this.context.remotePartialReliability = peer.partialReliability;
    this.remoteExtensions = peer.chunkTypes;
    // The outbound expiry timer stops while PR-SCTP is off; messages queued
    // with a lifetime before the handshake need it again now.
    if (peer.partialReliability) this.outbound.armExpiryOfWaiting();
  }

  /** Returns whether it started a transmission. */
  private receiveSackChunk(chunk: SackChunk): boolean {
    const isResetWaiting = this.reset.isWaitingForData;
    if (!this.sender.acknowledge(chunk)) return false;
    if (isResetWaiting) this.reset.retryAcknowledged();
    this.sackTransmissionHeld = false;
    this.context.pushEvent(SACK_RECEIVED_EVENT);
    if (this.sackTransmissionHeld) {
      this.sackTransmissionHeld = false;
      return true;
    }
    return this.transmission.transmitIfNeeded();
  }

  /**
   * On a `sackReceived` event taken out in `onOutput`: the host calls
   * {@link transmitIfNeeded} itself, later.
   */
  holdSackTransmission(): void {
    this.sackTransmissionHeld = true;
  }

  /**t1 is wait for initAck or cookieAck */
  private timer1Start(chunk: Chunk) {
    if (this.timer1At !== undefined) throw new Error("T1 is running");
    this.timer1Chunk = chunk;
    this.timer1Failures = 0;
    this.timer1At = this.rtt.rtoFromNow();
  }

  private timerReconfigExpired() {
    if (!this.reset.handleReconfigTimeout()) this.setState(SCTP_STATE.CLOSED);
  }

  private timer1Expired() {
    // An expired deadline goes first, whatever follows: one that stays in the
    // past would make the host call handleTimeout() for ever.
    this.timer1At = undefined;
    if (this.context.isStopped) return;
    this.timer1Failures++;
    if (this.timer1Failures > SCTP_MAX_INIT_RETRANS) {
      this.setState(SCTP_STATE.CLOSED);
      return;
    }
    this.timer1At = this.rtt.rtoFromNow();
    this.resendTimer1Chunk();
  }

  /** Sends the COOKIE ECHO that T1 is running for, with the DATA of the first. */
  private transmitCookieEcho() {
    const echo = this.timer1Chunk;
    if (echo instanceof CookieEchoChunk) this.transmission.sendCookieEcho(echo);
  }

  /** Resends the INIT, or the COOKIE ECHO, that T1 is running for. */
  private resendTimer1Chunk() {
    const chunk = this.timer1Chunk;
    if (!chunk) return;
    if (
      chunk instanceof CookieEchoChunk &&
      this.context.associationState === SCTP_STATE.COOKIE_ECHOED
    ) {
      // Resent in a packet with the DATA bundled with the first one.
      this.transmitCookieEcho();
      return;
    }
    this.context.sendDirect([chunk], SctpPacketKind.timer1);
  }

  private timer1Cancel() {
    if (this.timer1At !== undefined) {
      this.timer1At = undefined;
      this.timer1Chunk = undefined;
    }
    this.transmission.cookieEchoData = undefined;
  }

  /**t2 is wait for shutdown */
  private t2Start(chunk: Chunk) {
    if (this.timer2At !== undefined) throw new Error("T2 is running");
    this.timer2Chunk = chunk;
    this.timer2Failures = 0;
    this.timer2At = this.rtt.rtoFromNow();
  }

  private timer2Expired() {
    // An expired deadline goes first, whatever follows: one that stays in the
    // past would make the host call handleTimeout() for ever.
    this.timer2At = undefined;
    if (this.context.isStopped) return;
    this.timer2Failures++;
    if (this.timer2Failures > SCTP_MAX_ASSOCIATION_RETRANS) {
      this.setState(SCTP_STATE.CLOSED);
      return;
    }
    this.timer2At = this.rtt.rtoFromNow();
    const chunk = this.timer2Chunk;
    if (chunk) this.context.sendDirect([chunk], SctpPacketKind.timer2);
  }

  private timer2Cancel() {
    if (this.timer2At !== undefined) {
      this.timer2At = undefined;
      this.timer2Chunk = undefined;
    }
  }

  private heartbeatStart() {
    if (
      this.timerHeartbeatAt !== undefined ||
      this.context.associationState !== SCTP_STATE.ESTABLISHED
    ) {
      return;
    }
    // RFC 9260 heartbeat timer is based on RTO + HB.interval for idle paths.
    this.timerHeartbeatAt =
      this.context.monotonicNow() +
      Math.floor((this.rtt.rto + this.heartbeatInterval) * 1000);
  }

  private heartbeatCancel() {
    this.timerHeartbeatAt = undefined;
  }

  private timerHeartbeatExpired() {
    this.timerHeartbeatAt = undefined;
    if (this.context.associationState !== SCTP_STATE.ESTABLISHED) return;

    if (
      this.outbound.flightSize === 0 &&
      this.outbound.outboundQueue.length === 0
    ) {
      const heartbeat = new HeartbeatChunk();
      const heartbeatTime = Buffer.allocUnsafe(4);
      heartbeatTime.writeUInt32BE(Math.floor(this.context.now() / 1000), 0);
      heartbeat.params.push([1, heartbeatTime]);
      this.context.sendDirect([heartbeat], SctpPacketKind.heartbeat);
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

  setRemotePort(port: number) {
    this.context.remotePort = port;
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
      if (this.context.isStopped) return;
      // Keep "connected" when the peer's INIT already established it.
      if (this.context.associationState !== SCTP_STATE.ESTABLISHED) {
        this.setConnectionState("connecting");
      }

      if (remotePort) {
        this.setRemotePort(remotePort);
      }

      // The peer's INIT may already have established the association
      // before start(); a new INIT would reset it.
      if (
        !this.isServer &&
        this.context.associationState === SCTP_STATE.CLOSED
      ) {
        this.init();
      }
    }
  }

  /** CLOSED or COOKIE-WAIT: the peer's Initial TSN may still change. */
  private get isBeforeHandshake(): boolean {
    return (
      this.context.associationState === SCTP_STATE.CLOSED ||
      this.context.associationState === SCTP_STATE.COOKIE_WAIT
    );
  }

  /** Waiting for INIT_ACK / COOKIE_ACK of our own INIT. */
  private get isInitiating(): boolean {
    return (
      this.context.associationState === SCTP_STATE.COOKIE_WAIT ||
      this.context.associationState === SCTP_STATE.COOKIE_ECHOED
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
      this.context.isStopped ||
      this.receivedInit ||
      this.context.associationState !== SCTP_STATE.CLOSED
    ) {
      return false;
    }
    this.context.log?.("passive side sends fallback INIT");
    this.init();
    return true;
  }

  private init() {
    const init = new InitChunk();
    init.initiateTag = this.localVerificationTag;
    init.advertisedRwnd = this.receiver.advertisedRwnd;
    init.outboundStreams = this._outboundStreamsCount;
    init.inboundStreams = this._inboundStreamsMax;
    init.initialTsn = this.initialTsn();
    pushExtensionParams(init.params);
    this.context.log?.("send init", init);

    // # start T1 timer and enter COOKIE-WAIT state
    // Before handing INIT off, so an INIT_ACK that arrives while the send is
    // still pending is not dropped by the COOKIE_WAIT guard, and a failed
    // send is packet loss that T1 retransmits (or closes after max retries).
    this.timer1Start(init);
    this.setState(SCTP_STATE.COOKIE_WAIT);
    // Except when its permission was revoked (packetFailed).
    this.context.sendDirect([init], SctpPacketKind.init);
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
    return this.wasEstablished
      ? this.outbound.localTsn
      : this.reset.reconfigRequestSeq;
  }

  setState(state: SCTP_STATE) {
    if (state != this.context.associationState) {
      this.context.associationState = state;
    }
    if (state === SCTP_STATE.ESTABLISHED) {
      this.wasEstablished = true;
      this.context.isStopping = false;
      this.context.isClosed = false;
      this.setConnectionState("connected");
      this.heartbeatStart();
      // A reset asked before the handshake ended goes out with the next
      // transmission, which every caller of this starts.
      // Test: tests/associationTimers.test.ts "a reset asked before the handshake is sent once connected (%s)"
      if (
        this.reset.reconfigQueue.length > 0 &&
        !this.outbound.reconfigRequest
      ) {
        this.reset.reconfigRequestWanted = true;
      }
    } else if (state === SCTP_STATE.CLOSED) {
      this.context.isClosed = true;
      this.timer1Cancel();
      this.timer2Cancel();
      this.sender.timer3Cancel();
      this.reset.timerReconfigCancel();
      this.heartbeatCancel();
      this.outbound.outboundExpiryCancel();
      this.receiver.cancelSackAtTurnEnd();
      // Drop a deferred incoming stream reset and the DATA held for it.
      this.receiver.deferredReset = undefined;
      // Reported once: a second close(), or a stop() of a closed association,
      // changes nothing.
      // Test: tests/associationTimers.test.ts "closed is reported once"
      if (this.context.state !== "closed") this.setConnectionState("closed");
      this.outbound.releaseSendWaiters();
    }
  }

  setConnectionState(state: SCTPConnectionState) {
    this.context.state = state;
    this.context.log?.("setConnectionState", state);
    this.context.pushEvent({ type: "state", state });
  }

  /**
   * First half of a stop: nothing is received or sent any more, except the
   * ABORT it queues unless the association is CLOSED. {@link setState} with
   * CLOSED, once the ABORT was handed over, is the second half.
   * @returns whether it queued an ABORT.
   */
  beginStop(): boolean {
    this.context.isStopping = true;
    this.receiver.cancelSackAtTurnEnd();
    if (this.context.associationState === SCTP_STATE.CLOSED) return false;
    this.abort();
    return true;
  }

  /**
   * Ends the association at once: queues an ABORT for the peer, reports
   * `closed` and settles every pending send() as `discarded`.
   */
  close(): void {
    if (!this.context.isStopped) this.beginStop();
    this.setState(SCTP_STATE.CLOSED);
  }

  /**
   * Abort a pre-established association without waiting for T1. This is used
   * by early WebRTC paths when their permission or carrier generation is
   * revoked; an authenticated retry can then allocate a new SCTP instance.
   */
  cancelStart(error: Error = new SCTPStartCancelledError()): boolean {
    if (this.context.associationState === SCTP_STATE.ESTABLISHED) return false;
    // The peer may already be ESTABLISHED and will not send a new INIT.
    if (this.startHandedOff) return false;
    this._startCancellationError = error;
    this.context.isStopping = true;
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
    if (this.context.isStopped || this.timer1At === undefined) return;
    if (
      this.context.associationState !== SCTP_STATE.COOKIE_WAIT &&
      this.context.associationState !== SCTP_STATE.COOKIE_ECHOED
    ) {
      return;
    }
    this.timer1At = this.rtt.rtoFromNow();
    this.resendTimer1Chunk();
  }

  /** Sends an ABORT; the state of the association does not change. */
  abort() {
    this.context.sendDirect([new AbortChunk()], SctpPacketKind.abort);
  }
}
