// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { Message } from "../../stun/message";
import { getRawAttributeValue } from "../../stun/rawAttributeValue";

import {
  decodeSpedAck,
  decodeSpedData,
  encodeSpedAck,
  encodeSpedData,
  spedDataCrc32,
} from "./codec";
import { DTLS_IN_STUN_ACK, DTLS_IN_STUN_DATA } from "./constants";
import {
  estimatedStunSizeAfterSped,
  maxPayloadFitting,
  remainingDataValueBudget,
  stunFitsPathMtu,
} from "./mtu";
import type { SpedPeerSupport, SpedState } from "./types";

/**
 * Un-ACKed L1 datagram with its own send state. The `sent` flag travels with
 * the packet object so partial ACKs (which remove entries and shift positions)
 * can never misattribute "already sent" to a different packet.
 */
interface L1Entry {
  packet: Buffer;
  sent: boolean;
}

/**
 * Per-ICE-generation SPED draft-00 session (L1 / L2).
 * DTLS record ACK state stays in the DTLS engine.
 */
export class SpedSession {
  state: SpedState;
  peerSupport: SpedPeerSupport = "unknown";
  generation: number;
  /** Un-ACKed current DTLS flight datagrams (defensive copies). */
  private l1: L1Entry[] = [];
  /**
   * First L1 flight bytes. Fallback sends this snapshot even if later
   * MTU shrink re-fragments `l1` for STUN embedding.
   */
  private originalFallbackFlight?: Buffer[];
  /** Pending CRC-32 values to advertise, receive order. May exceed 4. */
  private l2: number[] = [];
  private roundRobinIndex = 0;
  private firstAuthenticatedSeen = false;
  private totalRetransmitCount = 0;
  /**
   * A Binding of this generation carried a non-empty DATA (a handshake
   * packet the peer may have injected), not only the capability
   * advertisement.
   */
  handshakeDataSent = false;

  constructor(generation: number, state: SpedState = "probing") {
    this.generation = generation;
    this.state = state;
  }

  get l1Datagrams(): Buffer[] {
    return this.l1.map((entry) => Buffer.from(entry.packet));
  }

  get hasL1(): boolean {
    return this.l1.length > 0;
  }

  get l2Crcs(): number[] {
    return [...this.l2];
  }

  get embedding(): boolean {
    return this.state === "probing" || this.state === "active";
  }

  get retransmissions(): number {
    return this.totalRetransmitCount;
  }

  /**
   * Terminal stop: ICE failed / DTLS error / connection close.
   * ICE restart {@link reset} is required before probing again.
   */
  abort(): void {
    this.l1 = [];
    this.originalFallbackFlight = undefined;
    this.l2 = [];
    this.roundRobinIndex = 0;
    this.peerSupport = "unknown";
    this.state = "disabled";
    this.firstAuthenticatedSeen = false;
    this.handshakeDataSent = false;
  }

  replaceL1(packets: readonly Buffer[]): void {
    if (this.state === "disabled") {
      return;
    }
    this.l1 = packets.map((packet) => {
      const copy = Buffer.alloc(packet.length);
      packet.copy(copy);
      return { packet: copy, sent: false };
    });
    if (this.originalFallbackFlight == null && this.l1.length > 0) {
      this.originalFallbackFlight = this.l1.map((entry) =>
        Buffer.from(entry.packet),
      );
    }
    this.roundRobinIndex = 0;
  }

  clearL1(): void {
    this.l1 = [];
    this.roundRobinIndex = 0;
  }

  queueAck(crc: number): void {
    if (this.state === "disabled") {
      return;
    }
    const value = crc >>> 0;
    if (this.l2.includes(value)) {
      return;
    }
    this.l2.push(value);
  }

  /** CRCs to put on this Binding (head of L2, hard cap 4). */
  peekAcksForBinding(): number[] {
    return this.l2.slice(0, 4);
  }

