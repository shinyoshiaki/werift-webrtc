// A namespace import: the browser polyfills of `node:dns` export nothing, and a
// missing named export fails the import of every werift-rtp browser bundle.
// Test: packages/rtp/tests/browserImports.test.ts "loads nothing the documented browser polyfills do not provide"
import * as dns from "node:dns";
import * as net from "node:net";
import { type AddressInfo, connect, type Socket as TcpSocket } from "node:net";
import * as tls from "node:tls";
import {
  createSocket,
  type RemoteInfo,
  type Socket,
  type SocketType,
} from "dgram";
import { Event } from "./event";
import { debug } from "./log";
import {
  type Address,
  type InterfaceAddresses,
  interfaceAddress,
} from "./network";

const log = debug("werift-ice:packages/ice/src/transport.ts");

/**
 * The already-resolved promise `UdpTransport` returns for a synchronous
 * fire-and-forget send; callers can update their stats and skip a
 * continuation without allocating another wrapper.
 * @internal
 */
export interface ImmediateUdpSend extends Promise<void> {
  readonly immediate: true;
}

/** One already-resolved send result shared by an UdpTransport. */
class ImmediateUdpSendPromise
  extends Promise<void>
  implements ImmediateUdpSend
{
  readonly immediate = true as const;
  // Promise chaining returns an ordinary Promise, not another immediate result.
  static get [Symbol.species](): PromiseConstructor {
    return Promise;
  }
}

/**
 * Whether `sending` is the already-resolved promise `UdpTransport` returns for
 * a synchronous fire-and-forget send, so callers can skip a continuation.
 * @internal
 */
export function isImmediateUdpSend(
  sending: Promise<void>,
): sending is ImmediateUdpSend {
  return (sending as Partial<ImmediateUdpSend>).immediate === true;
}

/**
 * dgram's built-in lookup defers IP literals to `process.nextTick` before
 * every send. Resolve them synchronously here (hostnames still use DNS), so
 * a datagram to a known ICE address is handed to the OS in the same call.
 * The last literal is cached: steady sends reuse one peer address.
 */
function createUdpLookup(isListening: () => boolean) {
  let lastAddress: string | undefined;
  let lastVersion = 0;
  return (
    address: string,
    options: dns.LookupOneOptions | number,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string,
      family: number,
    ) => void,
  ) => {
    const family =
      typeof options === "number" ? options : Number(options.family ?? 0);
    let version: number;
    if (address === lastAddress) {
      version = lastVersion;
    } else {
      version = net.isIP(address);
      lastAddress = address;
      lastVersion = version;
    }
    if (
      version !== 0 &&
      (family === 0 || version === family) &&
      isListening()
    ) {
      callback(null, address, version);
      return;
    }
    // Before bind completes an IP literal goes through dns.lookup too: it
    // calls back in process.nextTick, so socket setup keeps its event-loop
    // timing. (Not process.nextTick here: a `process` reference makes browser
    // bundles of werift-rtp load the process polyfill.)
    if (typeof options === "number") {
      dns.lookup(address, options, callback);
    } else {
      dns.lookup(address, options, callback);
    }
  };
}

type StreamTransportType = "tcp" | "tls";
type StreamSocket = TcpSocket | tls.TLSSocket;
type StreamConnectEvent = "connect" | "secureConnect";

export type TlsConnectionOptions = Omit<
  tls.ConnectionOptions,
  "host" | "port" | "socket"
>;

