import { type SeededRandom, seededRandom } from "../../../../pbt/src";
import { SctpAssociation, SctpPacketKind } from "../../../src/sctp";
import { associationInternals } from "../../internals";
import { entropy } from "../associationOracle/entropy";
import { DIALECTS, hasReconfig, Responder, refusedNumber } from "./dialect";

/**
 * Two `SctpAssociation`s without any I/O. The seed calls every input in any
 * order, also before the handshake and after a stop, and carries the packets
 * over a path that loses, repeats and reorders them. Each side answers the
 * stream resets of the other as one of the implementations of `./dialect`.
 */

/** Messages a lifetime is chosen from: fractions, zero and huge ones too. */
const LIFETIMES = [0, 0.5, 1, 100, 100.5, 1_000.25, 70_000, 1e12, Infinity];
const STEPS_OF_TIME = [0, 0.25, 1, 3.5, 10, 200, 999.75, 1_100, 5_000, 40_000];
const SHORT_STEPS_OF_TIME = STEPS_OF_TIME.filter((step) => step <= 1_100);
const START = 1_700_000_000_000;
/** Each operation with how often it is chosen. */
const OPERATIONS = [
  [8, "start"],
  [20, "send"],
  [8, "reset"],
  [4, "renumber"],
  [30, "receive"],
  [12, "timeout"],
  [12, "advance"],
  [6, "release"],
  [1, "beginStop"],
  [1, "close"],
  [1, "cancelStart"],
  [1, "fallbackInit"],
  [1, "retransmitStartNow"],
  [1, "remotePort"],
].flatMap(([weight, name]) =>
  Array.from({ length: weight as number }, () => name as string),
);

/** Without what ends an association or breaks its packets. */
const LOSSLESS_OPERATIONS = OPERATIONS.filter(
  (name) => !["beginStop", "close", "cancelStart", "remotePort"].includes(name),
);

type Message = {
  tag: number;
  stream: number;
  ordered: boolean;
  /** Without a lifetime or a limit on retransmissions. */
  reliable: boolean;
};

type Side = {
  name: "a" | "b";
  association: SctpAssociation;
  responder: Responder;
  /** Packets on their way to this side. */
  inbox: Buffer[];
  /** A transmission packet waits for packetSent(). */
  held: boolean;
  connected: boolean;
  closed: boolean;
  /** Packets that were already queued when `closed` was reported. */
  queuedAtClose: number;
  /** IDs of the send() calls, and how often each got a result. */
  results: Map<number, number>;
  /** IDs of the messages reported `sent`. */
  sent: number[];
  /** The non-empty messages by send() ID. */
  messages: Map<number, Message>;
  /** Payload tags of the messages that arrived, by stream in their order. */
  received: Map<number, number[]>;
  resets: Set<number>;
  /** How often each stream was in a new reset request (not a repeated one). */
  requested: Map<number, number>;
  /** How often a reset by the peer was reported for each stream. */
  peerResets: Map<number, number>;
  /** The "renumber" operation asked the peer again, whatever it did. */
  forcedRenumber: boolean;
};

const add = (counts: Map<number, number>, id: number) =>
  counts.set(id, (counts.get(id) ?? 0) + 1);

export type OpsResult = {
  violations: string[];
  counts: Record<string, number>;
};

/**
 * With `lossless`, the path is good from the start and nothing stops an
 * association: every message reported `sent` then has to arrive, also one sent
 * before the handshake with a limit on retransmissions.
 */
