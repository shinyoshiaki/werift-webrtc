import * as dgram from "node:dgram";
import * as net from "node:net";
import type { Address } from "../../../common/src";
import type { Connection } from "../../src/ice";
import type { IceOptions } from "../../src/iceBase";
import { parseMessage } from "../../src/stun/message";
import {
  createCountingTurnServer,
  createTestConnection,
  TURN_TEST_PASSWORD,
  TURN_TEST_USERNAME,
} from "../utils";
import { errorResponse, recordCandidateErrors } from "./candidateErrorUtils";

/**
 * Shared Arrange for the `turnTcpFallbackDelayMs` tests
 * (turn-tcp-fallback-delay.test.ts).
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
  udp,
  tcp,
  holdAuthenticated = false,
}: {
  host?: string;
  udp: GateUdp;
  tcp: GateTcp;
  holdAuthenticated?: boolean;
}) {
  const turn = await createCountingTurnServer(host);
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
      upstream.on("message", (reply) =>
        later(() => front.send(reply, client.port, client.address)),
      );
      upstreamUdp.set(client.port, upstream);
    }
    const socket = upstream;
    later(() => forward(data, () => socket.send(data, target[1], target[0])));
  });

  return {
    address: [host, front.address().port] as Address,
    /** The TURN server behind the gate. */
    turn,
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
  turnTcpFallbackDelayMs: number | undefined,
  options: Partial<IceOptions> = {},
) {
  const connection: Connection = createTestConnection(true, {
    turnServers: gates.map((gate) => gateEntry(gate)),
    forceTurn: true,
    turnTcpFallbackDelayMs,
    ...options,
  });
  const relays: { at: number; generation?: number }[] = [];
  connection.onIceCandidate.subscribe((candidate) =>
    relays.push({ at: Date.now(), generation: candidate.generation }),
  );
  return { connection, relays, errors: recordCandidateErrors(connection) };
}
