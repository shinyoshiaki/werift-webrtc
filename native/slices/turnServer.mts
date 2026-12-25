// TURN / STUN server slice: TurnServerProtocol behind numeric session IDs.
// No exception may leave an export (scriptc aborts the process on one).

import { canonicalIpAddress } from "../../packages/ice-server/src/stun/ip.ts";
import { padTurnFrame } from "../../packages/ice-server/src/turn/frame.ts";
import {
  type TurnServerAction,
  TurnServerProtocol,
} from "../../packages/ice-server/src/turn/protocol.ts";
import {
  decodeTurnConfig,
  encodeTurnOutputBindRelay,
  encodeTurnOutputCloseClient,
  encodeTurnOutputCloseRelay,
  encodeTurnOutputError,
  encodeTurnOutputIgnored,
  encodeTurnOutputSendClient,
  encodeTurnOutputSendRelay,
  Transport,
  type TurnConfig,
  TurnIgnoreReason,
} from "../generated/schema.mts";
import {
  errorMessage,
  RESULT_FAILED,
  RESULT_INVALID_ARGUMENT,
  RESULT_UNKNOWN_SESSION,
  setLastError,
} from "./library.mts";

type StreamTransport = "tcp" | "tls";
type ClientTransport = "udp" | StreamTransport;

function transportName(value: number): ClientTransport | undefined {
  if (value === Transport.udp) return "udp";
  if (value === Transport.tcp) return "tcp";
  if (value === Transport.tls) return "tls";
  return undefined;
}

function transportValue(name: string): number {
  if (name === "tcp") return Transport.tcp;
  if (name === "tls") return Transport.tls;
  return Transport.udp;
}

function ignoreReasonValue(reason: string): number {
  switch (reason) {
    case "binding-indication":
      return TurnIgnoreReason.bindingIndication;
    case "malformed":
      return TurnIgnoreReason.malformed;
    case "non-request":
      return TurnIgnoreReason.nonRequest;
    case "non-stun":
      return TurnIgnoreReason.nonStun;
    case "unknown-channel":
      return TurnIgnoreReason.unknownChannel;
    case "unknown-client":
      return TurnIgnoreReason.unknownClient;
    case "unknown-relay":
      return TurnIgnoreReason.unknownRelay;
    case "unsupported-indication":
      return TurnIgnoreReason.unsupportedIndication;
    default:
      return TurnIgnoreReason.unsupportedMethod;
  }
}

/** The protocol's client ID: the transport and the remote address identify a client. */
function clientIdOf(transport: string, address: [string, number]): string {
  return `${transport}|${address[1]}|${address[0]}`;
}

const MAX_KNOWN_ADDRESSES = 1024;

class TurnSession {
  /** Host clock of the call being handled. */
  now = 0;
  /** Next `turnTimer` time, negative without one. */
  timeoutAt = -1;
  readonly protocol: TurnServerProtocol;
  /** Encoded outputs; `outputs[outputHead]` is the oldest. */
  private outputs: Buffer[] = [];
  private outputHead = 0;
  /** Relayed address of every open relay socket, by relay ID. */
  private readonly relayedAddresses = new Map<string, [string, number]>();
  /** Relays of IPv6 clients. */
  private readonly ipv6ClientRelays = new Set<string>();

  /** Canonical form of the addresses seen lately, by the text of the host. */
  private readonly addresses = new Map<string, string>();

  constructor(config: TurnConfig) {
    const passwords = new Map<string, string>();
    for (const credential of config.credentials) {
      passwords.set(credential.username, credential.password);
    }
    this.protocol = new TurnServerProtocol({
      realm: config.realm,
      software: config.software,
      allocationLifetime: config.allocationLifetime,
      permissionLifetime: config.permissionLifetime,
      channelLifetime: config.channelLifetime,
      nonceLifetime: config.nonceLifetime,
      maxAllocations: config.maxAllocations,
      passwordAlgorithms: config.passwordAlgorithms?.map((value) => {
        if (value !== 1 && value !== 2) {
          throw new Error(`unknown password algorithm ${value}`);
        }
        return value;
      }),
      getPassword: (username) => passwords.get(username),
      now: () => this.now,
    });
  }

  get pendingOutputs(): number {
    return this.outputs.length - this.outputHead;
  }

