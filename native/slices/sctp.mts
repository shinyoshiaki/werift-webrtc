// SCTP slice: SctpAssociation behind numeric session IDs. The protocol is the
// one of the JavaScript SCTP (packages/sctp/src/sctp.ts). Here is only what the
// C ABI needs: session numbers, type conversion, and exceptions as result codes.
// No exception may leave an export (scriptc aborts the process on one).

import {
  type SCTPConnectionState,
  SctpAssociation,
  type SctpEvent,
  SctpPacketKind,
  SctpSendResult as SendResult,
} from "../../packages/sctp/src/sctp.ts";
import {
  decodeSctpConfig,
  encodeSctpOutputError,
  encodeSctpOutputMessage,
  encodeSctpOutputPacket,
  encodeSctpOutputSendResult,
  encodeSctpOutputState,
  encodeSctpOutputStreamReset,
  type SctpConfig,
  SctpResetDirection,
  SctpSendResult,
  SctpState,
} from "../generated/schema.mts";
import {
  errorMessage,
  RESULT_FAILED,
  RESULT_INVALID_ARGUMENT,
  RESULT_UNKNOWN_SESSION,
  setLastError,
} from "./library.mts";

function stateValue(state: SCTPConnectionState): number {
  if (state === "connected") return SctpState.connected;
  if (state === "closed") return SctpState.closed;
  return SctpState.connecting;
}

function resultValue(result: string): number {
  if (result === SendResult.sent) return SctpSendResult.sent;
  if (result === SendResult.abandoned) return SctpSendResult.abandoned;
  return SctpSendResult.discarded;
}

class SctpSession {
  /** Host clock of the input being handled; also the time of its outputs. */
  now = 0;
  readonly association: SctpAssociation;
  /** Outputs one event or a failure left behind; taken before anything else. */
  private readonly ready: Buffer[] = [];

  constructor(config: SctpConfig) {
    this.association = new SctpAssociation({
      port: config.port,
      isServer: !config.client,
      mtu: config.mtu,
      // The host has one clock. A lifetime counts from the send() and the
      // state cookie is checked by its author, so neither needs the epoch.
      now: () => this.now,
      monotonicNow: () => this.now,
    });
  }

  receive(packet: Buffer): void {
    let rest = this.association.receive(packet);
    // Only a JavaScript host has microtasks to run in between.
    while (rest !== undefined) rest = this.association.resumeReceive(rest);
  }

  /** Reports `error` after the outputs of what the input did before it. */
  fail(error: unknown): void {
    let event = this.association.pollEvent();
    while (event !== undefined) {
      this.encodeEvent(event);
      event = this.association.pollEvent();
    }
    this.ready.push(encodeSctpOutputError(errorMessage(error)));
  }

  /** Takes the next output: the events first, then one packet. */
  takeOutput(): Buffer {
    for (;;) {
      const ready = this.ready.shift();
      if (ready !== undefined) return ready;
      const event = this.association.pollEvent();
      if (event !== undefined) {
        this.encodeEvent(event);
        continue;
      }
      const packet = this.association.pollPacket();
      if (packet !== undefined) {
        // Handing it to the host is all there is to wait for.
        if (this.association.polledPacketKind === SctpPacketKind.transmission) {
          this.association.packetSent();
        }
        return encodeSctpOutputPacket(packet);
      }
      // Building a packet can end sends without giving one.
      if (!this.association.hasEvent) return Buffer.alloc(0);
    }
  }

  private encodeEvent(event: SctpEvent): void {
    switch (event.type) {
      case "message":
        this.ready.push(
          encodeSctpOutputMessage(event.streamId, event.ppId, event.data),
        );
        break;
      case "state":
        this.ready.push(encodeSctpOutputState(stateValue(event.state)));
        break;
      case "sendResult":
        this.ready.push(
          encodeSctpOutputSendResult(event.id, resultValue(event.result)),
        );
        break;
      case "streamsReset": {
        const direction =
          event.direction === "outgoing"
            ? SctpResetDirection.outgoing
            : SctpResetDirection.incoming;
        for (const streamId of event.streamIds) {
          this.ready.push(encodeSctpOutputStreamReset(streamId, direction));
        }
        break;
      }
      default:
        // `flush` and `sackReceived` are for the JavaScript layer.
        break;
    }
  }
}

