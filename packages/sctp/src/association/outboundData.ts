// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { DataChunk } from "../chunk";
import { FifoQueue, random32, uint16Add } from "../imports/commonSansIo";
import type { OutgoingSSNResetRequestParam } from "../param";
import type { CongestionControl } from "./congestion";
import type { SctpContext } from "./context";
import {
  SCTP_DATA_FIRST_FRAG,
  SCTP_DATA_LAST_FRAG,
  SCTP_DATA_UNORDERED,
} from "./dataFlags";
import { SctpSendResult } from "./event";
import { toWireUint, UINT16_MAX, UINT32_MAX } from "./fields";
import { dataChunkBookSize } from "./mtu";
import { SendWaiters } from "./sendWaiters";
import { tsnPlusOne } from "./tsn";
// Classes that are only types here; scriptc compiles them only when loaded.
import "../param";
import "./congestion";
import "./context";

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

/** Shared empty payload of abandoned DATA chunks. */
const EMPTY_PAYLOAD = Buffer.alloc(0);

/**
 * The messages from send() until the peer acknowledged them: the send queue,
 * the outstanding DATA with what counts as in flight, and when a message is
 * given up (PR-SCTP, RFC 3758). {@link DataSender} decides what is sent.
 */
export class OutboundData {
  /** The `bookSize` sum of the chunks in flight. */
  flightSize = 0;
  /** DATA chunks waiting to be transmitted for the first time. */
  readonly outboundQueue = new FifoQueue<DataChunk>();
  /**
   * Messages for the streams of the outstanding `reconfigRequest`, in send()
   * order. They get their TSN and SSN when the peer performed the reset (RFC
   * 6525 §5.1.2): with the old SSNs it could never deliver them. Those of an
   * unordered message wait too, as the reset drops incomplete messages.
   * Test: tests/reconfig.test.ts "messages sent while a reset waits for its answer arrive after it, in order (%s)"
   */
  heldMessages: HeldMessage[] = [];
  /** The next SSN of each stream. */
  outboundStreamSeq = new Map<number, number>();
  /**local transmission sequence number */
  localTsn = Number(random32());
  /** DATA sent and not acknowledged by the cumulative TSN, in TSN order. */
  sentQueue = new FifoQueue<DataChunk>();
  /** Gap-acked or reneged chunks that still need SACK reneging checks. */
  renegingCandidateCount = 0;
  /** Chunks marked for retransmission; zero avoids scanning sentQueue on each SACK. */
  retransmitCount = 0;
  /**
   * The wall clock for the packet being built, read when the first message
   * with a lifetime asks for it: most packets have none.
   */
  packetTime?: number;
  /** The reset of our streams that waits for its answer ({@link StreamReset}). */
  reconfigRequest?: OutgoingSSNResetRequestParam;
  /**
   * Due at the earliest expiry of a message in outboundQueue, so expired
   * messages are abandoned even if nothing else (SACK, window update, send)
   * runs transmit.
   */
  outboundExpiryTimerAt?: number;
  /** That expiry, on the wall clock. */
  private outboundExpiryAt?: number;
  /** The ID the next send() returns, and its `sendResult` event carries. */
  nextSendId = 1;

  readonly waiters: SendWaiters;
  private readonly context: SctpContext;
  private readonly congestion: CongestionControl;

  constructor(context: SctpContext, congestion: CongestionControl) {
    this.context = context;
    this.congestion = congestion;
    this.waiters = new SendWaiters(context);
  }

  /** See {@link SctpAssociation.send}. */
  send(
    streamIdInput: number,
    ppId: number,
    userData: Buffer,
    expiryInput: number | undefined,
    maxRetransmits: number | undefined,
    ordered: boolean,
  ): number {
    if (this.context.isStopped)
      return this.settledSend(SctpSendResult.discarded);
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
    this.context.transmit();
    return id;
  }

  /** Cuts a message into chunks and gives them their TSNs and SSN. */
  enqueue(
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

    const fragments = Math.ceil(userData.length / this.context.maxPayloadSize);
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
          : userData.slice(pos, pos + this.context.maxPayloadSize);
      chunk.bookSize = dataChunkBookSize(chunk.userData.length);
      chunk.expiry = expiry;
      chunk.maxRetransmits = maxRetransmits;

      pos += this.context.maxPayloadSize;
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
    this.waiters.add(id, lastChunk!);
  }

  /** A send() that ends at once. */
  private settledSend(result: SctpSendResult): number {
    const id = this.nextSendId++;
    this.context.pushEvent({ type: "sendResult", id, result });
    return id;
  }

  /** Settles every pending send() so no caller is left waiting after close. */
  releaseSendWaiters() {
    this.waiters.discardAll();
    const held = this.heldMessages;
    this.heldMessages = [];
    for (const { id } of held) {
      this.context.pushEvent({
        type: "sendResult",
        id,
        result: SctpSendResult.discarded,
      });
    }
  }

