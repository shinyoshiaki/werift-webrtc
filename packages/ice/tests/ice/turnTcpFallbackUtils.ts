import * as dgram from "node:dgram";
import * as net from "node:net";
import type { Address } from "../../../common/src";
import { Candidate } from "../../src/candidate";
import type { Connection } from "../../src/ice";
import type { IceOptions } from "../../src/iceBase";
import { parseMessage } from "../../src/stun/message";
import {
  createCountingTurnServer,
  createTestConnection,
  deliverLocalCandidates,
  exchangeIceCredentials,
  forwardLocalCandidates,
  TURN_TEST_PASSWORD,
  TURN_TEST_USERNAME,
  turnAllocations,
} from "../utils";
import { errorResponse, recordCandidateErrors } from "./candidateErrorUtils";

/**
 * Shared Arrange for the `turnTcpFallbackDelayMs` tests
 * (turn-tcp-fallback-delay.test.ts, turn-tcp-then-udp.test.ts).
 */

export type GateUdp =
  /** Forwarded to the TURN server, `delayMs` later in each direction. */
  | { mode: "pass"; delayMs?: number }
  /** Received and never answered (UDP blocked). */
  | { mode: "silent" }
  /** Every request is answered with this error. */
  | { mode: "reject"; code: number; reason: string };

export type GateTcp =
  | { mode: "pass" }
  /** Accepts the connection and never answers. */
  | { mode: "silent" }
  /** Nothing listens: the connection is refused. */
  | { mode: "refuse" };

const close = (server: { close: (done: () => void) => unknown }) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

/** Bind UDP and TCP (unless `udpOnly`) to one free port of `host`. */
async function bindSharedPort(
  host: string,
  udpOnly: boolean,
  tcp: net.Server,
): Promise<dgram.Socket> {
  for (let attempt = 1; ; attempt++) {
    const udp = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
    await new Promise<void>((resolve) => udp.bind(0, host, resolve));
    if (udpOnly) return udp;
    try {
      await new Promise<void>((resolve, reject) => {
        tcp.once("error", reject);
        tcp.listen(udp.address().port, host, () => {
          tcp.off("error", reject);
          resolve();
        });
      });
      return udp;
    } catch (error) {
      await close(udp);
      if (attempt >= 20) throw error;
    }
  }
}

/**
 * A TURN server behind a network whose UDP and TCP behave as given, on one
 * port. It records the datagrams and TCP connections that reached it. With
 * `holdAuthenticated`, authenticated Allocate requests wait on both
 * transports until `releaseAuthenticated()` forwards them together.
 */
export async function createTurnGate({
  host = "127.0.0.1",
  udp: initialUdp,
  tcp,
  holdAuthenticated = false,
}: {
  host?: string;
  udp: GateUdp;
  tcp: GateTcp;
  holdAuthenticated?: boolean;
}) {
  const turn = await createCountingTurnServer(host);
  let udp = initialUdp;
  const target = turn.address!;
  /** When each datagram arrived and its source port. */
  const datagrams: { at: number; port: number }[] = [];
  /** When each TCP connection arrived. */
  const tcpConnections: number[] = [];
  const openTcp = new Set<net.Socket>();
  const upstreamTcp = new Set<net.Socket>();
  const upstreamUdp = new Map<number, dgram.Socket>();
  const timers = new Set<NodeJS.Timeout>();
  const held: (() => void)[] = [];
  let holding = holdAuthenticated;

  const forward = (data: Buffer, send: () => void) => {
    // USERNAME is present only in the authenticated request.
    if (holding && data.includes(TURN_TEST_USERNAME)) held.push(send);
    else send();
  };

  const tcpServer = net.createServer((socket) => {
    tcpConnections.push(Date.now());
    openTcp.add(socket);
    socket.once("close", () => openTcp.delete(socket));
    socket.on("error", () => {});
    if (tcp.mode !== "pass") {
      socket.resume();
      return;
    }
    const upstream = net.connect(target[1], target[0]);
    upstreamTcp.add(upstream);
    upstream.on("error", () => {});
    upstream.once("close", () => {
      upstreamTcp.delete(upstream);
      socket.destroy();
    });
    socket.once("close", () => upstream.destroy());
    socket.on("data", (data) => forward(data, () => upstream.write(data)));
    upstream.on("data", (data) => socket.write(data));
  });
  const front = await bindSharedPort(host, tcp.mode === "refuse", tcpServer);

  const later = (send: () => void) => {
    const delayMs = udp.mode === "pass" ? (udp.delayMs ?? 0) : 0;
    if (delayMs === 0) return send();
    const timer = setTimeout(() => {
      timers.delete(timer);
      send();
    }, delayMs);
    timers.add(timer);
  };
  front.on("message", (data, client) => {
    datagrams.push({ at: Date.now(), port: client.port });
    if (udp.mode === "silent") return;
    if (udp.mode === "reject") {
      const response = errorResponse(
        parseMessage(data)!,
        udp.code,
        udp.reason,
        [
          ["REALM", "werift.test"],
          ["NONCE", Buffer.from("nonce-1")],
        ],
      );
      front.send(response, client.port, client.address);
      return;
    }
    let upstream = upstreamUdp.get(client.port);
    if (!upstream) {
      upstream = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
      upstream.on("message", (reply) => {
        if (udp.mode === "silent") return;
        later(() => front.send(reply, client.port, client.address));
      });
      upstreamUdp.set(client.port, upstream);
    }
    const socket = upstream;
    later(() => forward(data, () => socket.send(data, target[1], target[0])));
  });

  return {
    address: [host, front.address().port] as Address,
    /** The TURN server behind the gate. */
    turn,
    /** Allocations the TURN server holds now. */
    allocations: () =>
      (turn as unknown as { relaySockets: Map<string, unknown> }).relaySockets
        .size,
    /**
     * Change how UDP behaves from now on: a "silent" gate turned to "pass"
     * lets the next retransmission of the Allocate through, the reverse cuts
     * the path in both directions.
     */
    setUdp(next: GateUdp) {
      udp = next;
    },
    datagrams,
    tcpConnections,
    /** Client TCP connections still open. */
    openTcp,
    /** Authenticated Allocate requests waiting for `releaseAuthenticated()`. */
    held,
    releaseAuthenticated() {
      holding = false;
      for (const send of held.splice(0)) send();
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      for (const socket of [...openTcp, ...upstreamTcp]) socket.destroy();
      await Promise.all([
        ...[...upstreamUdp.values()].map(close),
        close(front),
        ...(tcpServer.listening ? [close(tcpServer)] : []),
        turn.close(),
      ]);
    },
  };
}
export type TurnGate = Awaited<ReturnType<typeof createTurnGate>>;