  /**
   * The address as the protocol compares it: as text with the one in messages,
   * while each host writes IPv6 its own way. `undefined` when it is not valid.
   */
  address(addr: string, port: number): [string, number] | undefined {
    if (port > 0xffff) return undefined;
    let ip = this.addresses.get(addr);
    if (ip === undefined) {
      ip = canonicalIpAddress(addr);
      if (ip === undefined) return undefined;
      // Anyone can send from a new address, so all are forgotten when it is full.
      if (this.addresses.size >= MAX_KNOWN_ADDRESSES) this.addresses.clear();
      this.addresses.set(addr, ip);
    }
    return [ip, port];
  }

  /** `actions` are those of the bound relay: they answer its client. */
  bindRelay(
    relayId: string,
    address: [string, number],
    actions: TurnServerAction[],
  ): void {
    this.relayedAddresses.set(relayId, address);
    for (const action of actions) {
      if (
        action.type === "send-client" &&
        action.remoteAddress[0].includes(":")
      ) {
        this.ipv6ClientRelays.add(relayId);
      }
    }
  }

  /**
   * The peer of a relay packet as its client named it. The protocol takes only
   * peers of the client's family, so an IPv6 client can have named an IPv4
   * peer by its IPv4-mapped address alone.
   */
  peerAddress(
    relayId: string,
    addr: string,
    port: number,
  ): [string, number] | undefined {
    const address = this.address(addr, port);
    if (address === undefined) return undefined;
    if (!this.ipv6ClientRelays.has(relayId) || address[0].includes(":")) {
      return address;
    }
    return [`::ffff:${address[0]}`, port];
  }

  hasRelay(relayId: string): boolean {
    return this.relayedAddresses.has(relayId);
  }

  relayedAddress(relayId: string): [string, number] {
    return this.relayedAddresses.get(relayId) ?? ["0.0.0.0", 0];
  }

  /** Queues the outputs of one protocol step and takes over its next timer. */
  enqueue(actions: TurnServerAction[]): void {
    // Every step reports the next timer when there is one.
    this.timeoutAt = -1;
    for (const action of actions) {
      switch (action.type) {
        case "send-client":
          this.push(
            encodeTurnOutputSendClient(
              transportValue(action.transport),
              { ip: action.remoteAddress[0], port: action.remoteAddress[1] },
              // A stream has no datagram boundary: ChannelData must be padded
              // to 4 bytes there (RFC 8656 12.5), and only there.
              action.transport === "udp"
                ? action.data
                : padTurnFrame(action.data),
            ),
          );
          break;
        case "send-relay":
          this.push(
            encodeTurnOutputSendRelay(
              action.relayId,
              { ip: action.remoteAddress[0], port: action.remoteAddress[1] },
              action.data,
            ),
          );
          break;
        case "bind-relay":
          this.push(
            encodeTurnOutputBindRelay(action.allocationId, action.relayId),
          );
          break;
        case "close-relay":
          this.relayedAddresses.delete(action.relayId);
          this.ipv6ClientRelays.delete(action.relayId);
          this.push(encodeTurnOutputCloseRelay(action.relayId));
          break;
        case "close-client": {
          const [transport, port, ip] = action.clientId.split("|");
          this.push(
            encodeTurnOutputCloseClient(transportValue(transport), {
              ip,
              port: Number(port),
            }),
          );
          break;
        }
        case "schedule-timeout":
          this.timeoutAt = action.at;
          break;
        case "ignore":
          this.push(encodeTurnOutputIgnored(ignoreReasonValue(action.reason)));
          break;
      }
    }
  }

  fail(error: unknown): void {
    this.push(encodeTurnOutputError(errorMessage(error)));
  }

  /** Takes the oldest output; empty without one. */
  takeOutput(): Buffer {
    // The explicit check also narrows the element type for scriptc (SC4003).
    const output = this.outputs[this.outputHead];
    if (output === undefined) return Buffer.alloc(0);
    this.outputHead++;
    if (this.outputHead === this.outputs.length) {
      this.outputs = [];
      this.outputHead = 0;
    }
    return output;
  }

  private push(output: Buffer): void {
    this.outputs.push(output);
  }
}

/**
 * Live sessions by ID. Module state because the scriptc library ABI has no
 * object handles: a number is all the host can hold (docs/design/
 * sans-io-followup-plan.md 8.3). A session lives until `turnFree`.
 */