  // flightSize always equals the bookSize sum of inFlight chunks in sentQueue,
  // so both helpers are idempotent per chunk.
  flightSizeIncrease(chunk: DataChunk) {
    if (chunk.inFlight) return;
    chunk.inFlight = true;
    this.flightSize += chunk.bookSize;
  }

  /** No-op for chunks not counted in flightSize, so every exit path can call it. */
  flightSizeDecrease(chunk: DataChunk) {
    if (!chunk.inFlight) return;
    chunk.inFlight = false;
    this.flightSize -= chunk.bookSize;
  }

  setRetransmitPending(chunk: DataChunk, pending: boolean) {
    if (chunk.retransmit === pending) return;
    chunk.retransmit = pending;
    this.retransmitCount += pending ? 1 : -1;
    // Nothing is left to resend (sent, acked before it was resent, or expired
    // while waiting for cwnd): the one-chunk Fast Retransmit allowance must
    // not outlive it and let a later retransmission exceed cwnd.
    // Test: tests/maxRetransmits.test.ts "a Fast Retransmit allowance whose chunk is acked before transmit does not outlive it"
    if (this.retransmitCount === 0)
      this.congestion.fastRecoveryTransmit = false;
  }

  /** Arms the outbound expiry timer for `expiry` unless an earlier one is armed. */
  armOutboundExpiry(expiry: number) {
    if (this.context.isStopped) return;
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
      this.context.monotonicNow() +
      Math.ceil(Math.min(Math.max(0, expiry - this.context.now()), 0x7fffffff));
  }

  /**
   * Abandons every expired message still in outboundQueue, wherever it is.
   * Chunks stay in place so TSN order is kept: transmit() moves them to
   * sentQueue unsent when they reach the head, and FORWARD-TSN skips them.
   * Their send() resolves now, without waiting for earlier messages. An
   * expired message in heldMessages has no TSN yet and is just dropped.
   */
  outboundExpiryExpired() {
    this.outboundExpiryCancel();
    if (this.context.isStopped) return;
    // Without PR-SCTP on the peer nothing expires (see isExpired); re-arming
    // for an already passed expiry would only spin the timer.
    if (!this.context.remotePartialReliability) return;
    let nextExpiry: number | undefined;
    // One time for all: the fragments of a message are abandoned together.
    // Test: tests/sendClock.test.ts "the expiry timer abandons all queued fragments of a message or none, also when the wall clock steps back"
    const now = this.context.now();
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
    this.waiters.settleAbandoned();
    if (this.heldMessages.length > 0) {
      const held = this.heldMessages;
      this.heldMessages = [];
      for (const message of held) {
        const { expiry } = message;
        if (expiry !== undefined && expiry <= now) {
          this.context.pushEvent({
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
    this.context.transmit();
  }

  /** Once no message that may expire waits to be sent. */
  outboundExpiryCancelIfIdle() {
    if (this.outboundQueue.length > 0 || this.heldMessages.length > 0) return;
    this.outboundExpiryCancel();
  }

  outboundExpiryCancel() {
    this.outboundExpiryTimerAt = undefined;
    this.outboundExpiryAt = undefined;
  }

  /** `now`: as for {@link isExpired}. */
  maybeAbandon(chunk: DataChunk, now?: number): boolean {
    if (chunk.abandoned) return true;
    // The peer already holds an acked chunk (gap SACK); abandoning it would
    // make the FORWARD-TSN discard data the receiver could deliver.
    if (chunk.acked) return false;
    // Without PR-SCTP on the peer a message is never abandoned: a FORWARD-TSN
    // must not be sent (RFC 3758 §3.3), so the message is sent reliably.
    if (!this.context.remotePartialReliability) return false;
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

  /** True when `chunk`'s lifetime ran out and PR-SCTP may abandon it (the peer announced PR-SCTP). */
  isExpired(chunk: DataChunk, now?: number): boolean {
    if (chunk.expiry === undefined || !this.context.remotePartialReliability) {
      return false;
    }
    if (now !== undefined) return chunk.expiry <= now;
    if (this.packetTime === undefined) this.packetTime = this.context.now();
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
  abandonMessage(chunkPos: number) {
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
      if (settled) this.waiters.dropDoneSendWaiters();
      else this.waiters.resolveSendWaiters(oChunk, SctpSendResult.abandoned);
      if (oChunk.flags & SCTP_DATA_LAST_FRAG) {
        lastFragReached = true;
      }
    }
  }

  /** Queues the messages that waited for the reset; returns whether any did. */
  enqueueHeldMessages(): boolean {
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
    return held.length > 0;
  }

  /** Arms the expiry timer for the messages that wait to be sent. */
  armExpiryOfWaiting() {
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