  /** Drop ACKs that were placed on a Binding; remainder stays for the next one. */
  consumeAcks(count: number): void {
    if (count <= 0) {
      return;
    }
    this.l2.splice(0, count);
  }

  applyAckCrcs(crcs: readonly number[]): void {
    if (crcs.length === 0) {
      return;
    }
    const set = new Set(crcs.map((crc) => crc >>> 0));
    // entry 単位で除去するため送信済みフラグは残存パケットに正しく追従する。
    this.l1 = this.l1.filter((entry) => !set.has(spedDataCrc32(entry.packet)));
    if (this.roundRobinIndex >= this.l1.length) {
      this.roundRobinIndex = 0;
    }
  }

  /**
   * First current-generation authenticated Binding: DATA present (including
   * empty) → supported; missing DATA → unsupported / fallback.
   */
  noteAuthenticatedBindingHasData(hasData: boolean): SpedState {
    if (this.firstAuthenticatedSeen) {
      return this.state;
    }
    this.firstAuthenticatedSeen = true;
    if (hasData) {
      this.peerSupport = "supported";
      if (this.state === "probing") {
        this.state = "active";
      }
    } else {
      this.peerSupport = "unsupported";
      this.state = "fallback";
    }
    return this.state;
  }

  /**
   * The selected path cannot carry SPED (relay / TURN) before any eligible
   * authenticated Binding decided support: send the handshake directly.
   * Peer support stays unknown.
   * @returns true when this moved probing to fallback.
   */
  fallBackUndecided(): boolean {
    if (this.state !== "probing" || this.peerSupport !== "unknown") {
      return false;
    }
    this.state = "fallback";
    return true;
  }

  completeHandshake(): void {
    if (this.state === "disabled") {
      return;
    }
    this.l1 = [];
    this.originalFallbackFlight = undefined;
    this.l2 = [];
    this.roundRobinIndex = 0;
    this.state = "complete";
  }

  /** Association selected a direct (for example DTLS 1.2) carrier. */
  commitDirectFallback(): void {
    this.l1 = [];
    this.originalFallbackFlight = undefined;
    this.l2 = [];
    this.roundRobinIndex = 0;
    this.state = "fallback";
  }

  reset(generation: number): void {
    this.generation = generation;
    this.l1 = [];
    this.originalFallbackFlight = undefined;
    this.l2 = [];
    this.roundRobinIndex = 0;
    this.peerSupport = "unknown";
    this.state = "probing";
    this.firstAuthenticatedSeen = false;
    this.handshakeDataSent = false;
  }

  /** Original L1 bytes for exact-same-flight fallback. */
  fallbackFlightBytes(): Buffer[] {
    const source = this.originalFallbackFlight ?? this.l1;
    return source.map((packet) => Buffer.from(packet));
  }

  private selectDataPayloadIndex(maxValueBytes: number): number | undefined {
    if (this.l1.length === 0 || maxValueBytes <= 0) {
      return undefined;
    }
    const start = this.roundRobinIndex % this.l1.length;
    for (let offset = 0; offset < this.l1.length; offset++) {
      const index = (start + offset) % this.l1.length;
      const entry = this.l1[index]!;
      if (entry.packet.length <= maxValueBytes) {
        this.roundRobinIndex = (index + 1) % this.l1.length;
        return index;
      }
    }
    return undefined;
  }

