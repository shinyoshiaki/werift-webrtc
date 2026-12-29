import {
  type Chunk,
  parsePacket,
  ReconfigChunk,
  serializePacket,
} from "../../../src/chunk";
import {
  OutgoingSSNResetRequestParam,
  ReconfigResponseParam,
  reconfigResult,
} from "../../../src/param";
import type { SctpAssociation } from "../../../src/sctp";
import { associationInternals } from "../../internals";

/**
 * How other implementations answer a stream reset, put around a
 * `SctpAssociation` so that its peer meets them. From the sources of dcsctp
 * (`net/dcsctp/socket/stream_reset_handler.cc`, `rx/reassembly_queue.cc`) at
 * the branch heads of Chrome m104, m114 and m125.
 *
 * - `dcsctp104`: answers a number it processed before with "nothing to do",
 *   and does not tell when it performed a deferred reset.
 * - `dcsctp114`: repeats its first answer instead, also In progress after it
 *   performed the reset.
 * - `dcsctp125`: as `dcsctp114`, and performs a deferred reset only when a
 *   request with a new number comes.
 * - `denies`, `badSequence`, `inProgress`: give this answer to everything.
 */
export const DIALECTS = [
  "werift",
  "dcsctp104",
  "dcsctp114",
  "dcsctp125",
  "denies",
  "badSequence",
  "inProgress",
] as const;
export type Dialect = (typeof DIALECTS)[number];

const FIXED_RESULTS: { [dialect in Dialect]?: number } = {
  denies: reconfigResult.Denied,
  badSequence: reconfigResult.BadSequenceNumber,
  inProgress: reconfigResult.InProgress,
};

const responseChunk = (sequence: number, result: number) => {
  const param = new ReconfigResponseParam(sequence, result as never);
  const chunk = new ReconfigChunk();
  chunk.params.push([param.type, param.bytes]);
  return chunk;
};

/** The request number a packet of werift refuses with Bad Sequence Number. */
export const refusedNumber = (packet: Buffer) => {
  // Such an answer has a packet of its own.
  if (packet[12] !== ReconfigChunk.type) return undefined;
  const body = paramOf(parsePacket(packet)[3][0], ReconfigResponseParam.type);
  const response = body && ReconfigResponseParam.parse(body);
  return response?.result === reconfigResult.BadSequenceNumber
    ? response.responseSequence
    : undefined;
};

/** Whether `packet` carries a stream reset request or an answer to one. */
export const hasReconfig = (packet: Buffer) =>
  parsePacket(packet)[3].some((chunk) => chunk.type === ReconfigChunk.type);

/** The only parameter of a RE-CONFIG chunk of werift, if `type` it is. */
const paramOf = (chunk: Chunk, type: number) => {
  if (chunk.type !== ReconfigChunk.type) return undefined;
  const [param] = (chunk as ReconfigChunk).params;
  return param?.[0] === type ? param[1] : undefined;
};

export class Responder {
  /** The first answer to each request number. */
  private readonly answers = new Map<number, number>();

  readonly dialect: Dialect;
  private readonly count: (what: string) => void;

  constructor(
    dialect: Dialect,
    association: SctpAssociation,
    count: (what: string) => void,
  ) {
    this.dialect = dialect;
    this.count = count;
    if (dialect === "dcsctp125") {
      associationInternals(association).maybePerformDeferredReset = () => {};
    }
  }

  private get isDcsctp() {
    return this.dialect.startsWith("dcsctp");
  }

  /** Gives a real answer at some point, so the peer has no reason to close. */
  get isUsable() {
    return this.dialect === "werift" || this.isDcsctp;
  }

  /** What the association sends, as this implementation would. */
  outgoing(packet: Buffer): Buffer | undefined {
    if (this.dialect === "werift") return packet;
    const [source, destination, tag, chunks] = parsePacket(packet);
    const kept: Chunk[] = [];
    for (const chunk of chunks) {
      const body = paramOf(chunk, ReconfigResponseParam.type);
      if (!body) {
        kept.push(chunk);
        continue;
      }
      const { responseSequence, result } = ReconfigResponseParam.parse(body);
      const fixed = FIXED_RESULTS[this.dialect];
      if (fixed !== undefined) {
        this.count(`answer ${this.dialect}`);
        kept.push(responseChunk(responseSequence, fixed));
      } else if (!this.answers.has(responseSequence)) {
        if (result !== reconfigResult.BadSequenceNumber) {
          this.answers.set(responseSequence, result);
        }
        kept.push(chunk);
      }
      // Else it reports a deferred reset, which dcsctp does not.
    }
    if (kept.length === 0) return undefined;
    return serializePacket(source, destination, tag, kept);
  }

  /**
   * Takes the requests out of `packet` that dcsctp answers from memory. The
   * rest is for the association; `answer` is for its peer.
   */
  incoming(
    packet: Buffer,
    peerTag: number,
  ): { rest?: Buffer; answer?: Buffer } {
    if (!this.isDcsctp) return { rest: packet };
    const [source, destination, tag, chunks] = parsePacket(packet);
    let answer: Buffer | undefined;
    const kept = chunks.filter((chunk) => {
      const body = paramOf(chunk, OutgoingSSNResetRequestParam.type);
      if (!body) return true;
      const { requestSequence } = OutgoingSSNResetRequestParam.parse(body);
      const first = this.answers.get(requestSequence);
      if (first === undefined) return true;
      this.count(`answer ${this.dialect}`);
      const result =
        this.dialect === "dcsctp104"
          ? reconfigResult.SuccessNothingToDo
          : first;
      answer = serializePacket(
        destination,
        source,
        peerTag,
        responseChunk(requestSequence, result),
      );
      return false;
    });
    if (!answer) return { rest: packet };
    if (kept.length === 0) return { answer };
    return { rest: serializePacket(source, destination, tag, kept), answer };
  }
}