export interface StreamTransportOptions {
  /** Maximum time to wait for TCP/TLS connection establishment, in milliseconds. */
  connectTimeoutMs?: number;
  /**
   * Aborting it while the connection is being established destroys the
   * socket and rejects `init()` with an `AbortError`. It is ignored once the
   * connection is established.
   */
  signal?: AbortSignal;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 8000;

export interface UdpTransportOptions {
  portRange?: [number, number];
  port?: number;
  interfaceAddresses?: InterfaceAddresses;
  /**
   * Address the socket is bound to. Takes precedence over
   * `interfaceAddresses`; without either the socket binds the wildcard
   * address. An IPv6 link-local address needs its zone (`fe80::1%eth0`).
   */
  bindAddress?: string;
  /**
   * Requested OS receive buffer size (`SO_RCVBUF`) of the socket, in bytes:
   * an integer from 1 to 2147483647, anything else rejects `init()` with a
   * `RangeError`. Unset keeps the OS default.
   *
   * It is a request, not a guarantee: the OS may clamp or round it (Linux
   * clamps to `net.core.rmem_max` and reports twice the value), and when the
   * OS refuses it the socket keeps its current size and stays usable.
   */
  recvBufferSize?: number;
  /**
   * Requested OS send buffer size (`SO_SNDBUF`) of the socket, in bytes. Same
   * rules as `recvBufferSize` (on Linux the limit is `net.core.wmem_max`).
   */
  sendBufferSize?: number;
}

const MAX_UDP_BUFFER_SIZE = 2 ** 31 - 1;

/**
 * Throws a `RangeError` naming the option when a UDP socket buffer size is
 * given (neither `undefined` nor `null`) and is not an integer from 1 to
 * 2^31-1. 0 is refused because the OS binding reads it as "get the size".
 * @internal
 */
export function validateUdpBufferSizes(sizes: {
  [optionName: string]: number | null | undefined;
}) {
  for (const [name, size] of Object.entries(sizes)) {
    if (size == undefined) continue;
    if (!Number.isInteger(size) || size < 1 || size > MAX_UDP_BUFFER_SIZE) {
      throw new RangeError(
        `${name} must be an integer from 1 to ${MAX_UDP_BUFFER_SIZE}`,
      );
    }
  }
}

export class UdpTransport implements Transport {
  private socketType: SocketType;
  private options: UdpTransportOptions;

  readonly type = "udp";
  readonly socket: Socket;
  rinfo?: Partial<Pick<RemoteInfo, "address" | "port">>;
  /** One already-resolved result for the common fire-and-forget send. */
  private readonly sent: ImmediateUdpSend = new ImmediateUdpSendPromise(
    (resolve) => resolve(),
  );
  onData: (data: Buffer, addr: Address) => void = () => {};
  /**
   * Runtime socket errors (e.g. an asynchronous ECONNREFUSED from an ICMP
   * port unreachable). The socket stays open; bind errors reject init()
   * instead of being emitted here.
   */
  readonly onError = new Event<[Error]>();
  closed: boolean = false;
  private listening = false;

  private constructor(
    socketType: SocketType,
    options: UdpTransportOptions = {},
  ) {
    this.socketType = socketType;
    this.options = options;
    this.socket = createSocket({
      type: socketType,
      lookup: createUdpLookup(() => this.listening),
    });
    this.socket.on("message", (data, info) => {
      const family = info.family as string | number;
      if (family === "IPv6" || family === 6) {
        [info.address] = info.address.split("%"); // example fe80::1d3a:8751:4ffd:eb80%wlp82s0
      }
      this.rinfo = info;
      try {
        this.onData(data, [info.address, info.port]);
      } catch (error) {
        log("onData error", error);
      }
    });
    // The socket must always own its error event: an unhandled dgram error
    // would become a process-level uncaught exception.
    this.socket.on("error", (error) => {
      log("udp socket error", error);
      // bind errors are handled by init(); errors after close are stale.
      if (this.closed || !this.listening) {
        return;
      }
      try {
        this.onError.execute(error);
      } catch (handlerError) {
        log("onError handler error", handlerError);
      }
    });
  }

  static async init(type: SocketType, options: UdpTransportOptions = {}) {
    // Before the constructor, which already creates the socket.
    const { recvBufferSize, sendBufferSize } = options;
    validateUdpBufferSizes({ recvBufferSize, sendBufferSize });
    const transport = new UdpTransport(type, options);
    try {
      await transport.init();
      return transport;
    } catch (error) {
      await transport.close();
      throw error;
    }
  }

  private async init() {
    const address =
      this.options.bindAddress ??
      interfaceAddress(this.socketType, this.options.interfaceAddresses);
    const { port, portRange } = this.options;
    // [0, 0] names no port to search: like an unset range, the OS picks one.
    if (port || !portRange || portRange[1] === 0) {
      return this.bindSocket(port || undefined, address);
    }

    // The transport's own socket tries the ports. Probing with another socket
    // and binding afterwards leaves a gap in which a different process (e.g.
    // another cluster worker) can take the port.
    // Test: packages/common/tests/cluster.test.ts "workers opening transports at the same time share a range of exactly as many ports"
    // Port 0 is skipped: the OS would answer with a port outside the range.
    for (let p = Math.max(portRange[0], 1); p <= portRange[1]; p++) {
      try {
        return await this.bindSocket(p, address);
      } catch (error) {
        if (this.closed) throw error;
      }
      // A failed bind never leaves the current event loop turn: let I/O run
      // while a long run of used ports is skipped.
      if (p % 128 === 0) await new Promise((r) => setImmediate(r));
    }
    throw new Error("port not found");
  }

