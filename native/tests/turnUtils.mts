// Shared Arrange of the TURN tests: the product facade on Node.js with its
// outputs decoded, and a client that builds requests and reads responses.

import {
  classes,
  decodeChannelData,
  encodeChannelData,
  encodePasswordAlgorithm,
  isChannelData,
  Message,
  makeLongTermKey,
  methods,
  padTurnFrame,
  parseMessage,
} from "../../packages/ice-server/src/index.ts";
import type { SeededRandom } from "../../packages/pbt/src/random.ts";
import * as facade from "../entry.mts";
import { Transport } from "../generated/schema.mts";

export const USER = "user";
export const PASSWORD = "password";
export const REALM = "werift";

const SHA256 = 2;
const UDP_RELAY = 0x11000000;

export type TransportName = keyof typeof Transport;
export type Address = [string, number];

export type Output =
  | { type: "error"; message: string }
  | { type: "send-client"; transport: number; address: Address; data: Buffer }
  | { type: "send-relay"; relayId: string; address: Address; data: Buffer }
  | { type: "bind-relay"; allocationId: string; relayId: string }
  | { type: "close-relay"; relayId: string }
  | { type: "close-client"; transport: number; address: Address }
  | { type: "ignored"; reason: number };

/** Reads one `TurnOutput` of native/schema.json. */
function decodeOutput(encoded: Uint8Array): Output {
  const buffer = Buffer.from(encoded);
  let at = 0;
  const u8 = () => buffer[at++];
  const bytes = () => {
    const start = at + 4;
    at = start + buffer.readUInt32BE(at);
    return buffer.subarray(start, at);
  };
  const string = () => bytes().toString();
  const address = (): Address => {
    const ip = string();
    at += 2;
    return [ip, buffer.readUInt16BE(at - 2)];
  };
  const output = ((): Output => {
    const tag = u8();
    switch (tag) {
      case 1:
        return { type: "error", message: string() };
      case 2:
        return {
          type: "send-client",
          transport: u8(),
          address: address(),
          data: bytes(),
        };
      case 3:
        return {
          type: "send-relay",
          relayId: string(),
          address: address(),
          data: bytes(),
        };
      case 4:
        return {
          type: "bind-relay",
          allocationId: string(),
          relayId: string(),
        };
      case 5:
        return { type: "close-relay", relayId: string() };
      case 6:
        return { type: "close-client", transport: u8(), address: address() };
      case 7:
        return { type: "ignored", reason: u8() };
      default:
        throw new Error(`unknown output ${tag}`);
    }
  })();
  if (at !== buffer.length) throw new Error("bytes left after the output");
  return output;
}

function encodeString(text: string) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(Buffer.byteLength(text));
  return Buffer.concat([length, Buffer.from(text)]);
}

/** One session of the facade that knows `USER`; every other option is absent. */
export class FacadeServer {
  private readonly id: number;
  private now = 0;

  constructor() {
    this.id = facade.turnNew(
      Buffer.concat([
        encodeString(REALM),
        Buffer.from([0, 0, 0, 1]),
        encodeString(USER),
        encodeString(PASSWORD),
        Buffer.alloc(7),
      ]),
    );
    if (this.id === 0) throw new Error(facade.nativeLastError());
  }

  clientData(transport: TransportName, [ip, port]: Address, data: Buffer) {
    return this.outputs(
      facade.turnClientData(
        this.id,
        ++this.now,
        Transport[transport],
        ip,
        port,
        data,
      ),
    );
  }

  clientClosed(transport: TransportName, [ip, port]: Address) {
    return this.outputs(
      facade.turnClientClosed(
        this.id,
        ++this.now,
        Transport[transport],
        ip,
        port,
      ),
    );
  }

  relayBound(
    { allocationId, relayId }: { allocationId: string; relayId: string },
    [ip, port]: Address,
  ) {
    return this.outputs(
      facade.turnRelayBound(
        this.id,
        ++this.now,
        allocationId,
        relayId,
        ip,
        port,
      ),
    );
  }

  relayPacket(relayId: string, [ip, port]: Address, data: Buffer) {
    return this.outputs(
      facade.turnRelayPacket(this.id, ++this.now, relayId, ip, port, data),
    );
  }

  free() {
    facade.turnFree(this.id);
  }

