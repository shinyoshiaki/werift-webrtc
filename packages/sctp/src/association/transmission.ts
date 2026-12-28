// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { bundleChunks, selectControlChunks } from "../bundle";
import {
  type Chunk,
  CookieAckChunk,
  type CookieEchoChunk,
  DataChunk,
  ForwardTsnChunk,
  SackChunk,
  SCTP_COMMON_HEADER_SIZE,
} from "../chunk";
import { SCTP_STATE } from "../const";
import { bundleItem, chunkWireSize } from "./bundleItem";
import type { CongestionControl } from "./congestion";
import type { SctpContext } from "./context";
import { FLUSH_EVENT } from "./event";
import type { OutboundData } from "./outboundData";
import { SctpPacketKind } from "./packetKind";
import type { DataReceiver } from "./receiver";
import {
  type DataSender,
  type PacketFill,
  type RetransmitScan,
  TAKE_ABANDONED,
  TAKE_BLOCKED,
  TAKE_FULL,
} from "./sender";
import type { ReconfigRequestPlan, StreamReset } from "./streamReset";
// Classes that are only types here; scriptc compiles them only when loaded.
import "./congestion";
import "./context";
import "./outboundData";
import "./receiver";
import "./streamReset";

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
 * The packets of the running transmission: what goes together into the next
 * one, control chunks and DATA, and when a transmission is over.
 */
export class Transmission {
  private roundFirstPacket = false;
  /** Expired data was abandoned in this round, so the FORWARD-TSN goes out. */
  private roundAbandoned = false;
  /** The takeNewData / takeRetransmissions bits of the last packet. */
  private roundTaken = 0;
  private roundBurstLimit = 0;
  private roundScan: RetransmitScan = { earliestOpen: true };
  /** A COOKIE ACK is owed; the next transmission puts it first (RFC 9260 §5.1). */
  cookieAckPending = false;
  /** DATA bundled with the first COOKIE ECHO; a T1 retransmission resends them. */
  cookieEchoData?: DataChunk[];

  private readonly context: SctpContext;
  private readonly receiver: DataReceiver;
  private readonly congestion: CongestionControl;
  private readonly outbound: OutboundData;
  private readonly sender: DataSender;
  private readonly reset: StreamReset;

  constructor(
    context: SctpContext,
    receiver: DataReceiver,
    congestion: CongestionControl,
    outbound: OutboundData,
    sender: DataSender,
    reset: StreamReset,
  ) {
    this.context = context;
    this.receiver = receiver;
    this.congestion = congestion;
    this.outbound = outbound;
    this.sender = sender;
    this.reset = reset;
  }

  /** Whether a transmission has a chunk or control packet to send. */
  hasPendingTransmission() {
    if (
      this.context.associationState === SCTP_STATE.COOKIE_WAIT ||
      this.context.associationState === SCTP_STATE.COOKIE_ECHOED
    ) {
      return false;
    }
    return (
      this.outbound.outboundQueue.length > 0 ||
      this.outbound.retransmitCount > 0 ||
      this.cookieAckPending ||
      this.reset.reconfigRequestWanted ||
      !!(
        this.sender.forwardTsnChunk &&
        this.sender.forwardTsnPending &&
        this.context.remotePartialReliability
      )
    );
  }

  /** Returns whether it started a transmission. */
  transmitIfNeeded(): boolean {
    if (!this.hasPendingTransmission()) {
      if (
        this.context.associationState !== SCTP_STATE.COOKIE_WAIT &&
        this.context.associationState !== SCTP_STATE.COOKIE_ECHOED
      ) {
        this.outbound.outboundExpiryCancelIfIdle();
        this.context.pushEvent(FLUSH_EVENT);
      }
      return false;
    }
    return this.context.transmit();
  }