const sessions = new Map<number, TurnSession>();
let nextSessionId = 1;

/**
 * Runs one protocol step for session `id` at host time `nowMs`. Returns the
 * number of queued outputs, or a negative RESULT_* code. A step that finds its
 * address invalid does nothing and returns `undefined`.
 */
function run(
  id: number,
  nowMs: number,
  step: (session: TurnSession) => TurnServerAction[] | undefined,
): number {
  const session = sessions.get(id);
  if (!session) return RESULT_UNKNOWN_SESSION;
  if (!Number.isFinite(nowMs) || nowMs < 0) return RESULT_INVALID_ARGUMENT;
  try {
    session.now = nowMs;
    const actions = step(session);
    if (actions === undefined) return RESULT_INVALID_ARGUMENT;
    session.enqueue(actions);
    return session.pendingOutputs;
  } catch (error) {
    session.fail(error);
    return RESULT_FAILED;
  }
}

export function turnNew(config: Uint8Array): number {
  try {
    const session = new TurnSession(decodeTurnConfig(Buffer.from(config)));
    const id = nextSessionId++;
    sessions.set(id, session);
    setLastError("");
    return id;
  } catch (error) {
    setLastError(errorMessage(error));
    return 0;
  }
}

export function turnClientData(
  id: number,
  nowMs: number,
  transport: number,
  addr: string,
  port: number,
  data: Uint8Array,
): number {
  const name = transportName(transport);
  if (name === undefined) return RESULT_INVALID_ARGUMENT;
  return run(id, nowMs, (session) => {
    const address = session.address(addr, port);
    if (address === undefined) return undefined;
    return name === "udp"
      ? session.protocol.handleClientDatagram({
          clientId: clientIdOf(name, address),
          data: Buffer.from(data),
          remoteAddress: address,
          transport: name,
        })
      : session.protocol.handleTcpChunk({
          clientId: clientIdOf(name, address),
          data: Buffer.from(data),
          remoteAddress: address,
          transport: name,
        });
  });
}

export function turnClientClosed(
  id: number,
  nowMs: number,
  transport: number,
  addr: string,
  port: number,
): number {
  const name = transportName(transport);
  if (name === undefined) return RESULT_INVALID_ARGUMENT;
  return run(id, nowMs, (session) => {
    const address = session.address(addr, port);
    if (address === undefined) return undefined;
    return session.protocol.handleClientClosed({
      clientId: clientIdOf(name, address),
    });
  });
}

export function turnRelayPacket(
  id: number,
  nowMs: number,
  relayId: string,
  addr: string,
  port: number,
  data: Uint8Array,
): number {
  return run(id, nowMs, (session) => {
    const address = session.peerAddress(relayId, addr, port);
    if (address === undefined) return undefined;
    return session.protocol.handleRelayPacket({
      relayId,
      data: Buffer.from(data),
      remoteAddress: address,
      localAddress: session.relayedAddress(relayId),
    });
  });
}

export function turnRelayBound(
  id: number,
  nowMs: number,
  allocationId: string,
  relayId: string,
  addr: string,
  port: number,
): number {
  return run(id, nowMs, (session) => {
    const address = session.address(addr, port);
    if (address === undefined) return undefined;
    const actions = session.protocol.handleRelayBound({
      allocationId,
      relayId,
      relayedAddress: address,
    });
    if (!actions.some((action) => action.type === "ignore")) {
      session.bindRelay(relayId, address, actions);
    } else if (!session.hasRelay(relayId)) {
      // The allocation expired or was deleted while the host opened the socket.
      actions.push({ type: "close-relay", relayId });
    }
    return actions;
  });
}

export function turnRelayBindFailed(
  id: number,
  nowMs: number,
  allocationId: string,
): number {
  return run(id, nowMs, (session) =>
    session.protocol.handleRelayBindFailure({ allocationId }),
  );
}

export function turnTimer(id: number, nowMs: number): number {
  return run(id, nowMs, (session) => session.protocol.handleTimer(nowMs));
}

export function turnPollOutput(id: number): Uint8Array {
  const session = sessions.get(id);
  if (session === undefined) return Buffer.alloc(0);
  return session.takeOutput();
}

export function turnPollTimeout(id: number): number {
  return sessions.get(id)?.timeoutAt ?? -1;
}

export function turnFree(id: number): void {
  sessions.delete(id);
}
