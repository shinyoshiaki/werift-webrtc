// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { ReconfigChunk } from "../chunk";
import { SCTP_STATE } from "../const";
import { uint32Gt } from "../imports/commonSansIo";
import {
  OutgoingSSNResetRequestParam,
  ReconfigResponseParam,
  type ReconfigResult,
  reconfigResult,
  StreamAddOutgoingParam,
  type StreamParam,
} from "../param";
import type { SctpContext } from "./context";
import { SCTP_DATA_UNORDERED } from "./dataFlags";
import { sortedKeys, toWireUint, UINT16_MAX } from "./fields";
import type { OutboundData } from "./outboundData";
import { SctpPacketKind } from "./packetKind";
import type { DataReceiver, DeferredReset } from "./receiver";
import {
  type RttEstimator,
  SCTP_MAX_ASSOCIATION_RETRANS,
  SCTP_RTO_INITIAL,
  SCTP_RTO_MAX,
} from "./rtt";
import type { DataSender } from "./sender";
import { tsnMinusOne, tsnPlusOne } from "./tsn";
// Classes that are only types here; scriptc compiles them only when loaded.
import "./context";
import "./outboundData";
import "./receiver";
import "./sender";

const RECONFIG_MAX_STREAMS = 135;

/** A new Outgoing SSN Reset Request, built but not yet recorded. */
export type ReconfigRequestPlan = {
  chunk: ReconfigChunk;
  param: OutgoingSSNResetRequestParam;
  /** What stays in reconfigQueue once the request is recorded. */
  rest: number[];
};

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

function reconfigChunkOf(param: StreamParam) {
  const chunk = new ReconfigChunk();
  chunk.params.push([param.type, param.bytes]);
  return chunk;
}

/**
 * Stream resets (RFC 6525): the requests for our outgoing streams, one at a
 * time, and the answers to those of the peer.
 */
export class StreamReset {
  /** transmitReconfigRequest() asked for a new RE-CONFIG request. */
  reconfigRequestWanted = false;

  /**初期TSNと同じ値に初期化される単調に増加する数です. これは、新しいre-configuration requestパラメーターを送信するたびに1ずつ増加します */
  reconfigRequestSeq: number;
  /**このフィールドは、incoming要求のre-configuration requestシーケンス番号を保持します. 他の場合では、次に予想されるre-configuration requestシーケンス番号から1を引いた値が保持されます */
  reconfigResponseSeq = 0;
  reconfigQueue: number[] = [];
  /** Result returned for the incoming request reconfigResponseSeq; resent to a retransmitted request. */
  lastReconfigResult?: ReconfigResult;
  /**
   * The peer has our outstanding reset request and answered it with In
   * progress (RFC 6525 §5.2.7), so the next expiry of the Re-configuration
   * timer is not a failure.
   */
  private reconfigRequestInProgress = false;
  /** The peer did not confirm yet that it performed the outstanding request. */
  reconfigRequestDeferred = false;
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
  /**Re-configuration Timer */
  timerReconfigAt?: number;
  private timerReconfigFailures = 0;

  private readonly context: SctpContext;
  private readonly rtt: RttEstimator;
  private readonly receiver: DataReceiver;
  private readonly outbound: OutboundData;
  private readonly sender: DataSender;

  constructor(
    context: SctpContext,
    rtt: RttEstimator,
    receiver: DataReceiver,
    outbound: OutboundData,
    sender: DataSender,
  ) {
    this.context = context;
    this.rtt = rtt;
    this.receiver = receiver;
    this.outbound = outbound;
    this.sender = sender;
    this.reconfigRequestSeq = outbound.localTsn;
  }

