import { type SeededRandom, seededRandom } from "../../../../pbt/src";
import { SCTP, SCTPSendPermissionRevokedError } from "../../../src";
import {
  DataChunk,
  ForwardTsnChunk,
  parsePacket,
  SackChunk,
} from "../../../src/chunk";
import type { Transport } from "../../../src/transport";
import {
  SCTP as BaselineSCTP,
  SCTPSendPermissionRevokedError as BaselineSendPermissionRevokedError,
} from "../../baseline/sctp";
import { internalsOf } from "../../internals";
import { VirtualClock } from "./clock";
import { entropy } from "./entropy";

/**
 * A pair of SCTP endpoints in a closed world: the clock is fake, the
 * randomness (`crypto`, mocked by the test) and everything the network and the
 * application do come from the seed. Running the same seed with the SCTP of
 * `src` and with the frozen one of `baseline/` must leave the same trace.
 */

export type Implementation = "current" | "baseline";

/** A pending send resolves within this many ms. */
export const MAX_HOLD = 12;

const START = Date.UTC(2026, 0, 1);

type Endpoint = {
  name: "a" | "b";
  sctp: SCTP | BaselineSCTP;
  transport: Transport;
  sends: number;
};

/** What the seed chose for the whole run. */
type Conditions = {
  loss: number;
  duplicate: number;
  /** Extra delay of up to this many ms, which also reorders. */
  jitter: number;
  sending: "immediate" | "resolved" | "held";
  failure: number;
  /** `onSackReceived` may send(), as that of RTCSctpTransport does. */
  sackHook: boolean;
  /** Packets that arrive at the same time come in one event-loop turn. */
  sameTurn: boolean;
  roles: ["client" | "server", "client" | "server"];
};

/** Whether a packet is the last, or the only one, of its event-loop turn. */
type TurnBoundary = "none" | "after" | "both";

const chooseConditions = (random: SeededRandom): Conditions => ({
  loss: random.pick([0, 0, 0.05, 0.2, 0.4]),
  duplicate: random.pick([0, 0.05, 0.2]),
  jitter: random.pick([0, 3, 30]),
  sending: random.pick(["immediate", "immediate", "resolved", "held"] as const),
  failure: random.pick([0, 0, 0, 0.1]),
  sackHook: random.chance(0.5),
  sameTurn: random.chance(0.5),
  roles: random.pick([
    ["client", "server"],
    ["client", "server"],
    ["client", "client"],
    ["server", "server"],
  ] as ["client" | "server", "client" | "server"][]),
});

export type Trace = { at: number; entry: string }[];

export type WorldResult = {
  /** Per endpoint, everything observable from outside, in order. */
  traces: { a: Trace; b: Trace };
  state: { a: object; b: object };
  /**
   * When two timers of an endpoint were first due in the same millisecond.
   * The order among them was that of creating the Node timers and is now
   * fixed (SctpAssociation.handleTimers), so nothing is compared from there.
   */
  tieAt: number;
  counts: Record<string, number>;
  conditions: Conditions;
};

