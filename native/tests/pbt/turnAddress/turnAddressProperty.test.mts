/**
 * The product facade does not depend on how the host writes an IP address: a
 * client, its permission, its channel and its connection are found whatever
 * text form each call uses (zeros written out or compressed anywhere, case,
 * leading zeros, zone ID, IPv4-mapped), an address that only looks similar is
 * not, and outputs use the form of Node.js. The peers of an IPv6 client are
 * IPv6 or IPv4-mapped.
 *
 * CI defaults: 200 seeds, 40 steps. Variables: WERIFT_NATIVE_TURN_ADDRESS_SEED,
 * _SEEDS, _STEPS.
 */
import { SocketAddress } from "node:net";
import { describe, expect, test } from "vitest";
import {
  classes,
  methods,
  parseMessage,
} from "../../../../packages/ice-server/src/index.ts";
import {
  ipv6Words,
  spellIpv6,
  zeroRuns,
} from "../../../../packages/ice-server/tests/pbt/ipText/generator.ts";
import {
  type SeededRandom,
  seededRandom,
} from "../../../../packages/pbt/src/random.ts";
import {
  propertyOptions,
  propertySeeds,
} from "../../../../packages/pbt/src/seeds.ts";
import * as facade from "../../../entry.mts";
import { Transport, TurnIgnoreReason } from "../../../generated/schema.mts";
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
  readFrame,
  request,
  sendIndication,
  type TransportName,
} from "../../turnUtils.mts";

const CHANNEL = 0x4001;
const INVALID_ARGUMENT = -3;
const TRANSPORTS = ["udp", "tcp", "tls"] as const;

const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_NATIVE_TURN_ADDRESS",
  { seeds: 200, steps: 40 },
);
const covered = {
  ipv4: 0,
  ipv6: 0,
  mapped: 0,
  twoRuns: 0,
  relayed: 0,
  strangers: 0,
};

/** An address with the form the facade writes and the forms a host may use. */
class Host {
  readonly words: number[];
  readonly address: Address;
  private readonly random: SeededRandom;

  /** `mapped`: outputs keep an IPv4 address IPv4-mapped. */
  constructor(
    random: SeededRandom,
    words: number[],
    port: number,
    mapped = false,
  ) {
    this.random = random;
    this.words = words;
    this.address = [
      isMapped(words) && !mapped
        ? words
            .slice(6)
            .flatMap((word) => [word >> 8, word & 0xff])
            .join(".")
        : new SocketAddress({
            address: words.map((word) => word.toString(16)).join(":"),
            family: "ipv6",
          }).address,
      port,
    ];
  }

  spell(): Address {
    const [ip, port] = this.address;
    if (isMapped(this.words) && this.random.chance(0.5)) {
      return [ip.replace("::ffff:", ""), port];
    }
    return [spellIpv6(this.random, this.words), port];
  }
}

const isMapped = (words: number[]) =>
  words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff;

function wordsOf(random: SeededRandom, ipv4: boolean): number[] {
  for (;;) {
    const words = ipv6Words(random);
    if (isMapped(words) === ipv4) return words;
  }
}

/** Another address that differs in one word. */
function neighbour(random: SeededRandom, words: number[], ipv4: boolean) {
  const other = [...words];
  const at = ipv4 ? random.int(6, 8) : random.int(0, 8);
  other[at] = (other[at] + random.int(1, 0x10000)) % 0x10000;
  return isMapped(other) === ipv4 ? other : undefined;
}

/**
 * The outputs of one relayed connection whose host appends `zone` to every
 * address, without what differs between two sessions (IDs and signatures).
 */
function relayWithZone(zone: string) {
  const server = new FacadeServer();
  const client: Address = [`fe80::1${zone}`, 50000];
  const peer: Address = ["2001:db8::2", 40000];
  const id = Buffer.alloc(12, 7);
  const received = (outputs: Output[]) =>
    outputs.map((output) => {
      if (output.type === "send-client") {
        const { data, ...rest } = output;
        const message = parseMessage(data)!;
        return {
          ...rest,
          class: message.messageClass,
          relayed: message.getAttributeValue("XOR-RELAYED-ADDRESS"),
          mapped: message.getAttributeValue("XOR-MAPPED-ADDRESS"),
          peer: message.getAttributeValue("XOR-PEER-ADDRESS"),
          data: message.getAttributeValue("DATA"),
        };
      }
      if (output.type === "error" || output.type === "ignored") return output;
      return { type: output.type };
    });
  const first = server.clientData("udp", client, allocateRequest(id));
  const challenge = readChallenge(
    (first[0] as Extract<Output, { type: "send-client" }>).data,
  );
  const allocated = server.clientData(
    "udp",
    client,
    allocateRequest(id, challenge),
  );
  const bind = allocated[0];
  if (bind?.type !== "bind-relay") throw new Error("no bind-relay");
  const bound = server.relayBound(bind, [`2001:db8::1${zone}`, 49152]);
  const permitted = server.clientData(
    "udp",
    client,
    request(
      methods.CREATE_PERMISSION,
      id,
      [["XOR-PEER-ADDRESS", peer]],
      challenge,
    ),
  );
  const relayed = server.relayPacket(
    bind.relayId,
    [`${peer[0]}${zone}`, peer[1]],
    Buffer.from([1, 2, 3]),
  );
  const closed = server.clientClosed("udp", client);
  server.free();
  return {
    clientData: [first, allocated, permitted].map(received),
    relayBound: received(bound),
    relayPacket: received(relayed),
    clientClosed: received(closed),
  };
}

