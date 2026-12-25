/**
 * The product facade against the Node.js host (`NodeTurnServer` on real
 * loopback sockets): the same operations of one client and two peers give the
 * same frames to the client and the same datagrams to the peers, so nothing
 * the Node.js host adds to the protocol is missing in the facade.
 *
 * Compared without the values that are random per server (nonce, signatures,
 * transaction ID of indications). On UDP, where the padding of ChannelData is
 * optional (RFC 8656 12.5), Node.js pads it and the facade does not.
 *
 * The seed picks the transport and IPv4 or IPv6. The facade gets the addresses
 * as other hosts write them (`turnAddress` covers every form).
 *
 * CI defaults: 60 seeds, 25 steps. Variables: WERIFT_NATIVE_TURN_NODE_HOST_SEED,
 * _SEEDS, _STEPS.
 */
import { describe, expect, test } from "vitest";
import {
  classes,
  isChannelData,
  methods,
  padTurnFrame,
  parseMessage,
  splitTurnTcpFrames,
} from "../../../../packages/ice-server/src/index.ts";
import {
  type SeededRandom,
  seededRandom,
} from "../../../../packages/pbt/src/random.ts";
import {
  propertyOptions,
  propertySeeds,
} from "../../../../packages/pbt/src/seeds.ts";
import {
  type Address,
  allocateRequest,
  type Challenge,
  channelData,
  chunks,
  FacadeServer,
  type Output,
  payload,
  randomBytesOf,
  readChallenge,
  request,
  sendIndication,
  type TransportName,
} from "../../turnUtils.mts";
import { NodeHost } from "./nodeHost.mts";

const TRANSPORTS = ["udp", "tcp", "tls"] as const;
const LOOPBACKS = ["127.0.0.1", "::1"] as const;
const RANDOM_ATTRIBUTES = [
  "NONCE",
  "MESSAGE-INTEGRITY",
  "MESSAGE-INTEGRITY-SHA256",
  "FINGERPRINT",
];

const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_NATIVE_TURN_NODE_HOST",
  { seeds: 60, steps: 25 },
);
const covered: Record<string, number> = {};
const cover = (name: string) => {
  covered[name] = (covered[name] ?? 0) + 1;
};

/** A client frame without what differs between any two servers. */
function comparable(transport: TransportName, frame: Buffer) {
  if (isChannelData(frame)) {
    return (transport === "udp" ? padTurnFrame(frame) : frame).toString("hex");
  }
  const message = parseMessage(frame)!;
  return {
    method: message.messageMethod,
    class: message.messageClass,
    transactionId:
      message.messageClass === classes.INDICATION
        ? "random"
        : message.transactionIdHex,
    attributes: message.attributesKeys.map((key) =>
      RANDOM_ATTRIBUTES.includes(key)
        ? [key]
        : [key, message.getAttributeValue(key)],
    ),
  };
}

/** As the JVM writes an address: IPv6 without `::`. */
const written = ([ip, port]: Address): Address => [
  ip === "::1" ? "0:0:0:0:0:0:0:1" : ip,
  port,
];

/** Runs each operation on both servers and compares what comes out. */
class Pair {
  private readonly facade = new FacadeServer();
  private readonly challenges: { node?: Challenge; facade?: Challenge } = {};
  private stream: Buffer = Buffer.alloc(0);
  private readonly frames: Buffer[] = [];
  private readonly toPeers: { from: number; data: Buffer }[][] = [[], []];
  private relay?: { id: string; address: Address };
  closed = false;

  private readonly node: NodeHost;
  private readonly random: SeededRandom;

  constructor(node: NodeHost, random: SeededRandom) {
    this.node = node;
    this.random = random;
  }

  private get transport() {
    return this.node.transport;
  }

  /** The host of the facade: does what `native/schema.json` asks for. */
  private async carryOut(outputs: Output[]): Promise<void> {
    for (const output of outputs) {
      switch (output.type) {
        case "send-client": {
          expect(output.address).toEqual(this.node.clientAddress);
          if (this.transport === "udp") {
            this.frames.push(output.data);
            break;
          }
          const split = splitTurnTcpFrames(
            Buffer.concat([this.stream, output.data]),
          );
          expect(split.malformed).toBe(false);
          this.frames.push(...split.frames);
          this.stream = split.rest;
          break;
        }
        case "send-relay": {
          expect(output.relayId).toBe(this.relay?.id);
          const peer = this.node.peers.findIndex(
            ({ address }) => address[1] === output.address[1],
          );
          this.toPeers[peer].push({
            from: this.relay!.address[1],
            data: output.data,
          });
          break;
        }
        case "bind-relay": {
          // Both servers must name the same relay: take the one of Node.js.
          await this.node.waitForFrames(this.frames.length + 1);
          const response = parseMessage(this.node.frames[this.frames.length])!;
          const address = response.getAttributeValue("XOR-RELAYED-ADDRESS");
          this.relay = { id: output.relayId, address };
          await this.carryOut(this.facade.relayBound(output, written(address)));
          break;
        }
        case "close-relay":
          expect(output.relayId).toBe(this.relay?.id);
          this.relay = undefined;
          break;
        case "close-client":
          this.closed = true;
          await this.carryOut(
            this.facade.clientClosed(
              this.transport,
              written(this.node.clientAddress),
            ),
          );
          break;
        case "ignored":
          cover("ignored");
          break;
        case "error":
          throw new Error(output.message);
      }
    }
  }

