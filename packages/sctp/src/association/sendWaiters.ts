// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { DataChunk } from "../chunk";
import { FifoQueue } from "../imports/commonSansIo";
import type { SctpContext } from "./context";
import { SCTP_DATA_LAST_FRAG } from "./dataFlags";
import { SctpSendResult } from "./event";
// Classes that are only types here; scriptc compiles them only when loaded.
import "../chunk";
import "./context";

/** A send() waiting for its last chunk to leave outboundQueue. */
interface SendWaiter {
  readonly chunk: DataChunk;
  readonly id: number;
  /** Settled out of order because its message expired in outboundQueue. */
  done: boolean;
}

/** The send() calls whose message did not leave the send queue yet. */
export class SendWaiters {
  /**
   * Pending send() calls in queue order, each waiting for its last chunk to
   * leave outboundQueue. Resolved head-first, so completion is O(1) per call.
   */
  sendWaiters = new FifoQueue<SendWaiter>();

  private readonly context: SctpContext;

  constructor(context: SctpContext) {
    this.context = context;
  }

  /**
   * Settles one send() exactly once: a waiter already settled (out of order,
   * when its message expired in outboundQueue) is never settled again, so it
   * cannot get a second result such as `discarded` on close.
   * Test: tests/sendResult.test.ts "sendWithCallback: a message abandoned in the queue before close gets only abandoned, once"
   */
  settleSendWaiter(waiter: SendWaiter, result: SctpSendResult) {
    if (waiter.done) return;
    waiter.done = true;
    this.context.pushEvent({ type: "sendResult", id: waiter.id, result });
  }

  resolveSendWaiters(sentChunk: DataChunk, result: SctpSendResult) {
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

  dropDoneSendWaiters() {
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

  /** `chunk` is the last one of the message send() `id` queued. */
  add(id: number, chunk: DataChunk) {
    this.sendWaiters.push({ chunk, id, done: false });
  }

  /** Settles every send() whose message was abandoned in the send queue. */
  settleAbandoned() {
    for (const waiter of this.sendWaiters) {
      if (waiter.chunk.abandoned) {
        this.settleSendWaiter(waiter, SctpSendResult.abandoned);
      }
    }
  }

  /** Settles every pending send() as discarded. */
  discardAll() {
    const waiters = this.sendWaiters;
    this.sendWaiters = new FifoQueue<SendWaiter>();
    for (const waiter of waiters) {
      // A waiter settled out of order (done) keeps its result.
      if (!waiter.done) this.settleSendWaiter(waiter, SctpSendResult.discarded);
    }
  }
}