export function runOperations(
  seed: number,
  steps: number,
  lossless = false,
): OpsResult {
  entropy.random = seededRandom(seed * 7 + 1);
  const random: SeededRandom = seededRandom(seed);
  const violations: string[] = [];
  const counts: Record<string, number> = {};
  const count = (what: string) => {
    counts[what] = (counts[what] ?? 0) + 1;
  };
  // Of its own, so that the operations of a seed stay the same.
  const dialects = seededRandom(seed * 11 + 3);
  let time = random.pick([0, 0.5, 1_000, 123_456.789]);
  let lossy = !lossless;
  let nextTag = 0;
  /** A repeated answer cannot be told from a second one; DTLS drops it. */
  let reconfigRepeated = false;

  const roles = random.pick([
    [false, true],
    [false, true],
    [false, false],
    [true, true],
  ]);
  const side = (name: "a" | "b", isServer: boolean): Side => {
    const association = new SctpAssociation({
      // Sometimes a port that no packet header can hold.
      port: !lossless && random.chance(0.02) ? random.pick([-1, 70_000]) : 5000,
      isServer,
      now: () => START + time,
      monotonicNow: () => time,
    });
    association.setRemotePort(5000);
    const requested = new Map<number, number>();
    const internal = associationInternals(association);
    const commit = internal.commitReconfigRequest;
    internal.commitReconfigRequest = (plan: any) => {
      for (const id of plan.param.streams) add(requested, id);
      commit.call(association, plan);
    };
    return {
      name,
      association,
      responder: new Responder(
        dialects.chance(0.4) ? "werift" : dialects.pick(DIALECTS),
        association,
        count,
      ),
      inbox: [],
      held: false,
      connected: false,
      closed: false,
      queuedAtClose: 0,
      results: new Map(),
      sent: [],
      messages: new Map(),
      received: new Map(),
      resets: new Set(),
      requested,
      peerResets: new Map(),
      forcedRenumber: false,
    };
  };
  const sides = [side("a", roles[0]), side("b", roles[1])];
  const peerOf = (self: Side) => sides[self === sides[0] ? 1 : 0];

  const fly = (to: Side, packet: Buffer) => {
    if (lossy && random.chance(0.15)) return;
    to.inbox.push(packet);
    if (lossy && random.chance(0.05)) {
      to.inbox.push(packet);
      if (hasReconfig(packet)) reconfigRepeated = true;
    }
  };

  /** What a host does after an input: every event, then a packet, again. */
  const drain = (self: Side) => {
    const { association } = self;
    for (let turn = 0; ; turn++) {
      if (turn > 10_000) {
        violations.push(`${self.name}: the outputs never end`);
        return;
      }
      const event = association.pollEvent();
      if (event) {
        if (
          self.closed &&
          (event.type === "state" || event.type === "message")
        ) {
          violations.push(
            `${self.name}: ${event.type} ${event.type === "state" ? event.state : ""} after closed`,
          );
        }
        if (event.type === "state") {
          count(event.state);
          if (event.state === "closed") {
            self.closed = true;
            // Events are taken before packets: an ABORT, or a SACK of the
            // turn a timer then closed in (seed 66474), is still to come.
            const { firstDirectPacket, directPackets } =
              associationInternals(association);
            self.queuedAtClose =
              (firstDirectPacket ? 1 : 0) + directPackets.length;
          }
          if (event.state === "connected") self.connected = true;
        } else if (event.type === "sendResult") {
          count(`result ${event.result}`);
          self.results.set(event.id, (self.results.get(event.id) ?? 0) + 1);
          if (event.result === "sent") self.sent.push(event.id);
        } else if (event.type === "message") {
          const tags = self.received.get(event.streamId) ?? [];
          tags.push(event.data.readUInt32BE(0));
          self.received.set(event.streamId, tags);
        } else if (event.type === "streamsReset") {
          count(`reset ${event.direction}`);
          if (event.direction === "incoming") {
            for (const id of event.streamIds) add(self.peerResets, id);
          }
        }
        continue;
      }
      const packet = association.pollPacket();
      if (!packet) {
        if (association.hasEvent) continue;
        return;
      }
      // Nothing is queued once `closed` was reported.
      if (self.closed && self.queuedAtClose-- <= 0) {
        violations.push(`${self.name}: a packet after closed`);
      }
      // dcsctp gives a reset up on this answer.
      const refused = refusedNumber(packet);
      if (
        refused !== undefined &&
        refused === peerOf(self).association.reconfigRequest?.requestSequence
      ) {
        violations.push(`${self.name}: refuses the current reset request`);
      }
      const outgoing = self.responder.outgoing(packet);
      if (outgoing) fly(peerOf(self), outgoing);
      if (association.polledPacketKind === SctpPacketKind.transmission) {
        if (lossy && random.chance(0.25)) {
          // The lower layer keeps it, maybe for longer than the RTO.
          self.held = true;
          count("held");
        } else {
          association.packetSent();
        }
      }
    }
  };

  const release = (self: Side) => {
    if (!self.held) return;
    self.held = false;
    self.association.packetSent();
  };

  const deliver = (self: Side) => {
    const index = lossy ? random.int(0, self.inbox.length) : 0;
    const [packet] = self.inbox.splice(index, 1);
    if (!packet) return;
    const peer = peerOf(self);
    const incoming = self.responder.incoming(
      packet,
      associationInternals(peer.association).localVerificationTag,
    );
    if (incoming.answer && !self.association.isStopped) {
      fly(peer, incoming.answer);
    }
    if (!incoming.rest) return;
    let rest = self.association.receive(incoming.rest);
    while (rest) {
      drain(self);
      rest = self.association.resumeReceive(rest);
    }
  };

  const timeout = (self: Side) => {
    const { association } = self;
    association.handleTimeout();
    const next = association.nextTimeoutAt;
    // The progress a host relies on when it sleeps until nextTimeoutAt.
    if (next !== undefined && next <= time) {
      violations.push(
        `${self.name}: nextTimeoutAt ${next} is not after ${time} (stopped: ${association.isStopped})`,
      );
    }
  };

  const operate = (self: Side) => {
    const { association } = self;
    const operation = random.pick(lossless ? LOSSLESS_OPERATIONS : OPERATIONS);
    count(operation);
    switch (operation) {
      case "start":
        association.start(5000);
        break;
      case "send": {
        const before = association.nextSendId;
        const payload = Buffer.alloc(random.pick([0, 4, 100, 3_000]), 1);
        const tag = nextTag++;
        if (payload.length > 0) payload.writeUInt32BE(tag);
        const stream = random.int(0, 4);
        // send() may report the result before it returns: only after drain().
        const expiry = random.chance(0.4)
          ? START + time + random.pick(LIFETIMES)
          : undefined;
        const maxRetransmits = random.chance(0.2)
          ? random.int(0, 3)
          : undefined;
        const ordered = random.chance(0.7);
        if (
          !association.isStopped &&
          association.reconfigRequest?.streams.includes(stream)
        ) {
          count("send during a reset");
        }
        const id = association.send(
          stream,
          53,
          payload,
          expiry,
          maxRetransmits,
          ordered,
        );
        if (id !== before) violations.push(`${self.name}: send ID ${id}`);
        if (!self.results.has(id)) self.results.set(id, 0);
        if (payload.length > 0) {
          self.messages.set(id, {
            tag,
            stream,
            ordered,
            reliable: expiry === undefined && maxRetransmits === undefined,
          });
        }
        break;
      }
      case "reset": {
        const streamId = random.int(0, 4);
        // Nothing is promised for a closed association.
        if (!association.isStopped) self.resets.add(streamId);
        association.resetStreams([streamId]);
        break;
      }
      case "renumber": {
        // As dcsctp does after every In progress, whatever is acknowledged.
        const internal = associationInternals(association);
        if (association.isStopped || !internal.reconfigRequestDeferred) break;
        if (!internal.isResetBoundaryAcknowledged()) count("early renumber");
        internal.renumberReconfigRequest(association.reconfigRequest);
        self.forcedRenumber = true;
        break;
      }
      case "receive":
        deliver(self);
        break;
      case "timeout":
        timeout(self);
        break;
      case "advance": {
        const next = association.nextTimeoutAt;
        // Without loss, packets do not sit for longer than a State Cookie lives.
        time =
          !lossless && next !== undefined && next > time && random.chance(0.5)
            ? next
            : time +
              random.pick(lossless ? SHORT_STEPS_OF_TIME : STEPS_OF_TIME);
        timeout(self);
        break;
      }
      case "release":
        release(self);
        break;
      case "beginStop":
        association.beginStop();
        break;
      case "close":
        association.close();
        break;
      case "cancelStart":
        association.cancelStart();
        break;
      case "fallbackInit":
        association.startPassiveFallbackInit();
        break;
      case "retransmitStartNow":
        association.retransmitStartNow();
        break;
      case "remotePort":
        association.setRemotePort(random.pick([-1, 5000, 5000, 70_000]));
        break;
    }
    drain(self);
    if (association.isStopped && association.nextTimeoutAt !== undefined) {
      violations.push(
        `${self.name}: a timer waits after ${operation} stopped it`,
      );
    }
  };

  for (let step = 0; step < steps && violations.length === 0; step++) {
    operate(random.pick(sides));
  }

  // # The path gets well: no loss, nothing held, the host sleeps and wakes.
  lossy = false;
  for (const self of sides) self.association.setRemotePort(5000);
  /**
   * IDs of the messages reported `sent` that did not arrive and have to: all
   * of them without loss, else the reliable ones.
   */
  const undelivered = (self: Side) =>
    self.sent.filter((id) => {
      const message = self.messages.get(id);
      return (
        message !== undefined &&
        (lossless || message.reliable) &&
        !peerOf(self).received.get(message.stream)?.includes(message.tag)
      );
    });
  /** What a receiver still keeps of messages it did not deliver. */
  const leftover = ({ association }: Side) => {
    const internal = associationInternals(association);
    let chunks = 0;
    internal.inboundStreams.forEach((stream: any) => {
      chunks += stream.reassembly.length;
    });
    return { chunks, taken: 1024 * 1024 - internal.advertisedRwnd };
  };
  const pending = (self: Side) =>
    [...self.results.values()].some((n) => n === 0) ||
    undelivered(self).length > 0 ||
    [...self.resets].some((id) => self.association.isOutgoingResetPending(id));
  // Only two ends that are both up, or closed, owe anything.
  const owes = (self: Side) =>
    !self.closed &&
    self.connected &&
    peerOf(self).connected &&
    !peerOf(self).closed &&
    !peerOf(self).association.isStopped &&
    !self.association.isStopped &&
    // An abandoned message leaves the peer only with a FORWARD-TSN.
    (pending(self) || leftover(peerOf(self)).taken !== 0);
  const isHealthy = sides.every(
    ({ connected, association, responder }) =>
      connected && !association.isStopped && responder.isUsable,
  );
  for (let turn = 0; turn < 5_000 && violations.length === 0; turn++) {
    for (const self of sides) {
      release(self);
      drain(self);
      while (self.inbox.length > 0) {
        deliver(self);
        drain(self);
        release(self);
        drain(self);
      }
    }
    if (sides.some((self) => self.inbox.length > 0)) continue;
    if (!sides.some(owes)) break;
    const next = Math.min(
      ...sides.map((self) => self.association.nextTimeoutAt ?? Infinity),
    );
    if (next === Infinity) break;
    time = Math.max(time, next);
    for (const self of sides) {
      timeout(self);
      drain(self);
    }
  }

  if (isHealthy && sides.some(({ association }) => association.isStopped)) {
    violations.push("closed although the path is good and the peer answers");
  }
  for (const self of sides) {
    // werift performs and reports each reset asked of it once.
    const peer = peerOf(self);
    if (
      peer.responder.dialect === "werift" &&
      !self.forcedRenumber &&
      !reconfigRepeated
    ) {
      for (const [id, n] of peer.peerResets) {
        count("reset counted");
        const asked = self.requested.get(id) ?? 0;
        if (n > asked) {
          violations.push(
            `${peer.name}: reports ${n} resets of stream ${id} for ${asked} requests`,
          );
        }
      }
    }
    // Ordered messages arrive in the order of their send(), and none twice.
    const { received } = peerOf(self);
    const ordered = new Set<number>();
    for (const message of self.messages.values()) {
      if (message.ordered) ordered.add(message.tag);
    }
    for (const [stream, tags] of received) {
      if (new Set(tags).size !== tags.length) {
        violations.push(`${self.name}: stream ${stream} got a message twice`);
      }
      const inOrder = tags.filter((tag) => ordered.has(tag));
      if (inOrder.some((tag, i) => i > 0 && tag < inOrder[i - 1])) {
        violations.push(
          `${self.name}: stream ${stream} got its messages as ${inOrder}`,
        );
      }
    }
    // A handshake that failed (a stale cookie) delivers nothing.
    if (sides.every((end) => end.connected && !end.association.isStopped)) {
      for (const id of self.sent) {
        if (self.messages.has(id)) count("delivery checked");
      }
      for (const id of undelivered(self)) {
        violations.push(`${self.name}: send ${id} was sent but never arrived`);
      }
      const { chunks, taken } = leftover(self);
      if (chunks !== 0 || taken !== 0) {
        violations.push(
          `${self.name}: ${chunks} chunks stay undelivered, ${taken} bytes of the window are gone`,
        );
      }
    }
    for (const [id, n] of self.results) {
      if (n > 1) violations.push(`${self.name}: ${n} results for send ${id}`);
      // A closed association has settled every send.
      if (n === 0 && self.closed) {
        violations.push(`${self.name}: no result for send ${id} after closed`);
      }
    }
    if (owes(self)) {
      violations.push(
        `${self.name}: a send or a reset (${[...self.resets]}) never completes`,
      );
    }
  }
  return { violations, counts };
}