  private async compare() {
    await this.node.waitForFrames(this.frames.length);
    const read = (frames: Buffer[]) =>
      frames.map((frame) => comparable(this.transport, frame));
    expect(read(this.frames)).toEqual(read(this.node.frames));
    expect(this.stream).toEqual(this.node.stream);
    for (const [i, expected] of this.toPeers.entries()) {
      await this.node.waitForPeer(i, expected.length);
      expect(expected).toEqual(this.node.peers[i].received);
    }
    if (this.closed) await this.node.waitForClose();
    expect(this.node.closed).toBe(this.closed);
  }

  /** `build` signs with the challenge of the server that gets the message. */
  private async fromClient(build: (challenge?: Challenge) => Buffer) {
    const forNode = build(this.challenges.node);
    const forFacade = build(this.challenges.facade);
    if (this.transport === "udp") {
      this.node.fromClient(forNode);
      await this.carryOut(
        this.facade.clientData(
          "udp",
          written(this.node.clientAddress),
          forFacade,
        ),
      );
    } else {
      for (const chunk of chunks(this.random, forNode)) {
        this.node.fromClient(chunk);
      }
      for (const chunk of chunks(this.random, forFacade)) {
        if (this.closed) break;
        await this.carryOut(
          this.facade.clientData(
            this.transport,
            written(this.node.clientAddress),
            chunk,
          ),
        );
      }
    }
    await this.compare();
  }

  private request(method: methods, attributes: Parameters<typeof request>[2]) {
    const id = randomBytesOf(this.random, 12);
    return this.fromClient((challenge) =>
      request(method, id, attributes, challenge),
    );
  }

  async challenge() {
    const id = randomBytesOf(this.random, 12);
    await this.fromClient(() => allocateRequest(id));
    this.challenges.node = readChallenge(this.node.frames.at(-1)!);
    this.challenges.facade = readChallenge(this.frames.at(-1)!);
  }

  async allocate() {
    const id = randomBytesOf(this.random, 12);
    await this.fromClient((challenge) => allocateRequest(id, challenge));
  }

  async step() {
    const { random } = this;
    const peer = random.int(0, 2);
    const address = this.node.peers[peer].address;
    // One channel per peer most of the time; otherwise a conflict.
    const channel = 0x4000 + (random.chance(0.9) ? peer : random.int(0, 3));
    const data = payload(random);
    const id = randomBytesOf(random, 12);
    const operation = random.int(0, 100);
    if (operation < 8) await this.request(methods.BINDING, []);
    else if (operation < 12) await this.challenge();
    else if (operation < 18) await this.allocate();
    else if (operation < 26) {
      await this.request(methods.CREATE_PERMISSION, [
        ["XOR-PEER-ADDRESS", address],
      ]);
    } else if (operation < 38) {
      await this.request(methods.CHANNEL_BIND, [
        ["CHANNEL-NUMBER", channel],
        ["XOR-PEER-ADDRESS", address],
      ]);
    } else if (operation < 42) {
      await this.request(methods.REFRESH, [
        ["LIFETIME", random.pick([0, 300, 600, 900])],
      ]);
    } else if (operation < 54) {
      await this.fromClient(() => sendIndication(id, address, data));
    } else if (operation < 68) {
      await this.fromClient(() => channelData(this.transport, channel, data));
    } else if (operation < 98) {
      if (!this.relay) return;
      const before = this.frames.length;
      await this.node.fromPeer(peer, this.relay.address, data);
      await this.carryOut(
        this.facade.relayPacket(this.relay.id, written(address), data),
      );
      if (this.frames.length > before && data.length % 4 !== 0) {
        cover(`unaligned to a ${this.transport} client on ${this.node.ip}`);
      }
      await this.compare();
    } else {
      // On a stream this ends the connection.
      await this.fromClient(() => Buffer.from([0xff, 0xff, 0, 0]));
      if (this.closed) cover("closed");
    }
  }

  /** Whatever Node.js still sends arrives before this response. */
  async finish() {
    if (!this.closed) await this.request(methods.BINDING, []);
    this.facade.free();
  }
}

describe(
  "the product facade and the Node.js host",
  propertyOptions(30_000),
  () => {
    test.each(cases)(
      title("the client and the peers receive the same"),
      async ({ seed }) => {
        // Arrange: 同じ client と peer を持つ 2 つの server。transport と IP の種別は seed で決める
        const random = seededRandom(seed);
        const node = await NodeHost.open(
          TRANSPORTS[seed % 3],
          LOOPBACKS[seed % 2],
        );
        try {
          const pair = new Pair(node, random);
          await pair.challenge();
          await pair.allocate();
          // Act / Assert: 操作のたびに、client と peer に届いた内容が一致する
          for (let i = 0; i < steps && !pair.closed; i++) await pair.step();
          await pair.finish();
        } finally {
          await node.close();
        }
      },
    );

    test.skipIf(seedSelected)("the seeds reach every case", () => {
      // Assert: padding の要る中継を、どの transport と IP の種別でも通り、破棄と切断も起きている
      for (const transport of TRANSPORTS) {
        for (const ip of LOOPBACKS) {
          const name = `unaligned to a ${transport} client on ${ip}`;
          expect(covered[name], name).toBeGreaterThan(10);
        }
      }
      expect(covered.ignored).toBeGreaterThan(10);
      expect(covered.closed).toBeGreaterThan(0);
    });
  },
);
