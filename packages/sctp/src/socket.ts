import { nextTick } from "process";
import { isUint8Array } from "util/types";
import type { Chunk, ForwardTsnChunk } from "./chunk";
import { SCTP_STATE } from "./const";
import { createEventsFromList } from "./helper";
import {
  debug,
  Event,
  type ImmediateUdpSend,
  isImmediateUdpSend,
} from "./imports/common";
import type { StreamParam } from "./param";
import {
  type PartlyReceivedPacket,
  type SCTPConnectionState,
  type SCTPOptions,
  SctpAssociation,
  SctpPacketKind,
  SctpSendResult,
} from "./sctp";
import type { Transport } from "./transport";

/**
 * The JavaScript side of an SCTP association. Every protocol decision is in
 * {@link SctpAssociation} (`sctp.ts`), which the native library shares. Here is
 * only what needs JavaScript: the `Transport`, the `Event`s, Promises, the Node
 * timers, the pause for microtasks between two messages, and the conversion of
 * loosely typed `send()` arguments. Don't add protocol logic: it would be
 * missing from the native library. `tests/layering.test.ts` checks that this
 * file imports no chunk, parameter or bundling code at run time.
 */

const log = debug("werift/sctp/sctp");

/**
 * An exception thrown by a subscriber of `onReceive` is logged and does not
 * reach the packet processing that called it, whatever chunk the message came
 * from: the rest of the packet and its SACK are still processed, and the next
 * subscribers still run. The message counts as delivered (its TSN is acked).
 * Test: tests/receiveListenerError.test.ts "a throwing onReceive subscriber does not stop the rest of the packet or its SACK"
 */
