// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { type DataChunk, type ForwardTsnChunk, SackChunk } from "../chunk";
import {
  uint16Add,
  uint16Gt,
  uint32Gt,
  uint32Gte,
} from "../imports/commonSansIo";
import type { OutgoingSSNResetRequestParam } from "../param";
import type { SctpContext } from "./context";
import {
  SCTP_DATA_FIRST_FRAG,
  SCTP_DATA_IMMEDIATE_SACK,
  SCTP_DATA_LAST_FRAG,
  SCTP_DATA_UNORDERED,
} from "./dataFlags";
import { UINT16_MAX } from "./fields";
import { InboundStream, ownedPayload } from "./inboundStream";
import { SctpPacketKind } from "./packetKind";
import {
  sortTsns,
  tsnDistance,
  tsnMinusOne,
  tsnPlusOne,
  tsnsAfter,
} from "./tsn";
// Classes that are only types here; scriptc compiles them only when loaded.
import "../param";
import "./context";

/** Our receive window before any DATA came. */
export const INITIAL_RWND = 1024 * 1024;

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

/** An incoming reset that waits for DATA (RFC 6525 §5.2.2). */
export interface DeferredReset {
  request: OutgoingSSNResetRequestParam;
  heldChunks: DataChunk[];
}

/**
 * The receiving side: which TSNs came, the SACK owed for them, reassembly and
 * delivery, and our receive window.
 */
export class DataReceiver {
  /** What is left of our receive window (a_rwnd). */
  advertisedRwnd = INITIAL_RWND;
  inboundStreams = new Map<number, InboundStream>();
  _inboundStreamsCount = 0;
  /** The cumulative TSN. */
  lastReceivedTsn?: number;
  /** A chunk processed since this was last cleared delivered a message. */
  messageDelivered = false;
  sackDuplicates: number[] = [];
  /** Reused SACK for outbound acknowledgements (serialized synchronously). */
  readonly outboundSack = new SackChunk(0, undefined);
  private sackMisOrdered = new Set<number>();
  sackNeeded = false;
  sackPacketCount = 0;
  sackHasNewDataInPacket = false;
  sackImmediate = false;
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
  lastDataAt = Number.NEGATIVE_INFINITY;
  /**
   * RFC 6525 §5.2.2 deferred reset: an incoming Outgoing SSN Reset Request whose
   * Sender's Last Assigned TSN has not been received yet. DATA for the reset
   * streams beyond lastTsn belongs to the new streams and is held until the reset.
   */
  deferredReset?: DeferredReset;

  private readonly context: SctpContext;

  constructor(context: SctpContext) {
    this.context = context;
  }

  scheduleSackAfterReceive(): void {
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
    if (this.context.isStopped) return;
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

  cancelSackAtTurnEnd() {
    this.sackAtTurnEnd = false;
  }

  sendSack(): void {
    if (this.context.isStopped) return;
    const sack = this.takeSack();
    if (sack) this.context.sendDirect([sack], SctpPacketKind.sack);
  }

  /**
   * The SACK of the current receive state, with that state reset in the same
   * synchronous step (no await between): DATA received while the SACK is on
   * its way asks for a new SACK instead of being covered by a stale reset.
   * Cancels the SACK scheduled for the turn end, so it is not sent twice.
   * Undefined when no SACK is needed.
   */
  takeSack(): SackChunk | undefined {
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

  reachedResetBoundary(request: OutgoingSSNResetRequestParam) {
    return (
      this.lastReceivedTsn !== undefined &&
      uint32Gte(this.lastReceivedTsn, request.lastTsn)
    );
  }

  deliverMessages(inboundStream: InboundStream) {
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
    const now = this.context.monotonicNow();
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

  receiveDataChunk(chunk: DataChunk) {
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

  private deliver(streamId: number, ppId: number, data: Buffer) {
    // A handler may have called stop() while the packet was being processed.
    // Test: tests/sendClock.test.ts "no message is delivered after stop(), also from packets handed over in the same tick"
    if (this.context.isStopped) return;
    this.context.pushEvent({ type: "message", streamId, ppId, data });
    this.messageDelivered = true;
  }

  getInboundStream(streamId: number) {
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

  /** Wire size of the SACK `takeSack()` would build from the current receive state. */
  pendingSackWireSize(): number {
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

  /** The peer's DATA starts (over) at `initialTsn`: forgets the DATA before. */
  restart(initialTsn: number) {
    this.lastReceivedTsn = tsnMinusOne(initialTsn);
    // Reset requests of the previous TSN space no longer apply.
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

  /** Forgets an inbound stream; its incomplete messages are discarded. */
  dropStream(streamId: number) {
    const inboundStream = this.inboundStreams.get(streamId);
    if (!inboundStream) return;
    for (const chunk of inboundStream.reassembly) {
      this.advertisedRwnd += chunk.userData.length;
    }
    this.inboundStreams.delete(streamId);
  }

  /** DATA held for streams that are reset by now. */
  receiveHeldChunks(chunks: readonly DataChunk[]) {
    const streamIds = new Set<number>();
    for (const chunk of chunks) {
      this.getInboundStream(chunk.streamId).addChunk(chunk);
      streamIds.add(chunk.streamId);
    }
    for (const streamId of streamIds) {
      this.deliverMessages(this.getInboundStream(streamId));
    }
  }
}