/**
 * Live associations by ID. Module state because the scriptc library ABI has no
 * object handles: a number is all the host can hold (docs/design/
 * sans-io-followup-plan.md 8.3). One lives until `sctpFree`.
 */
const sessions = new Map<number, SctpSession>();
let nextSessionId = 1;

/** Runs one input at host time `nowMs`; returns its result or a RESULT_* code. */
function run(
  id: number,
  nowMs: number,
  input: (session: SctpSession) => number,
): number {
  const session = sessions.get(id);
  if (session === undefined) return RESULT_UNKNOWN_SESSION;
  if (!Number.isFinite(nowMs) || nowMs < 0) return RESULT_INVALID_ARGUMENT;
  try {
    session.now = nowMs;
    return input(session);
  } catch (error) {
    session.fail(error);
    return RESULT_FAILED;
  }
}

export function sctpNew(config: Uint8Array): number {
  try {
    const session = new SctpSession(decodeSctpConfig(Buffer.from(config)));
    const id = nextSessionId++;
    sessions.set(id, session);
    setLastError("");
    return id;
  } catch (error) {
    setLastError(errorMessage(error));
    return 0;
  }
}

export function sctpStart(
  id: number,
  nowMs: number,
  remotePort: number,
): number {
  if (remotePort < 1 || remotePort > 0xffff) return RESULT_INVALID_ARGUMENT;
  return run(id, nowMs, (session) => {
    session.association.start(remotePort);
    return 0;
  });
}

export function sctpPacket(
  id: number,
  nowMs: number,
  packet: Uint8Array,
): number {
  return run(id, nowMs, (session) => {
    session.receive(Buffer.from(packet));
    return 0;
  });
}

export function sctpSend(
  id: number,
  nowMs: number,
  streamId: number,
  ppid: number,
  ordered: boolean,
  lifetimeMs: number,
  maxRetransmits: number,
  data: Uint8Array,
): number {
  return run(id, nowMs, (session) => {
    try {
      return session.association.send(
        streamId,
        ppid,
        Buffer.from(data),
        lifetimeMs >= 0 ? nowMs + lifetimeMs : undefined,
        maxRetransmits >= 0 ? maxRetransmits : undefined,
        ordered,
      );
    } catch (error) {
      // The association checks the ranges, before it changes anything.
      if (error instanceof RangeError) return RESULT_INVALID_ARGUMENT;
      throw error;
    }
  });
}

export function sctpResetStreams(
  id: number,
  nowMs: number,
  streamIds: Uint8Array,
): number {
  if (streamIds.length % 2 !== 0) return RESULT_INVALID_ARGUMENT;
  return run(id, nowMs, (session) => {
    const encoded = Buffer.from(streamIds);
    const ids: number[] = [];
    for (let at = 0; at < encoded.length; at += 2) {
      ids.push(encoded.readUInt16BE(at));
    }
    session.association.resetStreams(ids);
    return 0;
  });
}

export function sctpTimer(id: number, nowMs: number): number {
  return run(id, nowMs, (session) => {
    session.association.handleTimeout();
    return 0;
  });
}

export function sctpAbort(id: number, nowMs: number): number {
  return run(id, nowMs, (session) => {
    session.association.close();
    return 0;
  });
}

export function sctpPollOutput(id: number): Uint8Array {
  const session = sessions.get(id);
  if (session === undefined) return Buffer.alloc(0);
  try {
    return session.takeOutput();
  } catch (error) {
    return encodeSctpOutputError(errorMessage(error));
  }
}

export function sctpPollTimeout(id: number): number {
  const at = sessions.get(id)?.association.nextTimeoutAt;
  // A SACK owed for DATA that came before the clock started is due at once.
  return at === undefined ? -1 : Math.max(0, at);
}

export function sctpFree(id: number): void {
  sessions.delete(id);
}