  private outputs(code: number): Output[] {
    if (code < 0) throw new Error(`result ${code}`);
    const outputs: Output[] = [];
    for (;;) {
      const encoded = facade.turnPollOutput(this.id);
      if (encoded.length === 0) break;
      outputs.push(decodeOutput(encoded));
    }
    if (outputs.length !== code) {
      throw new Error(`${code} output(s) announced, ${outputs.length} queued`);
    }
    return outputs;
  }
}

/** The challenge of a server: what a client signs its requests with. */
export interface Challenge {
  nonce: Buffer;
  algorithms: Buffer;
}

export function readChallenge(response: Buffer): Challenge {
  const message = parseMessage(response)!;
  return {
    nonce: message.getAttributeValue("NONCE"),
    algorithms: message.getAttributeValue("PASSWORD-ALGORITHMS"),
  };
}

type Attribute = Parameters<Message["setAttribute"]>;

/** A request, signed when there is a challenge. */
export function request(
  method: methods,
  transactionId: Buffer,
  attributes: Attribute[] = [],
  challenge?: Challenge,
): Buffer {
  const message = new Message(method, classes.REQUEST, transactionId);
  for (const [key, value] of attributes) message.setAttribute(key, value);
  if (!challenge) return message.bytes;
  return message
    .setAttribute("USERNAME", USER)
    .setAttribute("REALM", REALM)
    .setAttribute("NONCE", challenge.nonce)
    .setAttribute("PASSWORD-ALGORITHMS", challenge.algorithms)
    .setAttribute(
      "PASSWORD-ALGORITHM",
      encodePasswordAlgorithm({
        algorithm: SHA256,
        parameters: Buffer.alloc(0),
      }),
    )
    .addIntegrity(makeLongTermKey(SHA256, USER, REALM, PASSWORD), "sha256")
    .bytes;
}

export const allocateRequest = (transactionId: Buffer, challenge?: Challenge) =>
  request(
    methods.ALLOCATE,
    transactionId,
    [["REQUESTED-TRANSPORT", UDP_RELAY]],
    challenge,
  );

export const sendIndication = (
  transactionId: Buffer,
  peer: Address,
  data: Buffer,
) =>
  new Message(methods.SEND, classes.INDICATION, transactionId)
    .setAttribute("XOR-PEER-ADDRESS", peer)
    .setAttribute("DATA", data).bytes;

/** ChannelData as a client sends it on this transport. */
export const channelData = (
  transport: TransportName,
  channel: number,
  data: Buffer,
) => {
  const frame = encodeChannelData(channel, data);
  return transport === "udp" ? frame : padTurnFrame(frame);
};

/** What a client understands of one frame, in a form that can be compared. */
export type Received =
  | { type: "channel"; channel: number; data: string }
  | { type: "data"; peer: Address; data: string }
  | { type: "response"; transactionId: string };

export function readFrame(frame: Buffer): Received {
  if (isChannelData(frame)) {
    const { channelNumber, data } = decodeChannelData(frame)!;
    return {
      type: "channel",
      channel: channelNumber,
      data: data.toString("hex"),
    };
  }
  const message = parseMessage(frame);
  if (!message) throw new Error(`not a STUN message: ${frame.toString("hex")}`);
  if (message.messageMethod === methods.DATA) {
    return {
      type: "data",
      peer: message.getAttributeValue("XOR-PEER-ADDRESS"),
      data: message.getAttributeValue("DATA").toString("hex"),
    };
  }
  return { type: "response", transactionId: message.transactionIdHex };
}

export const randomBytesOf = (random: SeededRandom, length: number) =>
  Buffer.from(Array.from({ length }, () => random.int(0, 256)));

/** Mostly short, so that every remainder of 4 and the empty one are common. */
export const payload = (random: SeededRandom) =>
  randomBytesOf(
    random,
    random.chance(0.7) ? random.int(0, 13) : random.int(13, 3000),
  );

/** `data` cut at random places. */
export function chunks(random: SeededRandom, data: Buffer): Buffer[] {
  const pieces: Buffer[] = [];
  let at = 0;
  while (at < data.length) {
    const size = random.chance(0.5)
      ? random.int(1, 9)
      : random.int(1, data.length + 1);
    pieces.push(data.subarray(at, at + size));
    at += size;
  }
  return pieces;
}