/** `IceOptions.turnServers` entry of `gate`. */
export function gateEntry(
  gate: { address: Address },
  transport: "udp" | "tcp" | "tls" = "udp",
) {
  return {
    address: gate.address,
    username: TURN_TEST_USERNAME,
    password: TURN_TEST_PASSWORD,
    transport,
  };
}

/** A relay-only agent using the UDP entries of `gates`, recording its errors and relays. */
export function createFallbackAgent(
  gates: { address: Address }[],
  turnTcpFallbackDelayMs: number | false | undefined,
  options: Partial<IceOptions> = {},
  iceControlling = true,
) {
  const connection: Connection = createTestConnection(iceControlling, {
    turnServers: gates.map((gate) => gateEntry(gate)),
    forceTurn: true,
    turnTcpFallbackDelayMs,
    ...options,
  });
  const relays: { at: number; generation?: number }[] = [];
  connection.onIceCandidate.subscribe((candidate) =>
    relays.push({ at: Date.now(), generation: candidate.generation }),
  );
  /** TURN servers reported as reached (`onIceServerReached`). */
  const reached: number[] = [];
  connection.onIceServerReached.subscribe(({ generation }) =>
    reached.push(generation),
  );
  return {
    connection,
    relays,
    reached,
    errors: recordCandidateErrors(connection),
  };
}

/** How the relay of the selected pair of `connection` reaches its TURN server. */
export function selectedRelayTransport(connection: Connection) {
  return turnAllocations(connection).find(
    (protocol) => protocol === connection.nominated?.protocol,
  )?.turn.transport.type;
}

/** The relay candidate of `connection` whose allocation runs over `transport`. */
export function relayOver(connection: Connection, transport: "udp" | "tcp") {
  return turnAllocations(connection).find(
    ({ turn }) => turn.transport.type === transport,
  )?.localCandidate;
}

/**
 * Tell `connection` of `count` host candidates nothing answers from, each on
 * an IP address of its own and ranked above the host candidates of an agent.
 */
export async function addUnreachableHosts(
  connection: Connection,
  count: number,
) {
  for (let index = 0; index < count; index++) {
    await connection.addRemoteCandidate(
      new Candidate(
        `unreachable-${index}`,
        1,
        "udp",
        // 65535 は実際のホスト候補も使うため、type preference で上に置く
        ((127 << 24) | ((65_535 - index) << 8) | 255) >>> 0,
        `127.0.1.${index + 1}`,
        9,
        "host",
      ),
    );
  }
}

/** Whether both agents selected the same path, through the relay over `transport`. */
export function bothSelected(
  agent: Connection,
  peer: Connection,
  transport: "udp" | "tcp",
) {
  return (
    selectedRelayTransport(agent) === transport &&
    peer.nominated?.remoteAddr[1] === relayOver(agent, transport)?.port
  );
}

/**
 * A relay-only agent whose TURN server answers over TCP but not yet over UDP
 * (`gate.setUdp({ mode: "pass" })` lets the running UDP allocation succeed),
 * connected over TCP to a host-only peer. `trickle: false` signals only the
 * candidates known when the agent's gathering returned, then
 * end-of-candidates.
 */
export async function createConnectedOverTcp({
  iceControlling = true,
  trickle = true,
  agent = {},
  peer: peerOptions = {},
}: {
  iceControlling?: boolean;
  trickle?: boolean;
  agent?: Partial<IceOptions>;
  peer?: Partial<IceOptions>;
} = {}) {
  const gate = await createTurnGate({
    udp: { mode: "silent" },
    tcp: { mode: "pass" },
  });
  const created = createFallbackAgent([gate], 0, agent, iceControlling);
  const { connection } = created;
  const peer = createTestConnection(!iceControlling, {
    useIpv6: false,
    interfaceAddresses: { udp4: "127.0.0.1" },
    ...peerOptions,
  });
  connection.remoteIsLite = !!peerOptions.iceLite;
  if (agent.renomination && peerOptions.renomination) {
    connection.remoteRenomination = true;
    peer.remoteRenomination = true;
  }
  await Promise.all([connection.gatherCandidates(), peer.gatherCandidates()]);
  exchangeIceCredentials(connection, peer);
  const signalled = connection.localCandidates.length;
  forwardLocalCandidates(peer, connection);
  await connection.addRemoteCandidate(undefined);
  if (trickle) forwardLocalCandidates(connection, peer);
  else {
    await deliverLocalCandidates(connection, peer, { endOfCandidates: true });
  }
  await Promise.all([connection.connect(), peer.connect()]);
  return {
    ...created,
    gate,
    peer,
    /** Local candidates known when gathering returned. */
    signalled,
    close: async () => {
      await Promise.all([connection.close(), peer.close()]);
      await gate.close();
    },
  };
}
