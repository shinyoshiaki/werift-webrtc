/**
 * TCP / TLS clients of the product facade: the `sendClient` data of one client,
 * written back to back, is a stream that splits into exactly the relayed
 * packets and the responses, in order, with nothing left over. The other way,
 * a client stream cut anywhere gives exactly the packets for the peer.
 *
 * CI defaults: 200 seeds, 40 steps. Variables: WERIFT_NATIVE_TURN_STREAM_SEED,
 * _SEEDS, _STEPS.
 */
import { describe, expect, test } from "vitest";
import {
  methods,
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
  type Received,
  randomBytesOf,
  readChallenge,
  readFrame,
  request,
} from "../../turnUtils.mts";

const CHANNEL = 0x4001;
/** Bound to CHANNEL. */
const CHANNEL_PEER: Address = ["198.51.100.20", 40000];
/** With a permission only: its packets arrive as Data indications. */
const OTHER_PEER: Address = ["198.51.100.20", 40001];

const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_NATIVE_TURN_STREAM",
  { seeds: 200, steps: 40 },
);
const covered = { tcp: 0, tls: 0, unpadded: 0, empty: 0, split: 0 };

class StreamClient {
  relayId = "";
  /** Everything the server sent, as the socket would carry it. */
  readonly received: Buffer[] = [];
  readonly expected: Received[] = [];
  readonly toPeer: string[] = [];
  readonly expectedToPeer: string[] = [];
  /** Input not handed over yet, and what each complete frame will cause. */
  private pending: Buffer = Buffer.alloc(0);
  private readonly effects: { end: number; run: () => void }[] = [];

  readonly server: FacadeServer;
  readonly transport: "tcp" | "tls";
  readonly address: Address;
  readonly random: SeededRandom;

  constructor(
    server: FacadeServer,
    transport: "tcp" | "tls",
    address: Address,
    random: SeededRandom,
  ) {
    this.server = server;
    this.transport = transport;
    this.address = address;
    this.random = random;
  }

  take(outputs: Output[]) {
    for (const output of outputs) {
      if (output.type === "send-client") {
        expect(output.address).toEqual(this.address);
        this.received.push(output.data);
      } else if (output.type === "send-relay") {
        expect(output.relayId).toBe(this.relayId);
        this.toPeer.push(output.data.toString("hex"));
      } else {
        throw new Error(`unexpected output ${JSON.stringify(output)}`);
      }
    }
  }

  /** Allocates, and binds the channel, which also permits both peers. */
  open() {
    const id = () => randomBytesOf(this.random, 12);
    const exchange = (data: Buffer) =>
      this.server.clientData(this.transport, this.address, data);
    const [first] = exchange(allocateRequest(id()));
    if (first.type !== "send-client") throw new Error("no challenge");
    const challenge: Challenge = readChallenge(first.data);
    const [bind] = exchange(allocateRequest(id(), challenge));
    if (bind.type !== "bind-relay") throw new Error("no bind-relay");
    this.relayId = bind.relayId;
    this.server.relayBound(bind, ["203.0.113.1", this.address[1]]);
    exchange(
      request(
        methods.CHANNEL_BIND,
        id(),
        [
          ["CHANNEL-NUMBER", CHANNEL],
          ["XOR-PEER-ADDRESS", CHANNEL_PEER],
        ],
        challenge,
      ),
    );
  }

  queue(data: Buffer, run: () => void) {
    this.pending = Buffer.concat([this.pending, data]);
    this.effects.push({ end: this.pending.length, run });
  }

  /** Hands over the queued input up to `length`, in random chunks. */
  flush(length: number) {
    for (const chunk of chunks(this.random, this.pending.subarray(0, length))) {
      this.take(this.server.clientData(this.transport, this.address, chunk));
    }
    this.pending = this.pending.subarray(length);
    for (const effect of this.effects) effect.end -= length;
    while (this.effects.length > 0 && this.effects[0].end <= 0) {
      this.effects.shift()!.run();
    }
    if (this.effects.length > 0) covered.split++;
  }

  get queued() {
    return this.pending.length;
  }
}

function step(client: StreamClient, random: SeededRandom) {
  const data = payload(random);
  if (data.length % 4 !== 0) covered.unpadded++;
  if (data.length === 0) covered.empty++;
  switch (random.int(0, 5)) {
    case 0:
      client.take(
        client.server.relayPacket(client.relayId, CHANNEL_PEER, data),
      );
      client.expected.push({
        type: "channel",
        channel: CHANNEL,
        data: data.toString("hex"),
      });
      break;
    case 1:
      client.take(client.server.relayPacket(client.relayId, OTHER_PEER, data));
      client.expected.push({
        type: "data",
        peer: OTHER_PEER,
        data: data.toString("hex"),
      });
      break;
    case 2: {
      const id = randomBytesOf(random, 12);
      client.queue(request(methods.BINDING, id), () =>
        client.expected.push({
          type: "response",
          transactionId: id.toString("hex"),
        }),
      );
      break;
    }
    case 3:
      client.queue(channelData(client.transport, CHANNEL, data), () =>
        client.expectedToPeer.push(data.toString("hex")),
      );
      break;
    default:
      client.flush(random.int(0, client.queued + 1));
  }
}

describe(
  "TURN over a stream through the product facade",
  propertyOptions(),
  () => {
    test.each(cases)(
      title("the client stream splits into what was sent"),
      ({ seed }) => {
        // Arrange: TCP と TLS の client が、それぞれ channel を持つ
        const random = seededRandom(seed);
        const server = new FacadeServer();
        const clients = (["tcp", "tls"] as const).map(
          (transport, i) =>
            new StreamClient(
              server,
              transport,
              ["192.0.2.10", 50000 + i],
              random,
            ),
        );
        for (const client of clients) client.open();

        // Act: 中継・要求・入力の分割を、ランダムな順で混ぜる
        for (let i = 0; i < steps; i++) step(random.pick(clients), random);
        for (const client of clients) client.flush(client.queued);
        server.free();

        for (const client of clients) {
          // Assert: 出力をつないだ byte 列は、余りも不正もなく分割できる
          const stream = Buffer.concat(client.received);
          const { frames, malformed, rest } = splitTurnTcpFrames(stream);
          expect({ malformed, rest: rest.length }).toEqual({
            malformed: false,
            rest: 0,
          });
          // Assert: 中継したデータと応答が、送った順に届く
          expect(frames.map(readFrame)).toEqual(client.expected);
          // Assert: client の ChannelData は、区切り方によらず元のデータで peer に届く
          expect(client.toPeer).toEqual(client.expectedToPeer);
          covered[client.transport] += frames.length;
        }
      },
    );

    test.skipIf(seedSelected)("the seeds reach every case", () => {
      // Assert: padding の要る長さ、空、途中で切れた入力を、どちらの transport でも通っている
      for (const [name, count] of Object.entries(covered)) {
        expect(count, name).toBeGreaterThan(50);
      }
    });
  },
);
