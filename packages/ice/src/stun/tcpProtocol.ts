import { type AddressInfo, connect, createServer, type Socket } from "node:net";

import type { Candidate } from "../candidate";
import { TransactionCancelled } from "../exceptions";
import { type Address, debug, Event } from "../imports/common";
import type { Protocol, TransactionRequestOptions } from "../types/model";
import { classes } from "./const";
import { type Message, parseMessage } from "./message";
import { encodeTcpFrame, splitTcpFrames } from "./tcpFrame";
import {
  buildTransactionOptions,
  resolveRequestAddress,
  Transaction,
  transactionIntegrityKey,
} from "./transaction";

const log = debug("werift-ice:packages/ice/src/stun/tcpProtocol.ts");

type SocketEntry = {
  socket: Socket;
  buffer: Buffer;
  remoteAddr?: Address;
};

function socketKey(addr: Address) {
  return `${addr[0]}:${addr[1]}`;
}

function isSocketClosed(socket: Socket) {
  return socket.destroyed || socket.writableEnded;
}

function addressFromSocket(socket: Socket) {
  if (!socket.remoteAddress || !socket.remotePort) {
    return;
  }
  return [socket.remoteAddress, socket.remotePort] as Address;
}

async function waitForListening(
  server: ReturnType<typeof createServer>,
  host: string,
  port?: number,
) {
  return await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };

    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({
      host,
      port: port ?? 0,
      exclusive: true,
    });
  });
}

abstract class BaseTcpProtocol implements Protocol {
  static readonly type = "tcp";
  readonly type = BaseTcpProtocol.type;
  transactions: { [key: string]: Transaction } = {};
  localCandidate?: Candidate;
  sentMessage?: Message;
  localIp?: string;

  readonly onRequestReceived = new Event<[Message, Address, Buffer]>();
  readonly onDataReceived = new Event<[Buffer, Address]>();
  /** The connection to this remote address was closed (by either side). */
  readonly onConnectionClosed = new Event<[Address]>();
  /** close() ran: no new transaction starts. */
  private closed = false;

  /** @internal close() ran. */
  protected get isClosed() {
    return this.closed;
  }

  protected readonly sockets = new Map<string, SocketEntry>();

  abstract connectionMade(...args: any[]): Promise<void>;
  protected abstract getSocket(addr: Address): Promise<SocketEntry>;

  protected rememberSocket(entry: SocketEntry) {
    const remoteAddr = entry.remoteAddr;
    if (!remoteAddr) {
      return;
    }

    this.sockets.set(socketKey(remoteAddr), entry);
  }

  /** Drop `entry` only if it is still the socket registered for its address. */
  protected forgetSocket(entry: SocketEntry) {
    const remoteAddr = entry.remoteAddr;
    if (!remoteAddr) {
      return false;
    }
    const key = socketKey(remoteAddr);
    if (this.sockets.get(key) !== entry) {
      return false;
    }
    this.sockets.delete(key);
    return true;
  }

  /** Registered socket for `addr`, discarding it if it is already closed. */
  protected getOpenSocket(addr: Address) {
    const entry = this.sockets.get(socketKey(addr));
    if (!entry) {
      return;
    }
    if (isSocketClosed(entry.socket)) {
      this.dropSocket(entry);
      return;
    }
    return entry;
  }

  private dropSocket(entry: SocketEntry) {
    entry.socket.destroy();
    if (this.forgetSocket(entry) && entry.remoteAddr) {
      this.onConnectionClosed.execute(entry.remoteAddr);
    }
  }

  protected registerSocket(socket: Socket, remoteAddr?: Address) {
    const entry: SocketEntry = {
      socket,
      buffer: Buffer.alloc(0),
      remoteAddr,
    };

    if (remoteAddr) {
      this.rememberSocket(entry);
    }

    socket.on("data", (data) => {
      entry.buffer = Buffer.concat([
        entry.buffer,
        typeof data === "string" ? Buffer.from(data) : data,
      ]);
      const { frames, rest } = splitTcpFrames(entry.buffer);
      entry.buffer = rest;

      const socketAddr = entry.remoteAddr ?? addressFromSocket(socket);
      if (!entry.remoteAddr && socketAddr) {
        entry.remoteAddr = socketAddr;
        this.rememberSocket(entry);
      }
      if (!socketAddr) {
        return;
      }

      for (const frame of frames) {
        if (frame.length === 0) {
          continue;
        }
        this.handleFrame(frame, socketAddr);
      }
    });
    socket.on("close", () => {
      if (this.forgetSocket(entry) && entry.remoteAddr) {
        this.onConnectionClosed.execute(entry.remoteAddr);
      }
    });
    socket.on("error", (error) => {
      log("tcp socket error", error);
    });

    return entry;
  }

  private handleFrame(data: Buffer, addr: Address) {
    try {
      const message = parseMessage(data);
      if (!message) {
        this.onDataReceived.execute(data, addr);
        return;
      }

      if (
        (message.messageClass === classes.RESPONSE ||
          message.messageClass === classes.ERROR) &&
        this.transactions[message.transactionIdHex]
      ) {
        const transaction = this.transactions[message.transactionIdHex];
        const verified = transaction.verifyKey
          ? parseMessage(data, transaction.verifyKey)
          : message;
        if (!verified) {
          log("STUN response failed MESSAGE-INTEGRITY check");
          return;
        }
        transaction.responseReceived(verified, addr);
      } else if (message.messageClass === classes.REQUEST) {
        this.onRequestReceived.execute(message, addr, data);
      }
    } catch (error) {
      log("tcp frame parse error", error);
    }
  }

