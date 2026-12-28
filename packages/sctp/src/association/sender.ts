// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { fitsInPacket } from "../bundle";
import {
  type Chunk,
  type DataChunk,
  ForwardTsnChunk,
  type SackChunk,
} from "../chunk";
import { uint32Gt, uint32Gte } from "../imports/commonSansIo";
import { chunkWireSize } from "./bundleItem";
import type { CongestionControl } from "./congestion";
import type { SctpContext } from "./context";
import { SCTP_DATA_UNORDERED } from "./dataFlags";
import { SctpSendResult } from "./event";
import { sortedKeys } from "./fields";
import type { OutboundData } from "./outboundData";
import { INITIAL_RWND } from "./receiver";
import type { RttEstimator } from "./rtt";
import { SCTP_TSN_MODULO, tsnMinusOne } from "./tsn";
// Classes that are only types here; scriptc compiles them only when loaded.
import "./congestion";
import "./context";
import "./outboundData";
import "./rtt";

/** takeNewData result bits. */
export const TAKE_ABANDONED = 1;
/** cwnd / rwnd let no more DATA go in this transmission. */
export const TAKE_BLOCKED = 2;
/** The packet is full; the next chunk starts the next packet. */
export const TAKE_FULL = 4;

/** The packet buildTransmissionPacket() is filling: its chunks and their wire size. */
export type PacketFill = { chunks: Chunk[]; used: number };

/**
 * RFC 9260 §6.3.2 R3 across the packets of one transmission: whether the
 * earliest outstanding chunk is still to be looked at, and the chunk resent
 * as it (T3-rtx restarts after its packet).
 */
export type RetransmitScan = { earliestOpen: boolean; earliest?: DataChunk };

/**
 * The sending side: which DATA goes into the next packet, what a SACK
 * acknowledges, the retransmission of the rest (T3-rtx, Fast Retransmit), and
 * the FORWARD-TSN that moves the peer past abandoned messages.
 */
export class DataSender {
  /** The peer's a_rwnd in its last SACK, INIT or INIT ACK. */
  peerAdvertisedRwnd = INITIAL_RWND;
  private get peerRwnd() {
    // RFC 9260 §6.2.1(D-ii): available receiver window = a_rwnd - outstanding DATA.
    return Math.max(0, this.peerAdvertisedRwnd - this.outbound.flightSize);
  }
  /** FORWARD-TSN kept until the peer's SACK covers it, so a lost one can be resent. */
  forwardTsnChunk?: ForwardTsnChunk;
  forwardTsnPending = false;
  /** The cumulative TSN of the last SACK. */
  private lastSackedTsn: number;
  private advancedPeerAckTsn: number;
  /** When the new DATA of the packet being built was sent; T3 starts then too. */
  packetSentAt?: number;
  /**t3 is wait for data sack */
  timer3At?: number;

  private readonly context: SctpContext;
  private readonly rtt: RttEstimator;
  private readonly congestion: CongestionControl;
  private readonly outbound: OutboundData;

  constructor(
    context: SctpContext,
    rtt: RttEstimator,
    congestion: CongestionControl,
    outbound: OutboundData,
  ) {
    this.context = context;
    this.rtt = rtt;
    this.congestion = congestion;
    this.outbound = outbound;
    this.lastSackedTsn = tsnMinusOne(outbound.localTsn);
    this.advancedPeerAckTsn = this.lastSackedTsn;
  }

  /** The peer acknowledged all DATA up to the boundary of our request. */
  isResetBoundaryAcknowledged() {
    const request = this.outbound.reconfigRequest;
    return (
      request !== undefined && uint32Gte(this.lastSackedTsn, request.lastTsn)
    );
  }

