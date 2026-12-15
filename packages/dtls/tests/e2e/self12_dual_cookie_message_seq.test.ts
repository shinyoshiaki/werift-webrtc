import { describe, expect, test } from "vitest";
import { DtlsVersion } from "../../src";
import { HandshakeType } from "../../src/handshake/const";
import { ClientHello } from "../../src/handshake/message/client/hello";
import { ContentType } from "../../src/record/const";
import { parsePacket } from "../../src/record/receive";
import { createDtlsPair, observeDtlsPair, waitUntil } from "../utils";

/** message_seq and cookie length of every ClientHello record in one datagram. */
const clientHellosOf = (datagram: Buffer) =>
  parsePacket(datagram)
    .filter(
      (p) =>
        p.recordLayerHeader.contentType === ContentType.handshake &&
        p.recordLayerHeader.epoch === 0 &&
        p.fragment[0] === HandshakeType.client_hello_1,
    )
    .map((p) => ({
      messageSeq: p.fragment.readUInt16BE(4),
      cookieLength: ClientHello.deSerialize(p.fragment.subarray(12)).cookie
        .length,
    }));

/** Whether a ClientHello datagram is a cookie ClientHello with message_seq other than 1. */
const isCookieHelloNotSeq1 = (data: Buffer) =>
  clientHellosOf(data).some((h) => h.cookieLength > 0 && h.messageSeq !== 1);

/** message_seq:hasCookie of every distinct ClientHello the client sent. */
const sentHelloShapes = (sent: Buffer[]) => [
  ...new Set(
    sent
      .flatMap(clientHellosOf)
      .map((h) => `${h.messageSeq}:${h.cookieLength > 0}`),
  ),
];

describe("dual-stack client cookie ClientHello message_seq (RFC 6347 §4.2.2)", () => {
  test("over an authenticated single-peer path a dual-stack client answers a DTLS 1.2 HelloVerifyRequest with a cookie ClientHello of message_seq 1", async () => {
    // Arrange: ICE のように経路が認証済みの dual-stack client [1.3, 1.2] と
    // DTLS 1.2 の cookie server。server は Pion のように message_seq 1 以外の
    // cookie 付き ClientHello を受け付けない
    const pair = createDtlsPair({
      client: {
        protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
        peerIdentityMode: "authenticated-single-peer",
      },
    });
    pair.clientTransport.impair = (data) =>
      isCookieHelloNotSeq1(data) ? [] : [data];
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 10_000);

    // Assert: 最初の ClientHello は message_seq 0 で cookie なし、
    // HelloVerifyRequest に答える ClientHello は message_seq 1 で cookie 付きで、接続する
    expect(sentHelloShapes(pair.clientTransport.sent)).toEqual([
      "0:false",
      "1:true",
    ]);
    expect(seen.clientConnected && seen.serverConnected).toBe(true);
  }, 20_000);

  test("on an unpinned UDP path the cookie ClientHello keeps message_seq 0, so a DTLS 1.3 server still answering CH-A takes it as a CH-A duplicate", async () => {
    // Arrange: 素の UDP（datagram-address）の dual-stack client と DTLS 1.2 の cookie server
    const pair = createDtlsPair({
      client: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 10_000);

    // Assert: HelloVerifyRequest が偽物で、相手が CH-A に答える DTLS 1.3 server の
    // 場合に備え、cookie 付き ClientHello も message_seq 0 のまま。werift の
    // DTLS 1.2 server はこれを受け付けて接続する
    expect(sentHelloShapes(pair.clientTransport.sent)).toEqual([
      "0:false",
      "0:true",
    ]);
    expect(seen.clientConnected && seen.serverConnected).toBe(true);
  }, 20_000);
});