  /**
   * Binds the socket to one port (`undefined`: chosen by the OS). After a
   * rejected bind the same socket can be bound again.
   *
   * `exclusive` matters in a `node:cluster` worker only. Without it the bind
   * is delegated to the primary, which hands the same handle to every worker:
   * datagrams reach an arbitrary one of them, and a second ephemeral bind in
   * one worker throws an uncatchable ERR_INTERNAL_ASSERTION.
   * Test: packages/common/tests/cluster.test.ts
   */
  private async bindSocket(port: number | undefined, address?: string) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.socket.off("listening", onListening);
        this.socket.off("error", onBindError);
        this.socket.off("close", onClose);
        error ? reject(error) : resolve();
      };
      const onListening = () => {
        this.listening = true;
        this.applyBufferSizes();
        settle();
      };
      const onBindError = (error: Error) => {
        settle(error);
      };
      const onClose = () => {
        settle(new Error("udp transport closed"));
      };
      this.socket.once("listening", onListening);
      this.socket.once("error", onBindError);
      this.socket.once("close", onClose);
      try {
        this.socket.bind({ port, address, exclusive: true });
      } catch (error) {
        settle(error as Error);
      }
    });
  }

  /**
   * Set with the setters after bind, not with the `createSocket` options:
   * Node.js applies those in an internal callback where a refusal by the OS
   * (e.g. ENOBUFS) becomes an uncaught exception. Here it is logged and the
   * socket keeps the OS value. Each direction is independent.
   */
  private applyBufferSizes() {
    const { recvBufferSize, sendBufferSize } = this.options;
    if (recvBufferSize != undefined) {
      try {
        this.socket.setRecvBufferSize(recvBufferSize);
        log("udp recv buffer size", {
          requested: recvBufferSize,
          actual: this.socket.getRecvBufferSize(),
        });
      } catch (error) {
        log("failed to set udp recv buffer size", recvBufferSize, error);
      }
    }
    if (sendBufferSize != undefined) {
      try {
        this.socket.setSendBufferSize(sendBufferSize);
        log("udp send buffer size", {
          requested: sendBufferSize,
          actual: this.socket.getSendBufferSize(),
        });
      } catch (error) {
        log("failed to set udp send buffer size", sendBufferSize, error);
      }
    }
  }

  send = (
    data: Buffer,
    addr?: Address,
    options?: TransportSendOptions,
  ): Promise<void> => {
    if ((addr && !net.isIP(addr[0])) || options?.confirm) {
      // if address is not resolved, need to use send callback to handle dns
      // failure; `confirm` asks for the send error too.
      const target = addr ?? [this.rinfo?.address!, this.rinfo?.port!];
      return new Promise<void>((r, f) => {
        this.socket.send(data, target[1], target[0], (error) => {
          if (error) {
            log("send error", target, data);
            f(error);
          } else {
            r();
          }
        });
      });
    }
    addr = addr ?? [this.rinfo?.address!, this.rinfo?.port!];
    // a preestablished remote address does not need a callback to verify dns.
    // this is faster because event loop is not used per packet.
    try {
      this.socket.send(data, addr[1], addr[0]);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.sent;
  };

  get address() {
    return this.socket.address();
  }

  /** IP family of the bound socket: 4 for udp4, 6 for udp6. */
  get addressFamily(): IpAddressFamily {
    return this.socketType === "udp6" ? 6 : 4;
  }

  get host() {
    return this.socket.address().address;
  }

  get port() {
    return this.socket.address().port;
  }

  close = () =>
    new Promise<void>((r) => {
      if (this.closed) {
        r();
        return;
      }
      this.closed = true;
      this.socket.once("close", r);
      // A subscriber's completion handler must not prevent the socket from
      // being released; otherwise the port stays bound forever.
      try {
        this.onError.complete();
      } catch (error) {
        log("onError complete error", error);
      }
      try {
        this.socket.close();
      } catch (error) {
        r();
      }
    });
}

export class TcpTransport implements Transport {
  readonly type = "tcp" as const;
  private readonly stream: StreamTransport;