const onReceiveListenerError = (error: unknown) => {
  log("onReceive listener failed", errorMessage(error));
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SCTPConnectionStates = [
  "new",
  "closed",
  "connected",
  "connecting",
] as const satisfies readonly SCTPConnectionState[];

/**
 * Resolves once every microtask queued so far, and the ones they queue, ran:
 * what happens anyway between two datagrams. A `nextTick` callback set from
 * synchronous code runs before the microtasks, hence the microtask first.
 */
const microtasksDrained = () =>
  new Promise<void>((resolve) => queueMicrotask(() => nextTick(resolve)));

const ignore = () => {};

/** For an exception whose caller gets another one, or that has no caller. */
const logUnthrown = (error: unknown) =>
  log("exception not thrown", errorMessage(error));

/**
 * The payload to queue. The type is `Buffer`, but JavaScript callers may pass
 * a plain Uint8Array: its bytes are copied, as `Uint8Array.prototype.slice`
 * did when messages were cut into chunks. Anything else throws here, before a
 * TSN is assigned: a chunk that cannot be serialized would block its stream.
 * An empty value of any type has no bytes, as before (`""`, `[]`).
 * Test: tests/sendInput.test.ts "a plain Uint8Array is delivered and its bytes are taken at send()"
 * Test: tests/sendInput.test.ts "an unsupported userData rejects and does not block later messages (%s)"
 */
const toPayload = (userData: Buffer): Buffer => {
  if (Buffer.isBuffer(userData)) return userData;
  if (isUint8Array(userData)) return Buffer.from(userData);
  // `null` and `undefined` throw a TypeError here.
  if ((userData as Buffer).length === 0) return Buffer.alloc(0);
  throw new TypeError("userData must be a Buffer or Uint8Array");
};

/**
 * What untyped JavaScript passes as a number, as `Buffer.writeUInt16BE` would
 * read it: `undefined` is NaN (and becomes 0). What has no number (a Symbol,
 * an object without a primitive value) becomes -1, which no field can hold.
 */
const toNumber = (value: unknown): number => {
  if (typeof value === "number") return value;
  try {
    return Number(value);
  } catch {
    return -1;
  }
};

/** Who waits for the `sendResult` event of a send. */
interface SendCallback {
  readonly id: number;
  readonly resolve: (result: SctpSendResult) => void;
  /** The result is reported in a microtask (sendWithCallback). */
  readonly deferred: boolean;
}

/**
 * What an operation on the association left for its caller: the sends (and the
 * transmission) it began that are still pending in the lower layer, and the
 * first exception.
 */
interface Outcome {
  pending: Promise<void>[];
  /** Thrown by a subscriber, or by `onSackReceived`. */
  listenerError?: HeldError;
  /** Thrown while a transmission ran. */
  transmitError?: HeldError;
}

/** Wrapped, since `undefined` can be thrown too. */
interface HeldError {
  readonly error: unknown;
}

export class SCTP {
  public transport: Transport;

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
  /** When it returns a promise, what the SACK allows is sent after it. */
  onSackReceived: () => void | Promise<void> = () => {};

  private readonly association: SctpAssociation;
  /** The send that runs now: most get their result before it returns. */
  private currentSend?: SendCallback;
  /** The other sends that wait for their result, by ID. */
  private readonly sendCallbacks = new Map<number, SendCallback>();
  /** Of the operation that runs now; undefined while it left nothing. */
  private outcome?: Outcome;
  /** An operation runs: one inside it leaves the timers to it. */
  private operating = false;
  /** continueTransmission() runs the association: it awaits the next send. */
  private continuing = false;
  /** The send continueTransmission() awaits next. */
  private continuedSend?: Promise<void>;
  /** One Node timer for every timer of the association. */
  private timer?: NodeJS.Timeout;
  /** When `timer` fires, on the clock of the association. */
  private timerAt = 0;
  /** Sends the SACK owed at the end of this event-loop turn. */
  private turnEnd?: NodeJS.Immediate;
  /** `sackTurn` of the SACK `turnEnd` was set for. */
  private turnEndOf = 0;

  constructor(transport: Transport, port = 5000, options: SCTPOptions = {}) {
    this.transport = transport;
    this.association = new SctpAssociation({
      port,
      mtu: options.mtu,
      log,
      onOutput: () => this.takeOutputs(),
    });
    this.transport.onData = (buf) => {
      const receiving = this.handleData(buf);
      if (receiving) {
        receiving.catch((error) => {
          log("receive packet failed", errorMessage(error));
        });
      }
    };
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

  static getCapabilities() {
    return new RTCSctpCapabilities(65536);
  }

  // # state of the association

  get port() {
    return this.association.port;
  }
  set port(port: number) {
    this.association.port = port;
  }
  get associationState() {
    return this.association.associationState;
  }
  set associationState(state: SCTP_STATE) {
    this.association.associationState = state;
  }
  get started() {
    return this.association.started;
  }
  set started(started: boolean) {
    this.association.started = started;
  }
  get state() {
    return this.association.state;
  }
  set state(state: SCTPConnectionState) {
    this.association.state = state;
  }
  get isServer() {
    return this.association.isServer;
  }
  set isServer(isServer: boolean) {
    this.association.isServer = isServer;
  }
  get remoteExtensions() {
    return this.association.remoteExtensions;
  }
  set remoteExtensions(extensions: number[]) {
    this.association.remoteExtensions = extensions;
  }
  /**
   * Whether the peer announced PR-SCTP in its INIT / INIT-ACK (Forward-TSN-
   * Supported parameter, or FORWARD-TSN in Supported Extensions). Until it
   * does, messages are not abandoned by `expiry` / `maxRetransmits` and no
   * FORWARD-TSN is sent: they are delivered reliably (RFC 3758 §3.3).
   * @see tests/maxRetransmits.test.ts "a peer that did not announce PR-SCTP gets maxRetransmits: 0 messages reliably and no FORWARD-TSN"
   */
  get remotePartialReliability() {
    return this.association.remotePartialReliability;
  }
  set remotePartialReliability(supported: boolean) {
    this.association.remotePartialReliability = supported;
  }
  get _inboundStreamsCount() {
    return this.association._inboundStreamsCount;
  }
  set _inboundStreamsCount(count: number) {
    this.association._inboundStreamsCount = count;
  }
  get _inboundStreamsMax() {
    return this.association._inboundStreamsMax;
  }
  set _inboundStreamsMax(max: number) {
    this.association._inboundStreamsMax = max;
  }
  get _outboundStreamsCount() {
    return this.association._outboundStreamsCount;
  }
  set _outboundStreamsCount(count: number) {
    this.association._outboundStreamsCount = count;
  }
  get mtu() {
    return this.association.mtu;
  }
  /**
   * DATA chunks waiting to be transmitted for the first time.
   * @internal
   * @deprecated Internal send queue; its type and contents may change without
   * notice and it becomes private in v0.30.0. Use the value {@link SCTP.send}
   * resolves with ({@link SctpSendResult}) to know when a message left it, or
   * `RTCDataChannel.bufferedAmount` / `bufferedamountlow` in werift.
   */
  get outboundQueue() {
    return this.association.outboundQueue;
  }
  /**初期TSNと同じ値に初期化される単調に増加する数です. これは、新しいre-configuration requestパラメーターを送信するたびに1ずつ増加します */
  get reconfigRequestSeq() {
    return this.association.reconfigRequestSeq;
  }
  set reconfigRequestSeq(sequence: number) {
    this.association.reconfigRequestSeq = sequence;
  }
  /**このフィールドは、incoming要求のre-configuration requestシーケンス番号を保持します. 他の場合では、次に予想されるre-configuration requestシーケンス番号から1を引いた値が保持されます */
  get reconfigResponseSeq() {
    return this.association.reconfigResponseSeq;
  }
  set reconfigResponseSeq(sequence: number) {
    this.association.reconfigResponseSeq = sequence;
  }
  get reconfigRequest() {
    return this.association.reconfigRequest;
  }
  set reconfigRequest(request) {
    this.association.reconfigRequest = request;
  }
  get reconfigQueue() {
    return this.association.reconfigQueue;
  }
  set reconfigQueue(streamIds: number[]) {
    this.association.reconfigQueue = streamIds;
  }

  get maxChannels() {
    return this.association.maxChannels;
  }

  /** @internal True when this association reached ESTABLISHED before it closed. */
  get hadEstablished() {
    return this.association.hadEstablished;
  }

  /**
   * @internal The first error cause code of the ABORT the peer sent (`null`
   * without a cause); `undefined` when no ABORT was received.
   * @see tests/abort.test.ts "a received ABORT records its first error cause code"
   */
  get peerAbortCauseCode() {
    return this.association.peerAbortCauseCode;
  }

  /**
   * @internal True once this endpoint handed the chunk that lets the peer
   * create association state to the transport: COOKIE_ECHO on the initiator,
   * COOKIE_ACK on the responder. The peer may already be ESTABLISHED and will
   * not send a new INIT, so cancelStart() refuses from here and send failures
   * are treated as packet loss recovered by retransmission.
   */
  get startCommitted() {
    return this.association.startCommitted;
  }

  /** @internal Error supplied when a pre-established start was cancelled. */
  get startCancellationError() {
    return this.association.startCancellationError;
  }

  /**
   * A reset of outgoing stream `streamId` is queued or waits for the peer's
   * response (RFC 6525).
   * @see tests/reconfig.test.ts "the requester sees outgoing, the peer incoming; pending until the peer answers"
   */
  isOutgoingResetPending(streamId: number) {
    return this.association.isOutgoingResetPending(streamId);
  }

  // # operations

  /**
   * Runs `operation` on the association and returns what it left. Its events
   * and packets were taken out meanwhile (takeOutputs).
   */
  private operate(operation: () => void): Outcome | undefined {
    const outer = this.outcome;
    const nested = this.operating;
    this.outcome = undefined;
    this.operating = true;
    try {
      operation();
      return this.outcome;
    } catch (error) {
      // The caller gets `error`; what was held for it is not lost silently.
      this.logHeld(this.outcome);
      throw error;
    } finally {
      this.outcome = outer;
      this.operating = nested;
      if (!nested) this.schedule();
    }
  }

  /** Logs the exceptions of an outcome whose caller gets another one, or none. */
  private logHeld(outcome: Outcome | undefined) {
    if (!outcome) return;
    if (outcome.listenerError) logUnthrown(outcome.listenerError.error);
    if (outcome.transmitError) logUnthrown(outcome.transmitError.error);
    for (const pending of outcome.pending) pending.catch(logUnthrown);
  }

  private currentOutcome(): Outcome {
    this.outcome ??= { pending: [] };
    return this.outcome;
  }

  /**
   * Lets the caller of the current operation wait for `pending`. Every caller
   * of {@link operate} handles its rejection in the same turn (settle, logHeld,
   * reportOutcome), so none is reported as unhandled.
   */
  private leavePending(pending: Promise<void>) {
    this.currentOutcome().pending.push(pending);
  }

  /**
   * Holds an exception for the caller of the current operation, who can get
   * only the first one: the later ones are logged.
   * Test: tests/receiveListenerError.test.ts "every exception of a subscriber that the caller does not get is logged"
   */
  private hold(kind: "listenerError" | "transmitError", error: unknown) {
    const outcome = this.currentOutcome();
    if (outcome[kind]) logUnthrown(error);
    else outcome[kind] = { error };
  }

  private listenerFailed(error: unknown) {
    this.hold("listenerError", error);
  }

  /** The exception to throw for `outcome`; what else failed in it is logged. */
  private failureOf(outcome: Outcome): HeldError | undefined {
    const { listenerError, transmitError, pending } = outcome;
    const failure = listenerError ?? transmitError;
    if (failure) {
      this.logHeld({
        transmitError: listenerError && transmitError,
        pending,
      });
    }
    return failure;
  }

  /** Waits for the sends in `outcome` and throws its first exception. */
  private settle(outcome: Outcome | undefined): Promise<void> {
    if (!outcome) return Promise.resolve();
    const failure = this.failureOf(outcome);
    if (failure) return Promise.reject(failure.error);
    const { pending } = outcome;
    // Nearly every packet comes here with one send: no promise around it.
    if (pending.length === 1) return pending[0];
    let thrown = false;
    for (const each of pending) {
      each.catch((error) => {
        if (thrown) logUnthrown(error);
        thrown = true;
      });
    }
    return Promise.all(pending).then(ignore);
  }

  // # outputs of the association

  /**
   * Called by the association wherever something is ready: takes out and acts
   * on its events and packets until there are none, events first.
   */
  private takeOutputs() {
    const { association } = this;
    for (;;) {
      if (association.hasEvent) this.takeEvents();
      // Asked first: most calls come for an event alone.
      if (!association.hasPacketWork) return;
      let packet: Buffer | undefined;
      try {
        packet = association.pollPacket();
      } catch (error) {
        log("transmit failed", errorMessage(error));
        this.hold("transmitError", error);
      }
      if (packet) {
        const kind = association.polledPacketKind;
        if (association.hasEvent) this.takeEvents();
        this.sendPacket(packet, kind);
      }
    }
  }

  private takeEvents() {
    const { association } = this;
    for (;;) {
      const event = association.pollEvent();
      if (!event) return;
      switch (event.type) {
        case "message":
          this.onReceive.execute(event.streamId, event.ppId, event.data);
          break;
        case "sendResult":
          this.settleSend(event.id, event.result);
          break;
        case "sackReceived":
          this.sackReceived();
          break;
        case "flush":
          try {
            this.flush.execute();
          } catch (error) {
            this.hold("transmitError", error);
          }
          break;
        case "streamsReset":
          try {
            this.onReconfigStreams.execute(event.streamIds, event.direction);
          } catch (error) {
            this.listenerFailed(error);
          }
          break;
        case "state":
          try {
            this.stateChanged[event.state].execute();
          } catch (error) {
            this.listenerFailed(error);
          }
          if (event.state === "closed" && association.isStopped) {
            this.removeAllListeners();
          }
          break;
      }
    }
  }

  private sackReceived() {
    let waiting: void | Promise<void>;
    try {
      waiting = this.onSackReceived();
    } catch (error) {
      this.listenerFailed(error);
      return;
    }
    if (!waiting) return;
    this.association.holdSackTransmission();
    this.leavePending(
      waiting.then(() =>
        this.settle(this.operate(() => this.association.transmitIfNeeded())),
      ),
    );
  }

  private settleSend(id: number, result: SctpSendResult) {
    let callback = this.currentSend;
    if (callback?.id === id) {
      this.currentSend = undefined;
    } else {
      callback = this.sendCallbacks.get(id);
      if (!callback) return;
      this.sendCallbacks.delete(id);
    }
    const { resolve } = callback;
    if (callback.deferred) {
      queueMicrotask(() => resolve(result));
    } else {
      resolve(result);
    }
  }

  private sendPacket(packet: Buffer, kind: number) {
    let sending: Promise<void> | ImmediateUdpSend;
    try {
      sending = this.transport.send(packet) ?? Promise.resolve();
    } catch (error) {
      sending = Promise.reject(error);
    }
    if (kind === SctpPacketKind.transmission) {
      if (isImmediateUdpSend(sending)) {
        this.association.packetSent();
      } else if (this.continuing) {
        this.continuedSend = sending;
      } else {
        this.leavePending(this.continueTransmission(sending));
      }
    } else if (isImmediateUdpSend(sending)) {
      return;
    } else if (kind === SctpPacketKind.sack) {
      // A lost SACK is only logged: nobody waits for it.
      sending.catch((error) => {
        this.association.packetFailed(kind, toError(error));
      });
    } else {
      this.leavePending(
        sending.catch((error) => {
          const outcome = this.operate(() => {
            if (this.association.packetFailed(kind, toError(error))) {
              // The owner of the start learns why it ended.
              this.listenerFailed(error);
            }
          });
          return this.settle(outcome);
        }),
      );
    }
  }

  /**
   * The rest of a transmission whose packet is pending in the lower layer:
   * the next one is built and sent once it was handed over. Resolves when the
   * transmission ended.
   */
  private async continueTransmission(first: Promise<void>): Promise<void> {
    const { association } = this;
    let failure: HeldError | undefined;
    let sending: Promise<void> | undefined = first;
    while (sending) {
      try {
        await sending;
      } catch (error) {
        association.packetFailed(SctpPacketKind.transmission, toError(error));
      }
      const outcome = this.operate(this.transmitNext);
      if (outcome) {
        const next = failure ? undefined : this.failureOf(outcome);
        if (!next) this.logHeld(outcome);
        failure ??= next;
      }
      sending = this.continuedSend;
      this.continuedSend = undefined;
    }
    if (failure) throw failure.error;
  }

  /** The operation of continueTransmission(): one for all packets. */
  private readonly transmitNext = () => {
    this.association.packetSent();
    this.continuing = true;
    this.takeOutputs();
    this.continuing = false;
  };

  // # time

  /** Sets the Node timers for what the association waits for now. */
  private schedule() {
    const { association } = this;
    if (association.sackAtTurnEnd) {
      if (!this.turnEnd || this.turnEndOf !== association.sackTurn) {
        if (this.turnEnd) clearImmediate(this.turnEnd);
        this.turnEndOf = association.sackTurn;
        this.turnEnd = setImmediate(this.turnEnded);
      }
    } else if (this.turnEnd) {
      clearImmediate(this.turnEnd);
      this.turnEnd = undefined;
    }

    const at = association.nextTimerAt;
    if (at === undefined) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    // A timer that fires too early only looks again. T3-rtx is restarted by
    // nearly every SACK, and a new Node timer each time would cost more.
    if (this.timer) {
      if (this.timerAt <= at) return;
      clearTimeout(this.timer);
    }
    this.timerAt = at;
    this.timer = setTimeout(
      this.timerFired,
      // Whole milliseconds; the subtraction may add a rounding error.
      Math.max(0, Math.ceil(at - association.monotonicNow() - 0.001)),
    );
  }

  private readonly turnEnded = () => {
    this.turnEnd = undefined;
    this.reportTimerOutcome(this.operate(this.sendOwedSack));
  };

  private readonly sendOwedSack = () => this.association.handleTurnEnd();

  private readonly timerFired = () => {
    this.timer = undefined;
    this.reportTimerOutcome(
      this.operate(() => this.association.handleTimers(this.timerAt)),
    );
  };

  /**
   * Nobody waits for what a timer does. An exception of a transmission is
   * logged, and T3 retries; one of a subscriber is an uncaught exception, as
   * in any timer callback.
   * Test: tests/receiveListenerError.test.ts "a transmit failure after T3 expiry is not an unhandled rejection and T3 is armed again"
   */
  private reportTimerOutcome(outcome: Outcome | undefined) {
    this.reportOutcome(outcome, "transmit on timer failed");
  }

  // # receive

  // call from dtls transport
  private handleData(data: Buffer): void | Promise<void> {
    // operate() written out: every datagram comes here, without a closure.
    const outer = this.outcome;
    const nested = this.operating;
    this.outcome = undefined;
    this.operating = true;
    let rest: PartlyReceivedPacket | undefined;
    let outcome: Outcome | undefined;
    try {
      rest = this.association.receive(data);
      outcome = this.outcome;
    } catch (error) {
      this.logHeld(this.outcome);
      return Promise.reject(error);
    } finally {
      this.outcome = outer;
      this.operating = nested;
      if (!nested) this.schedule();
    }
    if (rest) return this.receiveRest(rest, outcome);
    if (outcome) return this.settle(outcome);
  }

  /**
   * The rest of a packet after a chunk that delivered a message or made this
   * endpoint answer. The microtasks run before the next chunk, as they do when
   * the chunks come in separate datagrams (see `SctpAssociation.receive`).
   * What a chunk made this endpoint send may stay pending in the lower layer;
   * the next chunks do not wait for that.
   * Test: tests/receiveTurn.test.ts "DATA behind a SACK is delivered while the send that SACK allowed is still pending"
   */
  private async receiveRest(
    packet: PartlyReceivedPacket,
    first: Outcome | undefined,
  ): Promise<void> {
    const outcomes: Outcome[] = [];
    let outcome = first;
    let rest: PartlyReceivedPacket | undefined = packet;
    try {
      for (;;) {
        if (outcome) {
          // Settled only after the last chunk; no unhandled rejection until then.
          for (const pending of outcome.pending) pending.catch(ignore);
          outcomes.push(outcome);
        }
        if (!rest) break;
        const next: PartlyReceivedPacket = rest;
        await microtasksDrained();
        outcome = this.operate(() => {
          rest = this.association.resumeReceive(next);
        });
      }
    } catch (error) {
      for (const outcome of outcomes) this.logHeld(outcome);
      throw error;
    }
    for (let i = 0; i < outcomes.length; i++) {
      try {
        await this.settle(outcomes[i]);
      } catch (error) {
        for (const later of outcomes.slice(i + 1)) this.logHeld(later);
        throw error;
      }
    }
  }

  // # send

  /**
   * Queue a message on `streamId` and transmit what cwnd / rwnd allow. An
   * argument out of range rejects, also with an empty message.
   * Test: tests/sendInput.test.ts "an empty message with an out-of-range %s is rejected like any other (%s)"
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
    // As the association answers, but before the arguments are converted: a
    // stopped one discards invalid ones, too.
    if (this.association.isStopped) {
      return Promise.resolve(SctpSendResult.discarded);
    }
    // send() was async: an invalid argument rejects the returned promise
    // (enqueueMessage throws inside its executor) instead of throwing.
    // Test: tests/sendResult.test.ts "send() with invalid userData rejects instead of throwing, as before"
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
   * An invalid argument throws.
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
    if (this.association.isStopped) {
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

  /** Throws, before it changes any state, when an argument is invalid. */
  private enqueueMessage(
    streamId: number,
    ppId: number,
    message: Buffer,
    expiry: number | undefined,
    maxRetransmits: number | undefined,
    ordered: boolean | undefined,
    resolve: (result: SctpSendResult) => void,
    deferred: boolean,
    onTransmitError: (error: unknown) => void,
  ) {
    const userData = toPayload(message);
    const expiryTime = expiry == undefined ? undefined : Number(expiry);
    const retransmits =
      maxRetransmits == undefined ? undefined : Number(maxRetransmits);
    // The result can come before send() returns the ID.
    const id = this.association.nextSendId;
    const callback: SendCallback = { id, resolve, deferred };
    // A send() inside the operation of another one (a subscriber sends).
    const outer = this.currentSend;
    if (outer) this.sendCallbacks.set(outer.id, outer);
    this.currentSend = callback;
    // operate() written out, as in handleData().
    const outerOutcome = this.outcome;
    const nested = this.operating;
    this.outcome = undefined;
    this.operating = true;
    let outcome: Outcome | undefined;
    try {
      this.association.send(
        toNumber(streamId),
        toNumber(ppId),
        userData,
        expiryTime,
        retransmits,
        !!ordered,
      );
      outcome = this.outcome;
    } catch (error) {
      this.logHeld(this.outcome);
      if (this.currentSend === callback) this.currentSend = undefined;
      this.sendCallbacks.delete(id);
      throw error;
    } finally {
      this.outcome = outerOutcome;
      this.operating = nested;
      if (!nested) this.schedule();
    }
    if (this.currentSend === callback) {
      this.currentSend = undefined;
      this.sendCallbacks.set(id, callback);
    }
    if (!outcome) return;
    // A send() rejects only when the transmission it started fails (an
    // already-running one belongs to another send); await it otherwise.
    const failure = this.failureOf(outcome);
    if (failure) onTransmitError(failure.error);
    else this.settle(outcome).catch(onTransmitError);
  }

  // # reconfiguration

  receiveForwardTsnChunk(chunk: ForwardTsnChunk) {
    this.operateNow(() => this.association.receiveForwardTsnChunk(chunk));
  }

  /**
   * Requests the reset of the streams in `reconfigQueue` (RFC 6525). The
   * request goes out with the next transmission.
   */
  async transmitReconfigRequest() {
    await this.settle(
      this.operate(() => this.association.transmitReconfigRequest()),
    );
  }

  async sendReconfigParam(param: StreamParam) {
    await this.settle(
      this.operate(() => this.association.sendReconfigParam(param)),
    );
  }

  setHeartbeatInterval(interval: number) {
    this.operateNow(() => this.association.setHeartbeatInterval(interval));
  }

  // # lifecycle

  setRemotePort(port: number) {
    this.association.setRemotePort(port);
  }

  async start(remotePort?: number) {
    await this.settle(this.operate(() => this.association.start(remotePort)));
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
    let sent = false;
    await this.settle(
      this.operate(() => {
        sent = this.association.startPassiveFallbackInit();
      }),
    );
    return sent;
  }

  /** Sends `chunk` in a packet of its own; rejects when the send fails. */
  sendChunk(chunk: Chunk): Promise<void> {
    try {
      const packet = this.association.serializeChunk(chunk);
      if (!packet) return Promise.resolve();
      return this.transport.send(packet) ?? Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  setState(state: SCTP_STATE) {
    this.operateNow(() => this.association.setState(state));
  }

  setConnectionState(state: SCTPConnectionState) {
    this.operateNow(() => this.association.setConnectionState(state));
  }

  /** An operation that throws what a subscriber threw. */
  private operateNow(operation: () => void, failure = "transmit failed") {
    this.reportOutcome(this.operate(operation), failure);
  }

  /**
   * For a caller that cannot wait: an exception of a transmission is logged
   * (T1 / T3 retry), one of a subscriber is thrown.
   */
  private reportOutcome(outcome: Outcome | undefined, failure: string) {
    if (!outcome) return;
    const failed = (error: unknown) => log(failure, errorMessage(error));
    if (outcome.transmitError) failed(outcome.transmitError.error);
    for (const pending of outcome.pending) pending.catch(failed);
    if (outcome.listenerError) throw outcome.listenerError.error;
  }

  async stop() {
    const { association } = this;
    if (!association.isStopped) {
      this.transport.onData = undefined;
      let aborting = false;
      const outcome = this.operate(() => {
        aborting = association.beginStop();
      });
      // The transport may be closed right after stop(): hand the ABORT over
      // before CLOSED is reported.
      if (aborting) await Promise.allSettled(outcome?.pending ?? []);
      this.logHeld(outcome);
    }
    this.setState(SCTP_STATE.CLOSED);
  }

  /**
   * Abort a pre-established association without waiting for T1. This is used
   * by early WebRTC paths when their permission or carrier generation is
   * revoked; an authenticated retry can then allocate a new SCTP instance.
   */
  cancelStart(error?: Error): boolean {
    let cancelled = false;
    this.operateNow(() => {
      cancelled = this.association.cancelStart(error);
    });
    return cancelled;
  }

  /**
   * @internal Retransmit the pending INIT / COOKIE_ECHO now instead of at the
   * next T1 expiry, e.g. after the carrier dropped an in-flight reply. The
   * COOKIE_ECHO goes with the DATA bundled with the first one, as at T1.
   * Test: tests/bundling.test.ts "retransmitStartNow resends the DATA bundled with the first COOKIE ECHO"
   */
  retransmitStartNow() {
    this.operateNow(
      () => this.association.retransmitStartNow(),
      "send timer1 chunk failed",
    );
  }

  async abort() {
    await this.settle(this.operate(() => this.association.abort()));
  }

  private removeAllListeners() {
    Object.values(this.stateChanged).forEach((v) => v.allUnsubscribe());
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class RTCSctpCapabilities {
  public maxMessageSize: number;

  constructor(maxMessageSize: number) {
    this.maxMessageSize = maxMessageSize;
  }
}