  private async sendFrame(data: Buffer, addr: Address) {
    const entry = await this.getSocket(addr);
    try {
      await new Promise<void>((resolve, reject) => {
        entry.socket.write(encodeTcpFrame(data), (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    } catch (error) {
      // EPIPE / ECONNRESET / ERR_STREAM_DESTROYED: this connection is gone.
      // Forget it so the next send does not reuse it, and report the failure.
      log("tcp write failed", addr, error);
      this.dropSocket(entry);
      throw error;
    }
  }

  async sendStun(message: Message, addr: Address) {
    await this.sendFrame(message.bytes, addr);
  }

  async sendData(data: Buffer, addr: Address) {
    await this.sendFrame(data, addr);
  }

  async request(
    request: Message,
    addr: Address,
    integrityKey?: Buffer,
    retransmissionsOrOptions?: number | TransactionRequestOptions,
    onRequestSent?: (attempt: number) => void,
  ) {
    if (this.transactions[request.transactionIdHex]) {
      throw new Error("already requested");
    }

    const options: TransactionRequestOptions = {
      // A failed connect/write will not be fixed by waiting for a response.
      failOnSendError: true,
      ...buildTransactionOptions(
        integrityKey,
        retransmissionsOrOptions,
        onRequestSent,
      ),
    };
    if (integrityKey) {
      request.addIntegrity(
        transactionIntegrityKey({
          integrityKey,
          preparedIntegrityKey: options.preparedIntegrityKey,
        })!,
        options.integrityAlgorithm,
      );
      request.addFingerprint();
    }

    const resolvedAddr = await resolveRequestAddress(addr);
    // close() ran during the lookup: no transaction starts on a closed protocol.
    if (this.closed) throw new TransactionCancelled();
    const transaction = new Transaction(request, resolvedAddr, this, options);
    this.transactions[request.transactionIdHex] = transaction;

    try {
      return await transaction.run();
    } finally {
      delete this.transactions[request.transactionIdHex];
    }
  }

  async pruneForSelection(remoteAddr?: Address) {
    for (const [key, entry] of this.sockets.entries()) {
      if (remoteAddr && key === socketKey(remoteAddr)) {
        continue;
      }
      entry.socket.destroy();
      this.sockets.delete(key);
    }
  }

  get activeSocketCount() {
    return this.sockets.size;
  }

  get address() {
    return {} as AddressInfo;
  }

  async close() {
    this.closed = true;
    Object.values(this.transactions).forEach((transaction) => {
      transaction.cancel();
    });

    await this.pruneForSelection();
    this.onRequestReceived.complete();
    this.onDataReceived.complete();
    this.onConnectionClosed.complete();
  }
}

export class TcpActiveProtocol extends BaseTcpProtocol {
  private readonly pendingSockets = new Map<string, Promise<SocketEntry>>();

  async connectionMade(localIp: string) {
    this.localIp = localIp;
  }

  protected async getSocket(addr: Address) {
    const key = socketKey(addr);
    const existing = this.getOpenSocket(addr);
    if (existing) {
      return existing;
    }

    const pending = this.pendingSockets.get(key);
    if (pending) {
      return await pending;
    }

    const connecting = new Promise<SocketEntry>((resolve, reject) => {
      const socket = connect({
        host: addr[0],
        port: addr[1],
        localAddress: this.localIp,
      });
      const entry = this.registerSocket(socket, addr);

      const onError = (error: Error) => {
        socket.off("connect", onConnect);
        socket.off("close", onClose);
        reject(error);
      };
      const onConnect = () => {
        socket.off("error", onError);
        socket.off("close", onClose);
        resolve(entry);
      };
      // close() / pruneForSelection() destroy the socket without an error,
      // so neither "error" nor "connect" would settle the connect.
      const onClose = () => {
        socket.off("error", onError);
        socket.off("connect", onConnect);
        reject(
          this.isClosed
            ? new TransactionCancelled()
            : new Error(`tcp connection to ${addr[0]}:${addr[1]} closed`),
        );
      };

      socket.once("error", onError);
      socket.once("connect", onConnect);
      socket.once("close", onClose);
    });

    this.pendingSockets.set(key, connecting);

    try {
      return await connecting;
    } finally {
      this.pendingSockets.delete(key);
    }
  }
}

export class TcpPassiveProtocol extends BaseTcpProtocol {
  private server = createServer((socket) => {
    this.registerSocket(socket, addressFromSocket(socket));
  });

  async connectionMade(localIp: string, portRange?: [number, number]) {
    this.localIp = localIp;

    if (portRange) {
      let lastError: Error | undefined;
      for (let port = portRange[0]; port <= portRange[1]; port++) {
        try {
          await waitForListening(this.server, localIp, port);
          return;
        } catch (error) {
          lastError = error as Error;
        }
      }
      throw lastError ?? new Error("tcp port not found");
    }

    await waitForListening(this.server, localIp);
  }

  protected async getSocket(addr: Address) {
    const entry = this.getOpenSocket(addr);
    if (!entry) {
      throw new Error("tcp passive connection not established");
    }
    return entry;
  }

  get listeningPort() {
    const address = this.server.address();
    if (!address || typeof address === "string") {
      throw new Error("tcp passive protocol is not listening");
    }
    return address.port;
  }

  override async close() {
    await super.close();
    await this.stopListening();
  }

  private async stopListening() {
    if (!this.server.listening) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}