  /** Processes a SACK; false for one older than the last. */
  acknowledge(chunk: SackChunk): boolean {
    if (uint32Gt(this.lastSackedTsn, chunk.cumulativeTsn)) return false;

    const receivedAt = this.context.monotonicNow();
    const receivedTime = receivedAt / 1000;
    this.lastSackedTsn = chunk.cumulativeTsn;
    const cwndFullyUtilized = this.outbound.flightSize >= this.congestion.cwnd;
    let done = 0,
      doneBytes = 0;

    // # handle acknowledged data
    while (
      this.outbound.sentQueue.length > 0 &&
      uint32Gte(this.lastSackedTsn, this.outbound.sentQueue.peek()!.tsn)
    ) {
      const sChunk = this.outbound.sentQueue.shift()!;
      done++;
      this.outbound.setRetransmitPending(sChunk, false);
      if (!sChunk.abandoned && (sChunk.acked || sChunk.reneged)) {
        this.outbound.renegingCandidateCount--;
      }
      if (!sChunk.acked) {
        doneBytes += sChunk.bookSize;
      }
      this.outbound.flightSizeDecrease(sChunk);
      // Removed from sentQueue by the cumulative ACK: remember it is
      // acknowledged (a COOKIE ECHO T1 retransmission still refers to the
      // chunks bundled with the first COOKIE ECHO).
      sChunk.acked = true;

      if (done === 1 && sChunk.sentCount === 1) {
        this.rtt.updateRto(receivedTime - sChunk.sentTime!);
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

      for (const sChunk of this.outbound.sentQueue) {
        if (uint32Gt(sChunk.tsn, highestSeenTsn)) {
          break;
        }
        if (gapAcked.has(sChunk.tsn) && !sChunk.acked) {
          if (!sChunk.abandoned && !sChunk.reneged) {
            this.outbound.renegingCandidateCount++;
          }
          doneBytes += sChunk.bookSize;
          sChunk.acked = true;
          sChunk.reneged = false;
          // A pending retransmission is moot once the peer holds the chunk.
          this.outbound.setRetransmitPending(sChunk, false);
          this.outbound.flightSizeDecrease(sChunk);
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
    if (this.outbound.renegingCandidateCount > 0) {
      for (const sChunk of this.outbound.sentQueue) {
        // Abandoned chunks are never retransmitted nor counted in flight again.
        if (seen?.has(sChunk.tsn) || sChunk.abandoned) continue;
        if (sChunk.acked) {
          sChunk.acked = false;
          sChunk.reneged = true;
          // Outstanding again, so it is counted in flight until resent or acked.
          this.outbound.flightSizeIncrease(sChunk);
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
      for (const sChunk of this.outbound.sentQueue) {
        if (uint32Gt(sChunk.tsn, highestNewlyAcked)) {
          break;
        }
        if (!seen!.has(sChunk.tsn)) {
          loss = this.strikeChunk(sChunk) || loss;
        }
      }
    }

    // # adjust congestion window
    this.congestion.onSack(
      chunk.cumulativeTsn,
      doneBytes,
      done > 0 && cwndFullyUtilized,
      loss ? this.outbound.sentQueue.last()!.tsn : undefined,
      this.outbound.retransmitCount > 0,
    );

    if (this.outbound.sentQueue.length === 0) {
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
    return true;
  }

  /**
   * Adds the chunks marked for retransmission to `fill`, in sentQueue order,
   * as far as cwnd and the packet's room allow, and commits each as resent.
   * Expired ones are abandoned instead. Returns a bitmask of
   * {@link TAKE_ABANDONED}, {@link TAKE_BLOCKED} (cwnd) and {@link TAKE_FULL}.
   */
  takeRetransmissions(
    cwnd: number,
    fill: PacketFill,
    capacity: number,
    scan: RetransmitScan,
  ): number {
    let result = 0;
    for (const dataChunk of this.outbound.sentQueue) {
      if (dataChunk.retransmit && (dataChunk.acked || dataChunk.abandoned)) {
        // Acked or abandoned after being marked; nothing to resend.
        this.outbound.setRetransmitPending(dataChunk, false);
      }
      if (dataChunk.retransmit) {
        // The lifetime may have run out while the chunk waited for cwnd.
        if (
          this.outbound.isExpired(dataChunk) &&
          this.outbound.maybeAbandon(dataChunk)
        ) {
          result |= TAKE_ABANDONED;
          continue;
        }
        if (
          !this.congestion.fastRecoveryTransmit &&
          this.outbound.flightSize >= cwnd
        ) {
          result |= TAKE_BLOCKED;
          break;
        }
        const size = chunkWireSize(dataChunk);
        if (!fitsInPacket(fill.used, size, capacity)) {
          // The next packet; the Fast Retransmit allowance is kept for it.
          result |= TAKE_FULL;
          break;
        }
        this.congestion.fastRecoveryTransmit = false;
        this.outbound.flightSizeIncrease(dataChunk);

        dataChunk.misses = 0;
        this.outbound.setRetransmitPending(dataChunk, false);
        dataChunk.reneged = false;
        dataChunk.sentCount++;
        fill.chunks.push(dataChunk);
        fill.used += size;

        if (scan.earliestOpen) scan.earliest = dataChunk;
      }
      scan.earliestOpen = false;
      if (this.outbound.retransmitCount === 0) break;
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
  takeNewData(cwnd: number, fill: PacketFill, capacity: number): number {
    let result = 0;
    let sentAt: number | undefined;
    while (this.outbound.outboundQueue.length > 0) {
      const chunk = this.outbound.outboundQueue.peek()!;
      // A message that expired while waiting for cwnd/rwnd is never sent; its
      // TSNs are already assigned, so it is abandoned and skipped by FORWARD-TSN.
      // A message the expiry timer already abandoned in place goes the same way.
      if (chunk.abandoned || this.outbound.isExpired(chunk)) {
        this.outbound.outboundQueue.shift();
        this.outbound.sentQueue.push(chunk);
        // The expiry timer settled the send() of a chunk it abandoned.
        if (chunk.abandoned) this.outbound.waiters.dropDoneSendWaiters();
        else
          this.outbound.waiters.resolveSendWaiters(
            chunk,
            SctpSendResult.abandoned,
          );
        this.outbound.abandonMessage(this.outbound.sentQueue.length - 1);
        result |= TAKE_ABANDONED;
        continue;
      }
      if (
        this.outbound.flightSize >= cwnd ||
        this.peerRwnd <= 0 ||
        (chunk.bookSize > this.peerRwnd && this.outbound.flightSize > 0)
      ) {
        result |= TAKE_BLOCKED;
        break;
      }
      const size = chunkWireSize(chunk);
      if (!fitsInPacket(fill.used, size, capacity)) {
        result |= TAKE_FULL;
        break;
      }
      this.outbound.outboundQueue.shift();

      this.outbound.sentQueue.push(chunk);
      // Settled right before the packet holding it is handed over (this runs
      // in the same synchronous step), in queue order like the waiters.
      this.outbound.waiters.resolveSendWaiters(chunk, SctpSendResult.sent);
      this.outbound.flightSizeIncrease(chunk);

      // # update counters
      chunk.sentCount++;
      sentAt ??= this.context.monotonicNow();
      chunk.sentTime = sentAt / 1000;

      fill.chunks.push(chunk);
      fill.used += size;
    }
    this.packetSentAt = sentAt;
    return result;
  }

  /**
   * T3-rtx must run while DATA is in flight (RFC 9260 §6.3.2 R1). Called on
   * entering ESTABLISHED, where nothing else may start it for DATA sent with
   * the COOKIE ECHO.
   * Test: tests/bundling.test.ts "T3 が COOKIE_ECHOED 中に満了し T1 で DATA を再送しても、COOKIE ACK 後に T3 が動き、SACK がなければ再送する"
   */
  ensureTimer3ForFlight() {
    if (this.context.isStopped || this.timer3At !== undefined) return;
    if (this.outbound.flightSize > 0) this.timer3Start();
  }

  /**t3 is wait for data sack */
  timer3Start(now?: number) {
    if (this.context.isStopped) return;
    if (this.timer3At !== undefined) throw new Error("T3 is running");
    this.timer3Restart(now);
  }

  timer3Restart(now?: number) {
    if (this.context.isStopped) return;
    // RFC 9260 requires restarting T3-rtx with the current RTO.
    this.timer3At = this.rtt.rtoFromNow(now);
  }

  timer3Cancel() {
    this.timer3At = undefined;
  }

  timer3Expired() {
    this.timer3At = undefined;
    if (this.context.isStopped) return;

    // # mark retransmit or abandoned chunks
    // RFC 9260 §6.3.3 (E3): only outstanding chunks; gap-acked ones are kept
    // for reneging but not retransmitted.
    this.outbound.sentQueue.forEach((chunk) => {
      if (chunk.acked || chunk.abandoned) return;
      // Resent by this timer: Fast Retransmit may resend it once more.
      chunk.fastRetransmitted = false;
      chunk.misses = 0;
      if (!this.outbound.maybeAbandon(chunk, this.context.now())) {
        this.outbound.setRetransmitPending(chunk, true);
      }
      this.outbound.flightSizeDecrease(chunk);
    });
    this.updateAdvancedPeerAckPoint();
    // An unacknowledged FORWARD-TSN may have been lost; resend it.
    if (this.forwardTsnChunk) {
      this.forwardTsnPending = true;
    }

    // # adjust congestion window
    this.congestion.onTimeout();

    this.context.transmit();
  }

  /** Drops the FORWARD-TSN once acknowledged; otherwise keeps T3 running to resend it. */
  private settleForwardTsn(sackedTsn: number) {
    if (!this.forwardTsnChunk) return;
    if (uint32Gte(sackedTsn, this.forwardTsnChunk.cumulativeTsn)) {
      this.forwardTsnChunk = undefined;
      this.forwardTsnPending = false;
      if (this.outbound.sentQueue.length === 0) this.timer3Cancel();
    } else if (this.timer3At === undefined) {
      this.timer3Start();
    }
  }

  updateAdvancedPeerAckPoint() {
    if (uint32Gt(this.lastSackedTsn, this.advancedPeerAckTsn)) {
      this.advancedPeerAckTsn = this.lastSackedTsn;
    }
    // Nearly every SACK: nothing to skip, so nothing to build.
    if (!this.outbound.sentQueue.peek()?.abandoned) return;

    // Carry over streams of an unacknowledged FORWARD-TSN that this one replaces.
    const streams = new Map<number, number>();
    if (this.forwardTsnChunk) {
      for (const [streamId, seq] of this.forwardTsnChunk.streams) {
        streams.set(streamId, seq);
      }
    }
    const reset = this.outbound.reconfigRequest;
    if (reset && this.isResetBoundaryAcknowledged()) {
      // The peer moved past the old sequences itself.
      for (const streamId of reset.streams) streams.delete(streamId);
    }
    let skipped = false;
    while (
      this.outbound.sentQueue.length > 0 &&
      this.outbound.sentQueue.peek()!.abandoned
    ) {
      // The peer may perform the reset before this FORWARD-TSN arrives. Up to
      // the boundary it then ignores it; beyond, the old SSN would move the
      // new sequence. The rest follows when the boundary is acknowledged.
      // Test: tests/reconfig.test.ts "a FORWARD-TSN that names a stream being reset ends at the boundary of the reset"
      if (
        reset &&
        uint32Gt(this.outbound.sentQueue.peek()!.tsn, reset.lastTsn) &&
        reset.streams.some((streamId) => streams.has(streamId))
      ) {
        break;
      }
      skipped = true;
      const chunk = this.outbound.sentQueue.shift()!;
      this.outbound.flightSizeDecrease(chunk);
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
    if (!this.outbound.maybeAbandon(chunk, this.context.now())) {
      this.outbound.setRetransmitPending(chunk, true);
    }
    chunk.acked = false;
    this.outbound.flightSizeDecrease(chunk);
    return true;
  }
}