class Scenario {
  readonly server = new FacadeServer();
  readonly transport: TransportName;
  readonly client: Host;
  /** Bound to CHANNEL. */
  readonly channelPeer: Host;
  /** With a permission only. */
  readonly peer: Host;
  relayId = "";
  private challenge?: Challenge;
  private readonly ipv4: boolean;
  private readonly random: SeededRandom;

  constructor(random: SeededRandom, transport: TransportName) {
    this.random = random;
    this.transport = transport;
    this.ipv4 = random.chance(0.3);
    covered[this.ipv4 ? "ipv4" : "ipv6"]++;
    const host = (port: number) =>
      new Host(random, wordsOf(random, this.ipv4), port);
    // An IPv6 client names an IPv4 peer by its IPv4-mapped address.
    const peerHost = (port: number) =>
      new Host(
        random,
        wordsOf(random, this.ipv4 || random.chance(0.3)),
        port,
        !this.ipv4,
      );
    this.client = host(50000);
    this.channelPeer = peerHost(40000);
    this.peer = peerHost(40001);
    if (!this.ipv4 && isMapped(this.peer.words)) covered.mapped++;
    if (zeroRuns(this.peer.words).length > 1) covered.twoRuns++;
  }

  /** On a stream, every chunk comes with its own form of the address. */
  fromClient(data: Buffer): Output[] {
    const pieces =
      this.transport === "udp" ? [data] : chunks(this.random, data);
    return pieces.flatMap((piece) =>
      this.server.clientData(this.transport, this.client.spell(), piece),
    );
  }

  /** The only output, which has to be for the client. */
  toClient(outputs: Output[]): Buffer {
    expect(outputs).toMatchObject([
      {
        type: "send-client",
        transport: Transport[this.transport],
        address: this.client.address,
      },
    ]);
    return (outputs[0] as Extract<Output, { type: "send-client" }>).data;
  }

  private request(
    method: methods,
    attributes: Parameters<typeof request>[2],
  ): void {
    const id = randomBytesOf(this.random, 12);
    const response = this.toClient(
      this.fromClient(request(method, id, attributes, this.challenge)),
    );
    expect(parseMessage(response)!.messageClass).toBe(classes.RESPONSE);
  }

  open() {
    const id = () => randomBytesOf(this.random, 12);
    this.challenge = readChallenge(
      this.toClient(this.fromClient(allocateRequest(id()))),
    );
    const [bind] = this.fromClient(allocateRequest(id(), this.challenge));
    if (bind?.type !== "bind-relay") throw new Error("no bind-relay");
    this.relayId = bind.relayId;
    const relay = new Host(this.random, wordsOf(this.random, this.ipv4), 49152);
    const response = parseMessage(
      this.toClient(this.server.relayBound(bind, relay.spell())),
    )!;
    expect(response.getAttributeValue("XOR-RELAYED-ADDRESS")).toEqual(
      relay.address,
    );
    expect(response.getAttributeValue("XOR-MAPPED-ADDRESS")).toEqual(
      this.client.address,
    );
    this.request(methods.CHANNEL_BIND, [
      ["CHANNEL-NUMBER", CHANNEL],
      ["XOR-PEER-ADDRESS", this.channelPeer.address],
    ]);
    this.request(methods.CREATE_PERMISSION, [
      ["XOR-PEER-ADDRESS", this.peer.address],
    ]);
  }