  /** The next packet of the transmission, if one runs and may go on. */
  pollPacket(): Buffer | undefined {
    if (!this.context.transmitting || this.context.packetPending)
      return undefined;
    if (this.context.roundEnded && !this.context.transmitRequested) {
      // The poll after the last packet of a round, and nobody asked for
      // another round. Every send and every SACK ends with one.
      this.context.roundEnded = false;
      this.context.transmitting = false;
      return undefined;
    }
    this.context.polling = true;
    try {
      const packet = this.nextTransmissionPacket();
      if (packet) this.context.packetPending = true;
      return packet;
    } catch (error) {
      // An unexpected exception ends this transmission. The chunks stay in
      // sentQueue, so T3 has to run to retry them.
      // Test: tests/receiveListenerError.test.ts "a transmit failure after T3 expiry is not an unhandled rejection and T3 is armed again"
      this.context.transmitting = false;
      this.context.roundActive = false;
      this.context.roundEnded = false;
      if (
        this.sender.timer3At === undefined &&
        this.outbound.sentQueue.length > 0
      ) {
        this.sender.timer3Start();
      }
      throw error;
    } finally {
      this.context.polling = false;
    }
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
      if (!this.context.roundActive) {
        if (!this.beginRound()) return undefined;
      } else if (!this.roundFirstPacket) {
        if (this.context.isStopped) {
          this.context.roundActive = false;
          this.context.transmitting = false;
          return undefined;
        }
        // The next packet: more DATA than the last one could hold, or DATA
        // queued (or marked for retransmission) while it was being sent; the
        // same burst allowance still applies.
        if (
          (this.roundTaken & TAKE_BLOCKED) !== 0 ||
          (this.outbound.outboundQueue.length === 0 &&
            this.outbound.retransmitCount === 0)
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
      const packet = this.context.serializeOrDrop(
        chunks,
        SctpPacketKind.transmission,
      );
      this.startTimer3For(chunks);
      if (packet) return packet;
    }
  }

  /** Starts a round; false when there is none to start (now). */
  private beginRound(): boolean {
    this.context.roundEnded = false;
    this.context.transmitRequested = false;
    // RFC 9260 §5.1: nothing but the COOKIE ECHO packet goes out before the
    // COOKIE ACK (transmitCookieEcho), and nothing at all before the INIT ACK.
    // CLOSED is before the handshake here (a stop is isStopped): the peer
    // would drop the DATA, and a partially reliable message is not resent.
    // Test: tests/associationTimers.test.ts "a message sent before the handshake is sent once connected (%s, %s)"
    if (
      this.context.isStopped ||
      this.context.associationState === SCTP_STATE.CLOSED ||
      this.context.associationState === SCTP_STATE.COOKIE_WAIT ||
      this.context.associationState === SCTP_STATE.COOKIE_ECHOED
    ) {
      this.context.transmitting = false;
      return false;
    }
    // A SACK or a window update with nothing to send (the common case for an
    // acknowledgement-only peer) must not build packet objects.
    if (!this.hasPendingTransmission()) {
      this.outbound.outboundExpiryCancelIfIdle();
      this.context.roundEnded = true;
      this.context.pushEvent(FLUSH_EVENT);
      return false;
    }
    this.context.roundActive = true;
    this.roundFirstPacket = true;
    this.roundAbandoned = false;
    this.roundTaken = 0;
    // The burst allowance is fixed when the round starts; a cwnd lowered
    // while a packet is on its way (T3 expiry) applies at once.
    this.roundBurstLimit = this.congestion.burstLimit(this.outbound.flightSize);
    this.roundScan.earliestOpen = true;
    this.roundScan.earliest = undefined;
    return true;
  }

  private endRound() {
    this.context.roundActive = false;
    this.context.roundEnded = true;
    if (this.roundAbandoned) {
      this.sender.updateAdvancedPeerAckPoint();
      // Send the FORWARD-TSN in the next round.
      if (this.sender.forwardTsnPending) this.context.transmitRequested = true;
    }
    this.outbound.outboundExpiryCancelIfIdle();
    this.context.pushEvent(FLUSH_EVENT);
  }

  /** The chunks of the round's next packet, committed; empty when nothing is left. */
  private buildTransmissionPacket(): Chunk[] {
    const capacity = this.context.mtu - SCTP_COMMON_HEADER_SIZE;
    for (;;) {
      const cwnd = Math.min(this.roundBurstLimit, this.congestion.cwnd);
      // One time for the whole packet: a lifetime that ran out between two
      // fragments would abandon the ones already in the packet.
      // Test: tests/sendClock.test.ts "a fragmented message is never sent with an empty payload (clock crosses after %i reads)"
      this.outbound.packetTime = undefined;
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
      this.sender.packetSentAt = undefined;
      if (this.outbound.retransmitCount > 0) {
        taken = this.sender.takeRetransmissions(
          cwnd,
          fill,
          capacity,
          this.roundScan,
        );
      }
      // Retransmissions go before any new DATA (RFC 9260 §6.1 C).
      if ((taken & (TAKE_BLOCKED | TAKE_FULL)) === 0) {
        taken |= this.sender.takeNewData(cwnd, fill, capacity);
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
          this.receiver.takeSack();
        } else {
          chunks.splice(controls.sackAt, 1);
        }
      }
      if (chunks.length === 0 && removed) continue;
      // The RE-CONFIG timer starts with the packet: a response can arrive
      // while the send is pending, and cancelling the timer must not be undone
      // by a later start.
      if (controls && controls.reconfig) this.reset.timerReconfigStart();
      return chunks;
    }
  }

