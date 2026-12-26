import { type SeededRandom, seededRandom } from "../../../../pbt/src";
import { SctpAssociation, SctpPacketKind } from "../../../src/sctp";
import { entropy } from "../associationOracle/entropy";

/**
 * Two `SctpAssociation`s without any I/O. The seed calls every input in any
 * order, also before the handshake and after a stop, and carries the packets
 * over a path that loses, repeats and reorders them.
 */

/** Messages a lifetime is chosen from: fractions, zero and huge ones too. */
const LIFETIMES = [0, 0.5, 1, 100, 100.5, 1_000.25, 70_000, 1e12, Infinity];
const STEPS_OF_TIME = [0, 0.25, 1, 3.5, 10, 200, 999.75, 1_100, 5_000, 40_000];
const START = 1_700_000_000_000;
/** Each operation with how often it is chosen. */
const OPERATIONS = [
  [8, "start"],
  [20, "send"],
  [8, "reset"],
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

type Side = {
  name: "a" | "b";
  association: SctpAssociation;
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
  resets: Set<number>;
};

export type OpsResult = {
  violations: string[];
  counts: Record<string, number>;
};

export function runOperations(seed: number, steps: number): OpsResult {
  entropy.random = seededRandom(seed * 7 + 1);
  const random: SeededRandom = seededRandom(seed);
  const violations: string[] = [];
  const counts: Record<string, number> = {};
  const count = (what: string) => {
    counts[what] = (counts[what] ?? 0) + 1;
  };
  let time = random.pick([0, 0.5, 1_000, 123_456.789]);
  let lossy = true;

  const roles = random.pick([
    [false, true],
    [false, true],
    [false, false],
    [true, true],
  ]);
  const side = (name: "a" | "b", isServer: boolean): Side => {
    const association = new SctpAssociation({
      // Sometimes a port that no packet header can hold.
      port: random.chance(0.02) ? random.pick([-1, 70_000]) : 5000,
      isServer,
      now: () => START + time,
      monotonicNow: () => time,
    });
    association.setRemotePort(5000);
    return {
      name,
      association,
      inbox: [],
      held: false,
      connected: false,
      closed: false,
      queuedAtClose: 0,
      results: new Map(),
      resets: new Set(),
    };
  };
  const sides = [side("a", roles[0]), side("b", roles[1])];
  const peerOf = (self: Side) => sides[self === sides[0] ? 1 : 0];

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
            self.queuedAtClose = (association as any).directPackets.length;
          }
          if (event.state === "connected") self.connected = true;
        } else if (event.type === "sendResult") {
          count(`result ${event.result}`);
          self.results.set(event.id, (self.results.get(event.id) ?? 0) + 1);
        } else if (event.type === "streamsReset") {
          count(`reset ${event.direction}`);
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
      if (!lossy || !random.chance(0.15)) {
        peerOf(self).inbox.push(packet);
        if (lossy && random.chance(0.05)) peerOf(self).inbox.push(packet);
      }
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
    let rest = self.association.receive(packet);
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
    const operation = random.pick(OPERATIONS);
    count(operation);
    switch (operation) {
      case "start":
        association.start(5000);
        break;
      case "send": {
        const before = association.nextSendId;
        const id = association.send(
          random.int(0, 4),
          53,
          Buffer.alloc(random.pick([0, 1, 100, 3_000]), 1),
          random.chance(0.4)
            ? START + time + random.pick(LIFETIMES)
            : undefined,
          random.chance(0.2) ? random.int(0, 3) : undefined,
          random.chance(0.7),
        );
        if (id !== before) violations.push(`${self.name}: send ID ${id}`);
        if (!self.results.has(id)) self.results.set(id, 0);
        break;
      }
      case "reset": {
        const streamId = random.int(0, 4);
        // Nothing is promised for a closed association.
        if (!association.isStopped) self.resets.add(streamId);
        association.resetStreams([streamId]);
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
        time =
          next !== undefined && next > time && random.chance(0.5)
            ? next
            : time + random.pick(STEPS_OF_TIME);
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
  const pending = (self: Side) =>
    [...self.results.values()].some((n) => n === 0) ||
    [...self.resets].some((id) => self.association.isOutgoingResetPending(id));
  // Only two ends that are both up, or closed, owe anything.
  const owes = (self: Side) =>
    !self.closed &&
    self.connected &&
    peerOf(self).connected &&
    !peerOf(self).closed &&
    !peerOf(self).association.isStopped &&
    !self.association.isStopped &&
    pending(self);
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

  for (const self of sides) {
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
