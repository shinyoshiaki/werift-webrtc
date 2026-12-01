import { describe, expect, test } from "vitest";
import { Flight4 } from "../../src/flight/server/flight4";
import { Flight6 } from "../../src/flight/server/flight6";
import { connectDtlsPair, createDtlsPair } from "../utils";

/** 共通 Arrange: 接続済みの DTLS 1.2 ペアと、server の内部状態 */
const arrangeConnectedServer = async () => {
  const pair = createDtlsPair();
  await connectDtlsPair(pair);
  const server = pair.server as any;
  return { pair, server, sentBefore: pair.serverTransport.sent.length };
};

describe("e2e/self12: server flights are not rebuilt after a later flight", () => {
  test("Flight4.exec on a server that reached Flight6 sends nothing and keeps its random", async () => {
    // Arrange: 接続済み（flight 6）の server
    const { pair, server, sentBefore } = await arrangeConnectedServer();
    const random = Buffer.from(server.cipher.localRandom.serialize());
    const flight = server.dtls.flight;

    // Act: 遅れて届いた重複 ClientHello で Flight4 を組み立てようとする
    await new Flight4(
      server.transport,
      server.dtls,
      server.cipher,
      server.srtp,
    ).exec(undefined as any, undefined as any);

    // Assert: 何も送らず、server random と flight を変えない
    expect(flight).toBe(6);
    expect(pair.serverTransport.sent.length).toBe(sentBefore);
    expect(Buffer.from(server.cipher.localRandom.serialize())).toEqual(random);
    expect(server.dtls.flight).toBe(6);

    await pair.client.close().catch(() => {});
    await pair.server.close().catch(() => {});
  });

  test("Flight6.exec after the flights were aborted (flight 99) sends nothing", async () => {
    // Arrange: 接続後に flight を打ち切った（close / fatal alert と同じ flight 99）server
    const { pair, server } = await arrangeConnectedServer();
    server.abortLegacy12Flight();
    const sentBefore = pair.serverTransport.sent.length;

    // Act: Flight6 を組み立てようとする
    await new Flight6(server.transport, server.dtls, server.cipher).exec();

    // Assert: 何も送らず、flight 6 に戻らない
    expect(pair.serverTransport.sent.length).toBe(sentBefore);
    expect(server.dtls.flight).toBe(99);

    await pair.client.close().catch(() => {});
    await pair.server.close().catch(() => {});
  });
});
