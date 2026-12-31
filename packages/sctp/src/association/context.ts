// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { type Chunk, InitChunk, serializePacket } from "../chunk";
import { SCTP_STATE } from "../const";
import { FifoQueue } from "../imports/commonSansIo";
import type { SCTPConnectionState, SctpEvent } from "./output";
import {
  DEFAULT_SCTP_MTU,
  maxPayloadSizeForMtu,
  validateSctpMtu,
} from "./wire";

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

export type SctpLog = (
  message: string,
  detail?: unknown,
  detail2?: unknown,
) => void;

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

export function sendFailureText(kind: number): string {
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

/** A packet that waits for no other one. */
interface DirectPacket {
  readonly data: Buffer;
  readonly kind: number;
}

/**
 * What every part of an association shares: its state and addressing, the
 * clocks, the outputs that wait for the host, and the request to transmit. It
 * knows none of the parts: references go one way only, as the native library
 * counts references and a cycle would keep a dropped association.
 */
export class SctpContext {
  associationState: SCTP_STATE = SCTP_STATE.CLOSED;
  state: SCTPConnectionState = "new";
  isStopping = false;
  isClosed = false;
  private readonly localPort: number;
  /** See {@link SctpAssociation.remotePartialReliability}. */
  remotePartialReliability = false;
  remotePort?: number;
  remoteVerificationTag = 0;
  readonly mtu: number;
  /** One DATA chunk of a full packet holds this much user data. */
  readonly maxPayloadSize: number;
  /** From transmit() until its last round ended. */
  transmitting = false;
  /** transmit() was called while a transmission runs: do one more round. */
  transmitRequested = false;
  // # the round of the transmission that runs (see nextTransmissionPacket)
  roundActive = false;
  /** A round ended; its flush event may ask for another one. */
  roundEnded = false;
  /**
   * While set, transmit() only records the request: the COOKIE ACK path
   * holds it over the connected event so the DATA its subscribers queue goes
   * into the COOKIE ACK's packet.
   */
  transmitHeld = false;

  // outputs
  // A host with `onOutput` takes each one out as it comes, so the oldest has a
  // field of its own: a queue that empties every time allocates every time.
  /** The oldest event; `events` has the ones after it. */
  private firstEvent?: SctpEvent;
  private readonly events = new FifoQueue<SctpEvent>();
  /** The oldest of the packets that wait for nothing, already serialized. */
  firstDirectPacket?: DirectPacket;
  readonly directPackets = new FifoQueue<DirectPacket>();
  /** A transmission packet was taken out and packetSent() did not follow yet. */
  packetPending = false;
  /** pollPacket() builds a packet: its events wait for the host's next poll. */
  polling = false;

  private readonly wallClock?: () => number;
  private readonly monotonicClock?: () => number;
  private readonly onOutput?: () => void;
  readonly log?: SctpLog;

  constructor(options: SctpAssociationOptions) {
    this.localPort = options.port ?? 5000;
    this.wallClock = options.now;
    this.monotonicClock = options.monotonicNow;
    this.onOutput = options.onOutput;
    this.log = options.log;
    this.mtu = options.mtu ?? DEFAULT_SCTP_MTU;
    validateSctpMtu(this.mtu);
    this.maxPayloadSize = maxPayloadSizeForMtu(this.mtu);
  }

  /** Wall clock, only for the absolute lifetime of a message and the cookie. */
  now(): number {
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

  pushEvent(event: SctpEvent) {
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

  /** `chunks` as a packet to the peer; undefined when it cannot be sent. */
  serialize(chunks: readonly Chunk[], kind: number): Buffer | undefined {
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
  serializeOrDrop(chunks: readonly Chunk[], kind: number): Buffer | undefined {
    try {
      return this.serialize(chunks, kind);
    } catch (error) {
      this.log?.(sendFailureText(kind), (error as Error).message);
      return undefined;
    }
  }

  /** Queues `chunks` as one packet that waits for no other. */
  sendDirect(chunks: readonly Chunk[], kind: number) {
    const data = this.serializeOrDrop(chunks, kind);
    if (!data) return;
    const packet: DirectPacket = { data, kind };
    if (this.firstDirectPacket === undefined) this.firstDirectPacket = packet;
    else this.directPackets.push(packet);
    this.wake();
  }

  get isStopped() {
    return this.isStopping || this.isClosed;
  }

  /**
   * Starts a transmission, or asks the running one for another round. Returns
   * whether it started one. The host takes its packets out with pollPacket().
   */
  transmit(): boolean {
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

  /** Takes the oldest of the packets that wait for nothing out. */
  takeDirectPacket(): DirectPacket | undefined {
    const direct = this.firstDirectPacket;
    if (direct !== undefined) {
      this.firstDirectPacket = this.directPackets.shift();
    }
    return direct;
  }
}
