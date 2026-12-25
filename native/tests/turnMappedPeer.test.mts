/**
 * An IPv6 client reaches an IPv4 peer by its IPv4-mapped address. Both hosts
 * have to find the permission and the channel when the peer answers:
 * `NodeTurnServer` hears it as `::ffff:a.b.c.d`, others hear plain IPv4.
 */
import { createSocket } from "node:dgram";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, test } from "vitest";
import {
  classes,
  methods,
  NodeTurnServer,
  parseMessage,
} from "../../packages/ice-server/src/index.ts";
import { TurnIgnoreReason } from "../generated/schema.mts";
import {
  type Address,
  allocateRequest,
  type Challenge,
  FacadeServer,
  type Output,
  PASSWORD,
  REALM,
  readChallenge,
  readFrame,
  request,
  sendIndication,
  USER,
} from "./turnUtils.mts";

const CHANNEL = 0x4000;
const ID = Buffer.alloc(12, 1);
const isSuccess = (response: Buffer) =>
  parseMessage(response)!.messageClass === classes.RESPONSE;

const permissionFor = (peer: Address, challenge: Challenge) =>
  request(
    methods.CREATE_PERMISSION,
    ID,
    [["XOR-PEER-ADDRESS", peer]],
    challenge,
  );

const channelFor = (peer: Address, challenge: Challenge) =>
  request(
    methods.CHANNEL_BIND,
    ID,
    [
      ["CHANNEL-NUMBER", CHANNEL],
      ["XOR-PEER-ADDRESS", peer],
    ],
    challenge,
  );

test("the Node.js host relays between an IPv6 client and a mapped peer", async () => {
  // Arrange: dual-stack で待つ server、IPv6 の client、IPv4 の peer
  const server = new NodeTurnServer({
    host: "::",
    port: 0,
    relayAddress: "::1",
    realm: REALM,
    credentials: { [USER]: PASSWORD },
    tcp: false,
  });
  await server.listen();
  const client = createSocket("udp6").bind(0, "::1");
  const peer = createSocket("udp4").bind(0, "127.0.0.1");
  try {
    await Promise.all([once(client, "listening"), once(peer, "listening")]);
    const next = async (socket: typeof client) =>
      (await once(socket, "message", {
        signal: AbortSignal.timeout(5000),
      })) as [Buffer, AddressInfo];
    const send = (data: Buffer) => client.send(data, server.address![1], "::1");
    const exchange = async (data: Buffer) => {
      send(data);
      return (await next(client))[0];
    };
    const challenge = readChallenge(await exchange(allocateRequest(ID)));
    const allocated = await exchange(allocateRequest(ID, challenge));
    const relay = parseMessage(allocated)!.getAttributeValue(
      "XOR-RELAYED-ADDRESS",
    );
    const mapped: Address = ["::ffff:127.0.0.1", peer.address().port];
    // Act: mapped の表記で permission を作り、往復させる
    const permitted = await exchange(permissionFor(mapped, challenge));
    send(sendIndication(ID, mapped, Buffer.from("out")));
    const [out, from] = await next(peer);
    peer.send("back", relay[1], "127.0.0.1");
    const [back] = await next(client);
    // Assert: 両方向に届き、client には自分が使った表記で知らされる
    expect(isSuccess(permitted)).toBe(true);
    expect([out.toString(), from.port]).toEqual(["out", relay[1]]);
    expect(readFrame(back)).toEqual({
      type: "data",
      peer: mapped,
      data: Buffer.from("back").toString("hex"),
    });
  } finally {
    client.close();
    peer.close();
    await server.close();
  }
});

test("the product facade does the same, however the host writes the peer", () => {
  // Arrange: IPv6 の client と relay
  const server = new FacadeServer();
  const client: Address = ["2001:db8::1", 50000];
  const mapped: Address = ["::ffff:192.0.2.1", 40000];
  const toClient = (outputs: Output[]) => {
    expect(outputs).toMatchObject([{ type: "send-client", address: client }]);
    return (outputs[0] as Extract<Output, { type: "send-client" }>).data;
  };
  const fromClient = (data: Buffer) => server.clientData("udp", client, data);
  const challenge = readChallenge(toClient(fromClient(allocateRequest(ID))));
  const [bind] = fromClient(allocateRequest(ID, challenge));
  if (bind.type !== "bind-relay") throw new Error("no bind-relay");
  toClient(server.relayBound(bind, ["2001:db8::9", 49152]));
  const data = Buffer.from("back");
  const spellings = ["192.0.2.1", "::ffff:192.0.2.1", "::FFFF:c000:201"];
  const fromPeer = (ip: string) =>
    server.relayPacket(bind.relayId, [ip, 40000], data);
  // Act / Assert: permission を作る前は捨てる
  expect(fromPeer("192.0.2.1")).toEqual([
    { type: "ignored", reason: TurnIgnoreReason.unknownChannel },
  ]);
  // Act / Assert: permission を作ると、どの表記でも client の使った表記で届く
  expect(
    isSuccess(toClient(fromClient(permissionFor(mapped, challenge)))),
  ).toBe(true);
  for (const ip of spellings) {
    expect(readFrame(toClient(fromPeer(ip)))).toEqual({
      type: "data",
      peer: mapped,
      data: data.toString("hex"),
    });
  }
  // Act / Assert: channel でも同じである
  expect(isSuccess(toClient(fromClient(channelFor(mapped, challenge))))).toBe(
    true,
  );
  for (const ip of spellings) {
    expect(readFrame(toClient(fromPeer(ip)))).toEqual({
      type: "channel",
      channel: CHANNEL,
      data: data.toString("hex"),
    });
  }
  // Act / Assert: 別の IPv4 の peer は通さない
  expect(fromPeer("192.0.2.2")).toEqual([
    { type: "ignored", reason: TurnIgnoreReason.unknownChannel },
  ]);
  server.free();
});