export async function runWorld(
  implementation: Implementation,
  seed: number,
  steps: number,
): Promise<WorldResult> {
  const clock = new VirtualClock();
  clock.install(START);
  entropy.random = seededRandom(seed * 7 + 1);
  const script = seededRandom(seed);
  const conditions = chooseConditions(script);
  const traces = { a: [] as Trace, b: [] as Trace };
  const counts: Record<string, number> = {};
  const count = (what: string) => {
    counts[what] = (counts[what] ?? 0) + 1;
  };
  let tieAt = Number.POSITIVE_INFINITY;

  const now = () => clock.now;
  const note = (endpoint: Endpoint, entry: string) => {
    traces[endpoint.name].push({ at: now(), entry });
  };

  // # network: what happens at a given time, after the timers due then
  const queued: {
    at: number;
    /**
     * Whose turn it is, and whether a pending send or a packet: the order
     * among these within a millisecond must not come from the order in which
     * the two endpoints happened to act.
     */
    lane: number;
    order: number;
    run: () => void;
    /** What of the same time runs in another event-loop turn. */
    boundary: () => TurnBoundary;
  }[] = [];
  let order = 0;
  const later = (
    delay: number,
    lane: number,
    run: () => void,
    boundary: () => TurnBoundary = () => "none",
  ) => {
    queued.push({ at: now() + delay, lane, order: order++, run, boundary });
  };

  const Implementation = implementation === "current" ? SCTP : BaselineSCTP;
  const RevokedError =
    implementation === "current"
      ? SCTPSendPermissionRevokedError
      : BaselineSendPermissionRevokedError;
  const endpoints: Endpoint[] = [];
  const createEndpoint = (index: 0 | 1): Endpoint => {
    // Of its own, so the order among endpoints within a millisecond is free.
    const network = seededRandom(seed * 7 + 2 + index);
    const app = seededRandom(seed * 7 + 4 + index);
    const transport: Transport = {
      send: (packet: Buffer) => {
        const self = endpoints[index];
        const peer = endpoints[1 - index];
        note(self, `packet ${packet.toString("hex")}`);
        count("packet");
        if (network.chance(conditions.failure)) {
          count("sendFailure");
          const revoked = network.chance(0.1);
          const error = revoked ? new RevokedError() : new Error("send failed");
          if (network.chance(0.3)) throw error;
          return Promise.reject(error);
        }
        const copy = Buffer.from(packet);
        if (network.chance(conditions.loss)) {
          count("lost");
        } else {
          const copies = network.chance(conditions.duplicate) ? 2 : 1;
          for (let i = 0; i < copies; i++) {
            // A late duplicate also brings back an old INIT or COOKIE ECHO.
            const late = i > 0 && network.chance(0.2) ? 5_000 : 0;
            later(
              5 + late + network.int(0, conditions.jitter + 1),
              (1 - index) * 2 + 1,
              () => peer.transport.onData?.(Buffer.from(copy)),
              () => turnBoundary(peer, copy),
            );
          }
        }
        if (conditions.sending === "immediate") {
          return Object.assign(Promise.resolve(), { immediate: true });
        }
        if (conditions.sending === "resolved") return Promise.resolve();
        return new Promise<void>((resolve) =>
          later(network.int(0, MAX_HOLD), index * 2, resolve),
        );
      },
      close: () => {},
    };
    const sctp =
      conditions.roles[index] === "client"
        ? Implementation.client(transport, 5000)
        : Implementation.server(transport, 5000);
    wholeMillisecondRto(internalsOf(sctp));
    const endpoint: Endpoint = {
      name: index === 0 ? "a" : "b",
      sctp,
      transport,
      sends: 0,
    };
    sctp.onReceive.subscribe((streamId, ppId, data) => {
      note(endpoint, `message ${streamId} ${ppId} ${data.toString("hex")}`);
      count("message");
      if (app.chance(0.1)) send(endpoint, app);
      if (app.chance(0.002)) operate(endpoint, "stop", app);
    });
    for (const state of ["connecting", "connected", "closed"] as const) {
      sctp.stateChanged[state].subscribe(() => {
        note(endpoint, `state ${state}`);
        count(state);
        if (state === "connected" && app.chance(0.5)) send(endpoint, app);
      });
    }
    sctp.onReconfigStreams.subscribe((streamIds, direction) => {
      note(endpoint, `reset ${direction} ${streamIds.join(",")}`);
      count(`reset ${direction}`);
    });
    sctp.flush.subscribe(() => note(endpoint, "flush"));
    if (conditions.sackHook) {
      sctp.onSackReceived = () => {
        if (app.chance(0.1)) send(endpoint, app);
      };
    }
    return endpoint;
  };

  const settled = (endpoint: Endpoint, what: string, result: unknown) => {
    Promise.resolve(result).then(
      (value) => {
        note(endpoint, `${what} -> ${String(value)}`);
        count(`result ${String(value)}`);
      },
      (error) => note(endpoint, `${what} -> ${(error as Error).name}`),
    );
  };

  /**
   * The SCTP before the split may have finished processing `packet` only after
   * a Promise: a control chunk, a SACK that starts a transmission, and DATA
   * that ends a deferred reset. A packet of the same tick then overtook the
   * rest of this one, and this one was counted twice for the SACK frequency;
   * now each packet is finished before the next one. So such a packet is the
   * last of its turn here. One with a control chunk is also the first: the
   * packet before it may have paused between two messages, and its SACK then
   * waited for the control chunk.
   */
  const turnBoundary = (receiver: Endpoint, packet: Buffer): TurnBoundary => {
    const types = parsePacket(packet)[3].map(({ type }) => type);
    if (
      types.some(
        (type) =>
          type !== DataChunk.type &&
          type !== ForwardTsnChunk.type &&
          type !== SackChunk.type,
      )
    ) {
      return "both";
    }
    const { deferredReset } = internalsOf(receiver.sctp);
    return deferredReset || types.includes(SackChunk.type) ? "after" : "none";
  };

  const send = (endpoint: Endpoint, random: SeededRandom) => {
    const id = endpoint.sends++;
    const size = random.chance(0.75)
      ? random.int(0, 300)
      : random.int(1000, 6000);
    const data = Buffer.alloc(size, id);
    const streamId = random.chance(0.02) ? 70_000 : random.int(0, 4);
    const options = {
      ordered: random.chance(0.7),
      expiry: random.chance(0.2) ? Date.now() + random.int(-5, 900) : undefined,
      maxRetransmits: random.chance(0.2) ? random.int(0, 3) : undefined,
    };
    if (random.chance(0.5)) {
      settled(
        endpoint,
        `send ${id}`,
        endpoint.sctp.send(streamId, 53, data, options),
      );
      return;
    }
    try {
      endpoint.sctp.sendWithCallback(
        streamId,
        53,
        data,
        options.expiry,
        options.maxRetransmits,
        options.ordered,
        (result) => {
          note(endpoint, `callback ${id} -> ${result}`);
          count(`result ${result}`);
        },
        (error) => note(endpoint, `callback ${id} -> ${error}`),
      );
    } catch (error) {
      note(endpoint, `callback ${id} threw ${(error as Error).name}`);
    }
  };

  const operate = (
    endpoint: Endpoint,
    operation: string,
    random: SeededRandom,
  ) => {
    const { sctp } = endpoint;
    count(operation);
    switch (operation) {
      case "reset":
        sctp.reconfigQueue.push(random.int(0, 4));
        settled(endpoint, "reset", sctp.transmitReconfigRequest());
        break;
      case "stop":
        settled(endpoint, "stop", sctp.stop());
        break;
      case "abort":
        settled(endpoint, "abort", sctp.abort());
        break;
      case "cancelStart":
        note(endpoint, `cancelStart ${sctp.cancelStart()}`);
        break;
      case "retransmitStartNow":
        sctp.retransmitStartNow();
        break;
      case "fallbackInit":
        settled(endpoint, "fallbackInit", sctp.startPassiveFallbackInit());
        break;
      case "heartbeat":
        sctp.setHeartbeatInterval(random.int(1, 8));
        break;
      case "garbage":
        endpoint.transport.onData?.(Buffer.alloc(random.int(0, 40), 1));
        break;
    }
  };

  /** Whether two timers of one endpoint are due at `at`. */
  const detectTie = (at: number) => {
    if (implementation !== "current") return;
    for (const { sctp } of endpoints) {
      const { association } = sctp as any;
      const due = [1, 2, 3, 4, 5, 6].filter(
        (timer) => association.timerAt(timer) <= performance.now(),
      );
      if (due.length > 1) tieAt = Math.min(tieAt, at);
    }
  };

  const pass = async (ms: number) => {
    const until = now() + ms;
    await clock.endTurn();
    for (;;) {
      queued.sort(
        (x, y) => x.at - y.at || x.lane - y.lane || x.order - y.order,
      );
      const next = queued[0];
      const at = next?.at ?? Number.POSITIVE_INFINITY;
      const timer = clock.nextTimerAt;
      if (Math.min(at, timer) > until) break;
      // Timers go before the packets of the same millisecond.
      if (timer <= at) {
        clock.now = Math.max(clock.now, timer);
        detectTie(now());
        await clock.runTimerAt(clock.now);
        continue;
      }
      clock.now = at;
      while (queued[0]?.at === at) {
        const item = queued.shift()!;
        const boundary = item.boundary();
        item.run();
        if (
          !conditions.sameTurn ||
          boundary !== "none" ||
          queued[0]?.lane !== item.lane ||
          queued[0].boundary() === "both"
        ) {
          break;
        }
      }
      await clock.endTurn();
    }
    clock.now = until;
  };

  endpoints.push(createEndpoint(0), createEndpoint(1));
  try {
    const start = (endpoint: Endpoint) =>
      settled(endpoint, "start", endpoint.sctp.start(5000));
    for (const endpoint of script.chance(0.5)
      ? endpoints
      : [endpoints[1], endpoints[0]]) {
      if (script.chance(0.2)) {
        // Before start(): lost on its way (the peer does not know us yet).
        endpoint.sctp.setRemotePort(5000);
        send(endpoint, script);
      }
      start(endpoint);
      await pass(script.pick([0, 0, 8, 40]));
    }
    if (conditions.roles[0] === "server" && conditions.roles[1] === "server") {
      operate(endpoints[0], "fallbackInit", script);
    }
    // While its RE-CONFIG response or HEARTBEAT was pending in the transport,
    // the old SCTP did not yet ask for the reset of its own streams or start
    // the next heartbeat interval; now neither waits for a send.
    const held = conditions.sending === "held";
    for (let step = 0; step < steps; step++) {
      const endpoint = script.pick(endpoints);
      const roll = script.next();
      if (roll < 0.62) {
        const messages = script.chance(0.2) ? script.int(2, 12) : 1;
        for (let i = 0; i < messages; i++) send(endpoint, script);
      } else if (roll < 0.76) {
        if (!held) operate(endpoint, "reset", script);
      } else if (roll < 0.79) operate(endpoint, "retransmitStartNow", script);
      else if (roll < 0.81) {
        if (!held) operate(endpoint, "heartbeat", script);
      } else if (roll < 0.83) operate(endpoint, "garbage", script);
      else if (roll < 0.835) operate(endpoint, "cancelStart", script);
      else if (roll < 0.84) operate(endpoint, "abort", script);
      else if (roll < 0.845) operate(endpoint, "stop", script);
      await pass(script.pick([0, 0, 1, 4, 10, 30, 120, 1_100, 3_200]));
    }
    await pass(9_000);
    const state = {
      a: summarize(endpoints[0].sctp, held),
      b: summarize(endpoints[1].sctp, held),
    };
    for (const endpoint of endpoints) operate(endpoint, "stop", script);
    await pass(100);
    return { traces, state, tieAt, counts, conditions };
  } finally {
    clock.uninstall();
  }
}

