// The Node.js server on real loopback sockets, with one client and two peers.

import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { once } from "node:events";
import {
  type AddressInfo,
  connect,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import type { TLSSocket } from "node:tls";
import { vi } from "vitest";
import {
  NodeTurnServer,
  splitTurnTcpFrames,
} from "../../../../packages/ice-server/src/index.ts";
import {
  type Address,
  PASSWORD,
  REALM,
  type TransportName,
  USER,
} from "../../turnUtils.mts";

export type Loopback = "127.0.0.1" | "::1";

/** A promise that fails instead of waiting for ever. */
async function until(what: string, reached: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!reached()) {
    if (Date.now() > deadline) throw new Error(`the Node.js host: no ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export class NodeHost {
  /** Frames the client received; the rest of the stream stays in `stream`. */
  readonly frames: Buffer[] = [];
  stream: Buffer = Buffer.alloc(0);
  closed = false;
  readonly peers: {
    address: Address;
    received: { from: number; data: Buffer }[];
  }[] = [];
  clientAddress: Address;
  private readonly peerSockets: UdpSocket[] = [];
  private udp?: UdpSocket;
  private socket?: Socket;
  private tlsFront?: Server;
  private relayPackets = 0;
  private readonly server: NodeTurnServer;

  readonly transport: TransportName;
  readonly ip: Loopback;

  private constructor(transport: TransportName, ip: Loopback) {
    this.transport = transport;
    this.ip = ip;
    this.clientAddress = [ip, 0];
    this.server = new NodeTurnServer({
      host: ip,
      port: 0,
      realm: REALM,
      // The facade gets no SOFTWARE either.
      software: "",
      credentials: { [USER]: PASSWORD },
      udp: true,
      tcp: true,
      tls: { external: true },
    });
    const handle = this.server.protocol.handleRelayPacket.bind(
      this.server.protocol,
    );
    vi.spyOn(this.server.protocol, "handleRelayPacket").mockImplementation(
      (input) => {
        this.relayPackets++;
        return handle(input);
      },
    );
  }

  static async open(transport: TransportName, ip: Loopback) {
    const host = new NodeHost(transport, ip);
    await host.server.listen();
    for (let i = 0; i < 2; i++) await host.openPeer();
    if (transport === "udp") await host.openUdpClient();
    else await host.openStreamClient();
    return host;
  }

  private async openPeer() {
    const socket = createSocket(this.ip === "::1" ? "udp6" : "udp4");
    socket.bind(0, this.ip);
    await once(socket, "listening");
    const peer: NodeHost["peers"][number] = {
      address: [this.ip, socket.address().port],
      received: [],
    };
    socket.on("message", (data, { port }) =>
      peer.received.push({ from: port, data }),
    );
    this.peers.push(peer);
    this.peerSockets.push(socket);
  }

  private async openUdpClient() {
    const socket = createSocket(this.ip === "::1" ? "udp6" : "udp4");
    socket.bind(0, this.ip);
    await once(socket, "listening");
    socket.on("message", (data) => this.frames.push(data));
    this.clientAddress = [this.ip, socket.address().port];
    this.udp = socket;
  }

  private async openStreamClient() {
    let port = this.server.address![1];
    if (this.transport === "tls") {
      // What terminates TLS in front of the server hands over a plain stream.
      this.tlsFront = createServer((socket) =>
        this.server.attachTlsSocket(socket as TLSSocket),
      );
      this.tlsFront.listen(0, this.ip);
      await once(this.tlsFront, "listening");
      port = (this.tlsFront.address() as AddressInfo).port;
    }
    const socket = connect(port, this.ip);
    socket.setNoDelay(true);
    await once(socket, "connect");
    socket.on("error", () => {});
    socket.on("close", () => {
      this.closed = true;
    });
    socket.on("data", (data) => {
      const { frames, malformed, rest } = splitTurnTcpFrames(
        Buffer.concat([this.stream, data]),
      );
      if (malformed) throw new Error("malformed stream from the Node.js host");
      this.frames.push(...frames);
      this.stream = rest;
    });
    this.clientAddress = [this.ip, socket.localPort!];
    this.socket = socket;
  }

  fromClient(data: Buffer) {
    if (this.udp) this.udp.send(data, this.server.address![1], this.ip);
    else this.socket!.write(data);
  }

  /** Sends to the relay and waits until the server has handled the packet. */
  async fromPeer(peer: number, relay: Address, data: Buffer) {
    const before = this.relayPackets;
    this.peerSockets[peer].send(data, relay[1], relay[0]);
    await until("relay packet", () => this.relayPackets > before);
  }

  async waitForFrames(count: number) {
    await until(`client frame ${count}`, () => this.frames.length >= count);
  }

  async waitForPeer(peer: number, count: number) {
    await until(
      `peer datagram ${count}`,
      () => this.peers[peer].received.length >= count,
    );
  }

  async waitForClose() {
    await until("close", () => this.closed);
  }

  async close() {
    this.udp?.close();
    this.socket?.destroy();
    for (const socket of this.peerSockets) socket.close();
    await this.server.close();
    this.tlsFront?.close();
  }
}