  /**
   * ACK then DATA (draft §4.2), both before MESSAGE-INTEGRITY.
   * Returns false when even empty DATA would exceed the path MTU.
   */
  decorate(message: Message): boolean {
    if (!this.embedding) {
      return true;
    }
    const acks = this.peekAcksForBinding();
    const ackValue = encodeSpedAck(acks).value;
    const budget = remainingDataValueBudget(message, ackValue);
    const maxPayload = maxPayloadFitting(budget);
    const selectedIndex = this.selectDataPayloadIndex(maxPayload);
    const selected =
      selectedIndex === undefined ? undefined : this.l1[selectedIndex]!;
    const dataValue =
      selected === undefined ? Buffer.alloc(0) : Buffer.from(selected.packet);
    const size = estimatedStunSizeAfterSped(message, ackValue, dataValue);
    if (!stunFitsPathMtu(size)) {
      return false;
    }
    if (selected !== undefined) {
      // 再送判定はパケットに紐づく送信済みフラグで行う。部分 ACK で位置が
      // ずれても別パケットを送信済みと誤認しない。
      if (selected.sent) this.totalRetransmitCount++;
      selected.sent = true;
    }
    message.appendRawAttribute(DTLS_IN_STUN_ACK, ackValue);
    message.appendRawAttribute(
      DTLS_IN_STUN_DATA,
      encodeSpedData(dataValue).value,
    );
    if (dataValue.length > 0) {
      this.handshakeDataSent = true;
    }
    this.consumeAcks(acks.length);
    return true;
  }

  /**
   * Empty C070 only: advertise SPED support without moving L1 / L2 / ACK
   * onto a non-association pair.
   */
  decorateCapabilityAdvertisement(message: Message): boolean {
    if (!this.embedding) {
      return true;
    }
    const empty = Buffer.alloc(0);
    const size = estimatedStunSizeAfterSped(message, empty, empty);
    if (!stunFitsPathMtu(size)) {
      return false;
    }
    message.appendRawAttribute(DTLS_IN_STUN_DATA, encodeSpedData(empty).value);
    return true;
  }

  /**
   * DATA (or ACK, see {@link carriesSped}) present → supported. Missing it
   * does not lock unsupported (unconfirmed prflx / non-association pair).
   */
  receiveCapabilityAdvertisement(message: Message): void {
    if (this.state === "disabled") {
      return;
    }
    if (carriesSped(message)) {
      this.noteAuthenticatedBindingHasData(true);
    }
  }

  receiveAuthenticated(message: Message): {
    inject?: Buffer;
    fallback: boolean;
  } {
    if (this.state === "disabled") {
      return { fallback: false };
    }
    const dataValue = getRawAttributeValue(message, DTLS_IN_STUN_DATA);
    const ackValue = getRawAttributeValue(message, DTLS_IN_STUN_ACK);
    const state = this.noteAuthenticatedBindingHasData(carriesSped(message));
    if (ackValue) {
      const decoded = decodeSpedAck(ackValue);
      if (decoded.kind === "crcs") {
        this.applyAckCrcs(decoded.crcs);
      }
    }
    if (dataValue === undefined) {
      return { fallback: state === "fallback" };
    }
    const decoded = decodeSpedData(dataValue);
    if (decoded.kind === "empty") {
      return { fallback: false };
    }
    if (decoded.kind === "invalid-demux") {
      return { fallback: false };
    }
    this.queueAck(spedDataCrc32(decoded.bytes));
    return { inject: decoded.bytes, fallback: false };
  }
}

/**
 * The Binding shows the peer runs SPED: it carries DTLS-IN-STUN-DATA, or
 * DTLS-IN-STUN-ACK without it. draft-00 §4.3 decides support on DATA alone,
 * and §3.3.2.1 requires DATA (possibly empty) on every Binding while SPED is
 * active, but pion/webrtc#3362 sends ACK-only Bindings once it acknowledged
 * our flight before its own flight exists. Only a SPED agent sends ACK, so
 * treating it as support does not mistake a non-SPED peer for one.
 * @see tests/sped/session.test.ts "ACK だけの最初の Binding でも相手を SPED 対応と判定する"
 */
function carriesSped(message: Message): boolean {
  return (
    getRawAttributeValue(message, DTLS_IN_STUN_DATA) !== undefined ||
    getRawAttributeValue(message, DTLS_IN_STUN_ACK) !== undefined
  );
}