/**
 * Rounds every new RTO up to 1/8 s. A fraction of a millisecond made the old
 * T3-rtx, which reused its Node timer, fire up to 1 ms late.
 */
function wholeMillisecondRto(internal: any) {
  let rto = internal.rto as number;
  Object.defineProperty(internal, "rto", {
    get: () => rto,
    set: (value: number) => {
      rto = Math.ceil(value * 8) / 8;
    },
  });
}

/** The state both implementations keep. */
function summarize(sctp: SCTP | BaselineSCTP, held: boolean) {
  const internal = internalsOf(sctp);
  const running = (handle: string, at: string) =>
    (internal[handle] ?? internal[at]) !== undefined;
  return {
    associationState: sctp.associationState,
    state: sctp.state,
    localTsn: internal.localTsn,
    lastReceivedTsn: internal.lastReceivedTsn,
    advertisedRwnd: internal.advertisedRwnd,
    peerAdvertisedRwnd: internal.peerAdvertisedRwnd,
    cwnd: internal.cwnd,
    ssthresh: internal.ssthresh,
    rto: internal.rto,
    flightSize: internal.flightSize,
    sentQueue: internal.sentQueue.length,
    outboundQueue: internal.outboundQueue.length,
    retransmitCount: internal.retransmitCount,
    reconfigQueue: [...sctp.reconfigQueue],
    reconfigRequestSeq: sctp.reconfigRequestSeq,
    reconfigResponseSeq: sctp.reconfigResponseSeq,
    t1: running("timer1Handle", "timer1At"),
    t3: running("timer3Handle", "timer3At"),
    reconfigTimer: running("timerReconfigHandle", "timerReconfigAt"),
    expiryTimer: running("outboundExpiryHandle", "outboundExpiryTimerAt"),
    // Not compared while sends stay pending: the old SCTP started the next
    // interval only once the HEARTBEAT had left (seed 47761).
    heartbeatTimer: held
      ? undefined
      : running("timerHeartbeatHandle", "timerHeartbeatAt"),
  };
}