  /** T3-rtx for a packet of a transmission that is being handed over. */
  private startTimer3For(chunks: readonly Chunk[]) {
    const scan = this.roundScan;
    for (const chunk of chunks) {
      if (chunk === scan.earliest) {
        // RFC 9260 §6.3.2 R3: the earliest outstanding chunk was resent.
        this.sender.timer3Restart(this.sender.packetSentAt);
        scan.earliest = undefined;
      } else if (
        // RFC 9260 §6.3.2 R1: any DATA sent (a retransmission too) starts
        // T3-rtx when it is not running.
        // Test: tests/sctp.test.ts "T3 満了後に先頭以外の DATA だけを再送しても T3 を起動する"
        (chunk instanceof DataChunk || chunk instanceof ForwardTsnChunk) &&
        this.sender.timer3At === undefined
      ) {
        this.sender.timer3Start(this.sender.packetSentAt);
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
    const sackSize = this.receiver.pendingSackWireSize();
    // Never to a peer without PR-SCTP (RFC 3758 §3.3), e.g. one that stopped
    // announcing it on a restart after this FORWARD-TSN was built.
    const forwardTsn =
      this.sender.forwardTsnChunk &&
      this.sender.forwardTsnPending &&
      this.context.remotePartialReliability
        ? this.sender.forwardTsnChunk
        : undefined;
    let reconfigPlan: ReconfigRequestPlan | undefined;
    if (this.reset.reconfigRequestWanted) {
      reconfigPlan = this.reset.planReconfigRequest();
      // No request may be made now (see planReconfigRequest).
      if (!reconfigPlan) this.reset.reconfigRequestWanted = false;
    }
    if (!cookie && !forwardTsn && !reconfigPlan) {
      if (sackSize === 0) return;
      if (sackSize <= capacity) {
        // The SACK alone, which nearly every packet of an exchange carries:
        // nothing to select.
        return {
          chunks: [this.receiver.outboundSack] as Chunk[],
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
            ? {
                type: SackChunk.type,
                size: sackSize,
                chunk: this.receiver.outboundSack,
              }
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
      } else if (chunk === this.receiver.outboundSack) {
        sackAt = chunks.length;
      } else if (chunk === forwardTsn) {
        this.sender.forwardTsnPending = false;
      } else if (reconfigPlan && chunk === reconfigPlan.chunk) {
        this.reset.reconfigRequestWanted = false;
        this.reset.commitReconfigRequest(reconfigPlan);
        reconfig = true;
      }
      chunks.push(chunk);
    }
    // A FORWARD-TSN or RE-CONFIG request that did not fit goes first in the
    // next round (a SACK left behind keeps its own schedule).
    // Test: tests/bundling.test.ts "制御チャンクの合計が MTU を超えるときは、収まらない分を次の周回に送り、どのパケットも MTU 以内に収める"
    const deferred = selected.deferred.some(
      (item) => item.chunk !== this.receiver.outboundSack,
    );
    if (deferred) this.context.transmitRequested = true;
    return {
      chunks,
      used: selected.used,
      sackAt,
      deferred,
      reconfig,
    };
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
  sendCookieEcho(echo: CookieEchoChunk) {
    const retransmission = this.cookieEchoData !== undefined;
    const echoSize = chunkWireSize(echo);
    const packetCapacity = this.context.mtu - SCTP_COMMON_HEADER_SIZE;
    const data: DataChunk[] = [];
    let abandoned = false;
    let sack: SackChunk | undefined;
    // One time for the whole packet, as in buildTransmissionPacket().
    this.outbound.packetTime = undefined;
    if (!retransmission) {
      // Take the SACK before taking new DATA so the data capacity already
      // reserves room for it: every chunk taken (sentCount, flightSize) must
      // be in the one packet that is actually sent. A SACK that does not fit
      // next to the COOKIE ECHO waits for the COOKIE ACK (its delayed ACK
      // timer keeps running).
      if (echoSize + this.receiver.pendingSackWireSize() <= packetCapacity) {
        sack = this.receiver.takeSack();
      }
      const fill: PacketFill = {
        chunks: data,
        used: echoSize + (sack ? chunkWireSize(sack) : 0),
      };
      const cwnd = Math.min(
        this.outbound.flightSize + 4 * this.context.maxPayloadSize,
        this.congestion.cwnd,
      );
      abandoned =
        (this.sender.takeNewData(cwnd, fill, packetCapacity) &
          TAKE_ABANDONED) !==
        0;
      removeAbandoned(data);
      this.cookieEchoData = data.slice();
    } else {
      for (const chunk of this.cookieEchoData!) {
        if (chunk.acked || chunk.abandoned) continue;
        // The lifetime or retransmission limit may have run out meanwhile:
        // same rule as every other retransmission.
        if (this.outbound.maybeAbandon(chunk)) {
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
      if (
        echoSize + dataSize + this.receiver.pendingSackWireSize() <=
        packetCapacity
      ) {
        sack = this.receiver.takeSack();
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
        this.outbound.flightSizeIncrease(chunk);
        chunk.misses = 0;
        this.outbound.setRetransmitPending(chunk, false);
        chunk.sentCount++;
        resentData = true;
      }
    }
    // The transmit() of the COOKIE ACK sends the FORWARD-TSN.
    if (abandoned) this.sender.updateAdvancedPeerAckPoint();
    if (resentData) {
      // Resent DATA restarts T3-rtx like any other retransmission (RFC 9260
      // §6.3.2 R3): T3 may have expired while COOKIE_ECHOED, and this resend
      // cleared the retransmit marks that would otherwise restart it.
      // Test: tests/bundling.test.ts "T3 が COOKIE_ECHOED 中に満了し T1 で DATA を再送しても、COOKIE ACK 後に T3 が動き、SACK がなければ再送する"
      this.sender.timer3Restart();
    } else if (
      this.sender.timer3At === undefined &&
      chunks.some((chunk) => chunk instanceof DataChunk)
    ) {
      this.sender.timer3Start();
    }
    this.context.sendDirect(chunks, SctpPacketKind.cookieEcho);
    if (this.context.isStopped) return;
    this.outbound.outboundExpiryCancelIfIdle();
    this.context.pushEvent(FLUSH_EVENT);
  }
}
