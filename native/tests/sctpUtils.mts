// Shared Arrange of the SCTP tests: one association of the product facade on
// Node.js with its outputs decoded, on the clock the test gives.

import * as facade from "../entry.sctp.mts";
import {
  SctpResetDirection,
  SctpSendResult,
  SctpState,
} from "../generated/schema.mts";

export const PORT = 5000;

export type SctpOutput =
  | { type: "error"; message: string }
  | { type: "packet"; data: Buffer }
  | { type: "message"; streamId: number; ppid: number; data: Buffer }
  | { type: "state"; state: keyof typeof SctpState }
  | { type: "sendResult"; id: number; result: keyof typeof SctpSendResult }
  | {
      type: "streamReset";
      streamId: number;
      direction: keyof typeof SctpResetDirection;
    };

const nameOf = <T extends Record<string, number>>(values: T, value: number) => {
  const found = Object.entries(values).find(([, number]) => number === value);
  if (!found) throw new Error(`unknown enum value ${value}`);
  return found[0] as keyof T;
};

/** Reads one `SctpOutput` of native/schema.json; undefined when none is left. */
export function decodeSctpOutput(encoded: Uint8Array): SctpOutput | undefined {
  if (encoded.length === 0) return undefined;
  const buffer = Buffer.from(encoded);
  const bytes = (at: number) => {
    const end = at + 4 + buffer.readUInt32BE(at);
    if (end !== buffer.length) throw new Error("bytes left after the output");
    return buffer.subarray(at + 4, end);
  };
  switch (buffer[0]) {
    case 1:
      return { type: "error", message: bytes(1).toString() };
    case 2:
      return { type: "packet", data: bytes(1) };
    case 3:
      return {
        type: "message",
        streamId: buffer.readUInt16BE(1),
        ppid: buffer.readUInt32BE(3),
        data: bytes(7),
      };
    case 4:
      return { type: "state", state: nameOf(SctpState, buffer[1]) };
    case 5:
      return {
        type: "sendResult",
        id: buffer.readDoubleBE(1),
        result: nameOf(SctpSendResult, buffer[9]),
      };
    case 6:
      return {
        type: "streamReset",
        streamId: buffer.readUInt16BE(1),
        direction: nameOf(SctpResetDirection, buffer[3]),
      };
    default:
      throw new Error(`unknown output ${buffer[0]}`);
  }
}

/** One `SctpConfig` of native/schema.json with the default MTU. */
export const sctpConfig = (client: boolean, port = PORT) => {
  const encoded = Buffer.alloc(4);
  encoded.writeUInt8(client ? 1 : 0, 0);
  encoded.writeUInt16BE(port, 1);
  return encoded;
};

export type SendOptions = {
  ordered: boolean;
  lifetime?: number;
  maxRetransmits?: number;
};

/** An association of the facade; every input returns its result code. */
export class FacadeSctp {
  readonly id: number;
  private readonly now: () => number;

  constructor(client: boolean, now: () => number) {
    this.now = now;
    this.id = facade.sctpNew(sctpConfig(client));
    if (this.id === 0) throw new Error(facade.nativeLastError());
  }

  start() {
    return facade.sctpStart(this.id, this.now(), PORT);
  }

  packet(data: Buffer) {
    return facade.sctpPacket(this.id, this.now(), data);
  }

  send(streamId: number, ppid: number, data: Buffer, options: SendOptions) {
    return facade.sctpSend(
      this.id,
      this.now(),
      streamId,
      ppid,
      options.ordered,
      options.lifetime ?? -1,
      options.maxRetransmits ?? -1,
      data,
    );
  }

  resetStreams(streamIds: number[]) {
    const encoded = Buffer.alloc(streamIds.length * 2);
    streamIds.forEach((id, i) => encoded.writeUInt16BE(id, i * 2));
    return facade.sctpResetStreams(this.id, this.now(), encoded);
  }

  timer() {
    return facade.sctpTimer(this.id, this.now());
  }

  abort() {
    return facade.sctpAbort(this.id, this.now());
  }

  get timeout() {
    const at = facade.sctpPollTimeout(this.id);
    return at < 0 ? Number.POSITIVE_INFINITY : at;
  }

  outputs(): SctpOutput[] {
    const outputs: SctpOutput[] = [];
    for (;;) {
      const output = decodeSctpOutput(facade.sctpPollOutput(this.id));
      if (output === undefined) return outputs;
      outputs.push(output);
    }
  }

  free() {
    facade.sctpFree(this.id);
  }
}