  receiveReconfigParam(type: number, body: Buffer) {
    switch (type) {
      case OutgoingSSNResetRequestParam.type:
        this.context.log?.(
          "receiveReconfigParam",
          "OutgoingSSNResetRequestParam",
        );
        this.receiveOutgoingSSNResetRequest(
          OutgoingSSNResetRequestParam.parse(body),
        );
        break;
      case ReconfigResponseParam.type:
        {
          this.context.log?.("receiveReconfigParam", "ReconfigResponseParam");
          const reset = ReconfigResponseParam.parse(body);
          const request = this.outbound.reconfigRequest;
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
              if (this.sender.isResetBoundaryAcknowledged()) {
                this.completeOutgoingReset();
              } else {
                this.reconfigRequestDeferredByPeer(request);
              }
              break;
            case reconfigResult.InProgress:
              // The peer deferred the reset (RFC 6525 §5.2.2). Keep the request so the
              // Re-configuration timer retransmits it.
              this.context.log?.("OutgoingSSNResetRequestParam in progress");
              this.reconfigRequestDeferredByPeer(request);
              break;
            default:
              this.context.log?.(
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
          this.context.log?.("receiveReconfigParam", "StreamAddOutgoingParam");
          const add = StreamAddOutgoingParam.parse(body);
          this.receiver._inboundStreamsCount += add.newStreams;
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
      !!this.outbound.reconfigRequest?.streams.includes(streamId)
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
    const failures = this.sender.isResetBoundaryAcknowledged()
      ? this.timerReconfigFailures
      : 0;
    // RFC 6525 §5.2.7 H2: restart the timer for this request.
    this.restartReconfigTimer(failures);
  }

  restartReconfigTimer(failures: number) {
    this.timerReconfigCancel();
    this.timerReconfigStart();
    this.timerReconfigFailures = failures;
  }

  /** Sends the outstanding request (again). */
  sendReconfigRequest(request: OutgoingSSNResetRequestParam) {
    this.reconfigRequestDue = this.sender.isResetBoundaryAcknowledged();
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
    this.outbound.reconfigRequest = renumbered;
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
    const request = this.outbound.reconfigRequest!;
    const streamIds = request.streams.slice();
    for (const streamId of streamIds)
      this.outbound.outboundStreamSeq.delete(streamId);
    this.forgetOldSequenceNumbers(request);

    this.context.pushEvent({
      type: "streamsReset",
      streamIds,
      direction: "outgoing",
    });

    this.outbound.reconfigRequest = undefined;
    this.reconfigRequestInProgress = false;
    this.reconfigRequestDeferred = false;
    this.timerReconfigCancel();
    // Reset RTO backoff on successful reconfiguration
    this.rtt.rto = SCTP_RTO_INITIAL;
    this.timerReconfigFailures = 0;
    // Before the next request, whose boundary (Sender's Last Assigned TSN)
    // then covers them when it resets one of these streams again.
    const isHeldQueued = this.outbound.enqueueHeldMessages();
    // Skips what waited for the reset in updateAdvancedPeerAckPoint().
    this.sender.updateAdvancedPeerAckPoint();
    if (this.reconfigQueue.length > 0) {
      this.transmitReconfigRequest();
    } else if (isHeldQueued || this.sender.forwardTsnPending) {
      this.context.transmit();
    }
  }

  /**
   * The peer performed `request`, so it has all DATA up to the boundary, but
   * the SACK for it may be lost. A later FORWARD-TSN must not name the SSN of
   * such DATA: it would move the expected SSN of the new sequence.
   * Test: tests/reconfig.test.ts "a FORWARD-TSN after a reset does not name the old SSN of the stream"
   */
  private forgetOldSequenceNumbers(request: OutgoingSSNResetRequestParam) {
    for (const chunk of this.outbound.sentQueue) {
      if (uint32Gt(chunk.tsn, request.lastTsn)) break;
      // An unordered chunk has no SSN to skip; it is not needed any more.
      if (request.streams.includes(chunk.streamId)) {
        chunk.flags |= SCTP_DATA_UNORDERED;
      }
    }
    if (this.sender.forwardTsnChunk) {
      this.sender.forwardTsnChunk.streams =
        this.sender.forwardTsnChunk.streams.filter(
          (entry) => !request.streams.includes(entry[0]),
        );
    }
  }

  /** RFC 6525 §4.1: an empty stream list means every stream. */
  private resetTargetStreams(request: OutgoingSSNResetRequestParam) {
    if (request.streams.length > 0) return request.streams;
    const streams = sortedKeys(this.receiver.inboundStreams);
    for (const streamId of sortedKeys(this.outbound.outboundStreamSeq)) {
      if (!this.receiver.inboundStreams.has(streamId)) streams.push(streamId);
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
    const pending = this.receiver.deferredReset;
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
      this.outbound.reconfigRequest &&
      request.responseSequence === this.outbound.reconfigRequest.requestSequence
    ) {
      this.reconfigRequestInProgress = true;
      this.timerReconfigCancel();
      this.timerReconfigStart();
    }

    const target = pending ? pending.request : request;
    if (!this.receiver.reachedResetBoundary(target)) {
      // Some DATA up to Sender's Last Assigned TSN is still missing. A
      // retransmitted request is evaluated again, so reconfigResponseSeq stays.
      if (!pending)
        this.receiver.deferredReset = { request: target, heldChunks: [] };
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

  maybePerformDeferredReset(): void {
    const pending = this.receiver.deferredReset;
    if (!pending || !this.receiver.reachedResetBoundary(pending.request))
      return;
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
    const pending = this.receiver.deferredReset;
    const heldChunks =
      pending && pending.request === request ? pending.heldChunks : [];
    this.receiver.deferredReset = undefined;
    this.reconfigResponseSeq = request.requestSequence;
    this.lastReconfigResult = reconfigResult.ReconfigResultSuccessPerformed;

    const resetStreams = this.resetTargetStreams(request);
    for (const streamId of resetStreams) {
      // Incomplete messages of the old stream are discarded.
      this.receiver.dropStream(streamId);
      if ((this.outbound.outboundStreamSeq.get(streamId) ?? 0) !== 0) {
        // Only add to reconfigQueue if not already present
        if (!this.reconfigQueue.includes(streamId)) {
          this.reconfigQueue.push(streamId);
        }
      }
    }

    // # close data channel
    this.context.pushEvent({
      type: "streamsReset",
      streamIds: resetStreams,
      direction: "incoming",
    });

    // DATA beyond the boundary belongs to the reset streams (SSN starts at 0).
    this.receiver.receiveHeldChunks(heldChunks);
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
      this.context.associationState === SCTP_STATE.ESTABLISHED &&
      !this.outbound.reconfigRequest
    ) {
      this.reconfigRequestWanted = true;
      this.context.transmit();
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
  planReconfigRequest(): ReconfigRequestPlan | undefined {
    if (
      this.reconfigQueue.length === 0 ||
      this.context.associationState !== SCTP_STATE.ESTABLISHED ||
      this.outbound.reconfigRequest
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
      tsnMinusOne(this.outbound.localTsn),
      streams,
    );
    return {
      chunk: reconfigChunkOf(param),
      param,
      rest: uniqueStreams.slice(RECONFIG_MAX_STREAMS),
    };
  }

  /** Records `plan` as the outstanding request. */
  commitReconfigRequest(plan: ReconfigRequestPlan) {
    this.reconfigQueue = plan.rest;
    this.reconfigRequestSeq = tsnPlusOne(this.reconfigRequestSeq);
    this.outbound.reconfigRequest = plan.param;
    this.reconfigRequestInProgress = false;
    this.reconfigRequestDeferred = false;
    this.reconfigRequestDue = this.sender.isResetBoundaryAcknowledged();
    this.reconfigEarlyAnswers = this.reconfigRequestDue ? 0 : 1;
    this.context.log?.("sendReconfigParam", plan.param);
  }

  sendReconfigParam(param: StreamParam) {
    this.context.log?.("sendReconfigParam", param);
    this.context.sendDirect([reconfigChunkOf(param)], SctpPacketKind.reconfig);
  }

  /**Re-configuration Timer */
  timerReconfigStart() {
    if (this.context.isStopped) return;
    if (this.timerReconfigAt !== undefined) return;
    // A completed request has no timer to run; never leave a stale one behind
    // that would bump the RTO or block the next request's timer.
    if (!this.outbound.reconfigRequest) return;
    this.context.log?.("timerReconfigHandleStart", { rto: this.rtt.rto });
    this.timerReconfigFailures = 0;
    this.timerReconfigAt = this.rtt.rtoFromNow();
  }

  /** Returns false when the peer did not answer for too long. */
  handleReconfigTimeout(): boolean {
    this.timerReconfigAt = undefined;
    if (this.context.isStopped) return true;
    const request = this.outbound.reconfigRequest;
    // The request completed while the timeout was pending.
    if (!request) return true;
    // RFC 6525 §5.2.7: no error count for the expiry after an In progress. It
    // counts when the peer has all DATA the reset could wait for, and when a
    // retransmission gets no answer: a peer that never performs the reset
    // must not keep the held messages waiting for good.
    // Test: tests/reconfig.test.ts "In progress ends the association only when the peer has all DATA or stops answering"
    if (
      this.reconfigRequestInProgress &&
      !this.sender.isResetBoundaryAcknowledged()
    ) {
      this.timerReconfigFailures = 0;
    } else {
      this.timerReconfigFailures++;
    }
    this.reconfigRequestInProgress = false;
    // back off
    this.rtt.rto = Math.min(Math.ceil(this.rtt.rto * 1.5), SCTP_RTO_MAX);

    if (this.timerReconfigFailures > SCTP_MAX_ASSOCIATION_RETRANS) {
      this.context.log?.("timerReconfigFailures", this.timerReconfigFailures);
      return false;
    }
    this.context.log?.(
      "timerReconfigHandleExpired",
      this.timerReconfigFailures,
      this.rtt.rto,
    );
    this.timerReconfigAt = this.rtt.rtoFromNow();
    this.sendReconfigRequest(request);
    return true;
  }

  timerReconfigCancel() {
    if (this.timerReconfigAt !== undefined) {
      this.context.log?.("timerReconfigCancel");
      this.timerReconfigAt = undefined;
      // Reset failures counter when timer is successfully cancelled
      this.timerReconfigFailures = 0;
    }
  }

  /** The peer's requests are numbered from its Initial TSN (RFC 6525 §5.1). */
  restartResponses(initialTsn: number) {
    this.reconfigResponseSeq = tsnMinusOne(initialTsn);
  }

  /** Requests of the previous TSN space of a restarted peer no longer apply. */
  forgetLastResult() {
    this.lastReconfigResult = undefined;
  }

  /** The deferred request waits for DATA the peer did not acknowledge yet. */
  get isWaitingForData(): boolean {
    return (
      this.reconfigRequestDeferred && !this.sender.isResetBoundaryAcknowledged()
    );
  }

  /** After a SACK that came while {@link isWaitingForData}. */
  retryAcknowledged() {
    if (!this.sender.isResetBoundaryAcknowledged()) return;
    // The peer can perform the reset now: ask without waiting for the timer.
    this.restartReconfigTimer(0);
    this.sendReconfigRequest(this.outbound.reconfigRequest!);
  }
}