  private constructor(addr: Address, options: StreamTransportOptions = {}) {
    this.stream = new StreamTransport(
      "tcp",
      () => connect({ port: addr[1], host: addr[0] }),
      undefined,
      options.connectTimeoutMs,
      options.signal,
    );
  }

  static async init(addr: Address, options: StreamTransportOptions = {}) {
    const transport = new TcpTransport(addr, options);
    try {
      await transport.init();
      return transport;
    } catch (error) {
      await transport.close();
      throw error;
    }
  }

  private async init() {
    await this.stream.waitForConnect();
  }

  get address() {
    return this.stream.address;
  }

  get remoteAddress() {
    return this.stream.remoteAddress;
  }

  get closed() {
    return this.stream.closed;
  }

  get onClosed() {
    return this.stream.onClosed;
  }

  get onData() {
    return this.stream.onData;
  }

  set onData(handler: (data: Buffer, addr: Address) => void) {
    this.stream.onData = handler;
  }

  send = async (
    data: Buffer,
    addr?: Address,
    _options?: TransportSendOptions,
  ) => {
    await this.stream.send(data, addr);
  };

  close = async () => {
    await this.stream.close();
  };
}

export class TlsTransport implements Transport {
  readonly type = "tls" as const;
  private readonly stream: StreamTransport;

  private constructor(
    addr: Address,
    options: TlsConnectionOptions = {},
    streamOptions: StreamTransportOptions = {},
  ) {
    this.stream = new StreamTransport(
      "tls",
      () =>
        tls.connect({
          ...options,
          host: addr[0],
          port: addr[1],
        }),
      undefined,
      streamOptions.connectTimeoutMs,
      streamOptions.signal,
    );
  }

  static async init(
    addr: Address,
    options: TlsConnectionOptions = {},
    streamOptions: StreamTransportOptions = {},
  ) {
    const transport = new TlsTransport(addr, options, streamOptions);
    try {
      await transport.init();
      return transport;
    } catch (error) {
      await transport.close();
      throw error;
    }
  }

  private async init() {
    await this.stream.waitForConnect();
  }

  get address() {
    return this.stream.address;
  }

  get remoteAddress() {
    return this.stream.remoteAddress;
  }

  get closed() {
    return this.stream.closed;
  }

  get onClosed() {
    return this.stream.onClosed;
  }

  get onData() {
    return this.stream.onData;
  }

  set onData(handler: (data: Buffer, addr: Address) => void) {
    this.stream.onData = handler;
  }

  send = async (
    data: Buffer,
    addr?: Address,
    _options?: TransportSendOptions,
  ) => {
    await this.stream.send(data, addr);
  };

  close = async () => {
    await this.stream.close();
  };
}

class StreamTransport implements Transport {
  private createClient: () => StreamSocket;
  private connectEvent: StreamConnectEvent;
  private connectTimeoutMs: number;
  private signal?: AbortSignal;

  readonly type: StreamTransportType;
  private connecting!: Promise<void>;
  private client!: StreamSocket;
  onData: (data: Buffer, addr: Address) => void = () => {};
  closed = false;
  /** See `Transport.onClosed`. */
  readonly onClosed = new Event<[]>();
  private rejectConnecting?: (error: Error) => void;

  constructor(
    type: StreamTransportType,
    createClient: () => StreamSocket,
    connectEvent: StreamConnectEvent = type === "tls"
      ? "secureConnect"
      : "connect",
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    signal?: AbortSignal,
  ) {
    this.createClient = createClient;
    this.connectEvent = connectEvent;
    this.connectTimeoutMs = connectTimeoutMs;
    this.signal = signal;
    this.type = type;
    this.connect();
  }