  step() {
    const { random, server, relayId } = this;
    const data = payload(random);
    const hex = data.toString("hex");
    switch (random.int(0, 5)) {
      case 0: {
        const outputs = server.relayPacket(
          relayId,
          this.channelPeer.spell(),
          data,
        );
        expect(readFrame(this.toClient(outputs))).toEqual({
          type: "channel",
          channel: CHANNEL,
          data: hex,
        });
        covered.relayed++;
        break;
      }
      case 1: {
        const outputs = server.relayPacket(relayId, this.peer.spell(), data);
        expect(readFrame(this.toClient(outputs))).toEqual({
          type: "data",
          peer: this.peer.address,
          data: hex,
        });
        covered.relayed++;
        break;
      }
      case 2: {
        const words = neighbour(
          random,
          this.peer.words,
          isMapped(this.peer.words),
        );
        if (!words) return;
        const stranger = new Host(random, words, 40001, !this.ipv4);
        if (stranger.address[0] === this.channelPeer.address[0]) return;
        expect(server.relayPacket(relayId, stranger.spell(), data)).toEqual([
          { type: "ignored", reason: TurnIgnoreReason.unknownChannel },
        ]);
        covered.strangers++;
        break;
      }
      case 3:
        expect(
          this.fromClient(channelData(this.transport, CHANNEL, data)),
        ).toEqual([
          {
            type: "send-relay",
            relayId,
            address: this.channelPeer.address,
            data,
          },
        ]);
        break;
      default:
        expect(
          this.fromClient(
            sendIndication(randomBytesOf(random, 12), this.peer.address, data),
          ),
        ).toEqual([
          { type: "send-relay", relayId, address: this.peer.address, data },
        ]);
    }
  }

  close(): Output[] {
    const outputs = this.server.clientClosed(
      this.transport,
      this.client.spell(),
    );
    this.server.free();
    return outputs;
  }
}

describe("addresses given to the product facade", propertyOptions(), () => {
  test.each(cases)(
    title("every text form names the same client and peer"),
    ({ seed }) => {
      // Arrange: client・relay・peer のアドレスを、呼び出しごとに違う表記で渡す
      const scenario = new Scenario(seededRandom(seed), TRANSPORTS[seed % 3]);
      // Act / Assert: どの表記でも permission と channel に合い、似た別のアドレスは合わない
      scenario.open();
      for (let i = 0; i < steps; i++) scenario.step();
      // Assert: 切断も同じ client のものになり、relay が閉じる
      expect(scenario.close()).toEqual([
        { type: "close-relay", relayId: scenario.relayId },
      ]);
    },
  );

  test.each(["%rmnet_data0", "%pdp_ip0", "%br_lan", "%"])(
    "the zone '%s' changes no output",
    (zone) => {
      // Arrange: zone を付けない host の出力
      const expected = relayWithZone("");
      // Act: 4 つの入口すべてに、zone を付けたアドレスを渡す
      const outputs = relayWithZone(zone);
      // Assert: 中継と切断まで進み、出力は zone なしのときと同じになる
      expect(expected.relayPacket).toMatchObject([
        { type: "send-client", peer: ["2001:db8::2", 40000] },
      ]);
      expect(expected.clientClosed).toEqual([{ type: "close-relay" }]);
      expect(outputs).toEqual(expected);
    },
  );

  test("more addresses than the facade remembers change nothing", () => {
    // Arrange: 覚えておける件数（1024）を超えるアドレスの client
    const server = new FacadeServer();
    const request = allocateRequest(Buffer.alloc(12));
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 3000; i++) {
        // Act: 縮めない表記で要求を送る
        const outputs = server.clientData(
          "udp",
          [`2001:db8:0:0:0:0:0:${i.toString(16)}`, 1],
          request,
        );
        // Assert: それぞれの client に、そろえた表記の宛先で返る
        const ip = i === 0 ? "2001:db8::" : `2001:db8::${i.toString(16)}`;
        expect(outputs).toMatchObject([
          { type: "send-client", address: [ip, 1] },
        ]);
      }
    }
    server.free();
  });

  test("text that is no address is an invalid argument", () => {
    // Arrange: 何もしていないセッションと、アドレスでない文字列
    const server = new FacadeServer();
    const data = Buffer.from([1]);
    for (const ip of [
      "",
      "localhost",
      "1.2.3",
      "[::1]",
      "::1::",
      "::1::%a",
      "192.0.2.1%eth0",
      "%eth0",
    ]) {
      const invalid: Address = [ip, 1];
      const bind = { allocationId: "a", relayId: "r" };
      // Act / Assert: どの入力も、何も処理せずに同じ結果のコードになる
      for (const call of [
        () => server.clientData("udp", invalid, data),
        () => server.clientClosed("tcp", invalid),
        () => server.relayPacket("r", invalid, data),
        () => server.relayBound(bind, invalid),
      ]) {
        expect(call, ip).toThrow(`result ${INVALID_ARGUMENT}`);
      }
    }
    expect(facade.nativeLastError()).toBe("");
    // Assert: セッションは使い続けられる
    const request = allocateRequest(Buffer.alloc(12));
    expect(server.clientData("udp", ["::1", 1], request)).toHaveLength(1);
    server.free();
  });

  test.skipIf(seedSelected)("the seeds reach every case", () => {
    // Assert: 両方のアドレス種別、mapped の peer、0 の連続が 2 か所ある peer を通っている
    for (const [name, count] of Object.entries(covered)) {
      expect(count, name).toBeGreaterThan(20);
    }
  });
});