  private connect() {
    if (this.closed) {
      return;
    }

    if (this.client) {
      this.client.destroy();
    }
    const client = this.createClient();
    this.client = client;
    this.connecting = new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.signal?.removeEventListener("abort", onAbort);
        client.off(this.connectEvent, onConnect);
        client.off("error", onConnectError);
        this.rejectConnecting = undefined;
        error ? reject(error) : resolve();
      };
      const onConnect = () => {
        settle();
      };
      const onConnectError = (error: Error) => {
        this.closed = true;
        settle(error);
        client.destroy();
      };
      const timer = setTimeout(() => {
        this.closed = true;
        settle(
          new Error(
            `${this.type} connect timed out after ${this.connectTimeoutMs}ms`,
          ),
        );
        client.destroy();
      }, this.connectTimeoutMs);
      const onAbort = () => {
        this.closed = true;
        const error = new Error(`${this.type} connect aborted`);
        error.name = "AbortError";
        settle(error);
        client.destroy();
      };
      this.rejectConnecting = (error) => settle(error);
      client.once(this.connectEvent, onConnect);
      client.once("error", onConnectError);
      if (this.signal?.aborted) onAbort();
      else this.signal?.addEventListener("abort", onAbort, { once: true });
    });

    client.on("data", (data) => {
      this.onData(data, this.remoteAddress!);
    });
    client.on("error", (error) => {
      log(`${this.type} transport error`, error);
    });
    // The peer closed the connection, or an error destroyed it, after it
    // was established (a failed connect rejects waitForConnect instead).
    client.once("close", () => {
      if (this.closed || this.client !== client) return;
      this.closed = true;
      log(`${this.type} transport closed by the peer`);
      this.onClosed.execute();
    });
  }

  async waitForConnect() {
    await this.connecting;
  }

  get address() {
    return {} as AddressInfo;
  }

  /** The peer the stream is connected to, once connected. */
  get remoteAddress(): Address | undefined {
    const { remoteAddress, remotePort } = this.client;
    if (!remoteAddress || !remotePort) {
      return undefined;
    }
    return [stripZoneId(remoteAddress), remotePort];
  }

  send = async (data: Buffer, addr?: Address) => {
    void addr;
    await this.connecting;
    if (this.closed) {
      throw new Error(`${this.type} transport closed`);
    }
    await new Promise<void>((resolve, reject) => {
      this.client.write(data, (err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  };

  close = async () => {
    this.closed = true;
    this.rejectConnecting?.(new Error(`${this.type} transport closed`));
    this.client?.destroy();
    this.onClosed.complete();
  };
}

/**
 * Optional per-datagram RX metadata threaded through {@link Transport.onData}.
 * `rxGeneration` is an opaque carrier generation token (e.g. ICE generation):
 * the DTLS engine drops queued datagrams whose accept-time generation no
 * longer matches at queue-execution time (ICE restart race).
 */
export interface DatagramRxMeta {
  rxGeneration?: number;
}

/** Strip an IPv6 zone identifier, e.g. fe80::1%eth0 -> fe80::1. */
function stripZoneId(address: string) {
  return address.split("%")[0];
}

export type IpAddressFamily = 4 | 6;

/** Options of one `Transport.send`. */
export interface TransportSendOptions {
  /**
   * Datagram transports: wait until the OS took the datagram and reject with
   * its error (`ENETUNREACH`, `EADDRNOTAVAIL`, ...). Without it a datagram to
   * an IP address is sent without a completion callback (faster per packet)
   * and a send error is not reported. Stream transports always report write
   * errors.
   */
  confirm?: boolean;
}

export interface Transport {
  type: string;
  address: AddressInfo;
  closed: boolean;
  onData: (data: Buffer, addr: Address, meta?: DatagramRxMeta) => void;
  /**
   * Runtime transport errors that do not close the transport. Optional so
   * custom transports need not implement it; the built-in UDP transport does.
   */
  onError?: Event<[Error]>;
  /**
   * The transport closed by itself after it was established (a stream whose
   * peer closed the connection, or that an error destroyed); not emitted by
   * `close()`. Optional: datagram transports do not close by themselves.
   */
  onClosed?: Event<[]>;
  send: (
    data: Buffer,
    addr?: Address,
    options?: TransportSendOptions,
  ) => Promise<void>;
  close: () => Promise<void>;
  /**
   * When true, the transport path is already peer-authenticated (e.g. ICE).
   * DTLS 1.2 may treat protected records as association-authenticated even
   * without a UDP 5-tuple pin (ICE does not expose source address on RX).
   */
  peerAuthenticated?: boolean;
  /**
   * IP family of a datagram socket. A datagram transport can only reach
   * addresses of this family. Built-in UDP transports always set it; a custom
   * transport that leaves it unset gets no family preference.
   */
  addressFamily?: IpAddressFamily;
  /**
   * The peer a connected (stream) transport is talking to. Responses arrive
   * from this address. Built-in TCP/TLS transports set it once connected.
   */
  remoteAddress?: Address;
}
