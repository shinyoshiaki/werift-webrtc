import { describe, expect, test } from "vitest";
import { DtlsVersion } from "../../src";
import {
  createDtlsPair,
  isCookieHelloNotSeq1,
  observeDtlsPair,
  sentHelloShapes,
  waitUntil,
} from "../utils";

describe("dual-stack client cookie ClientHello message_seq (RFC 6347 §4.2.2)", () => {
  test.each([
    { peerIdentityMode: "authenticated-single-peer" as const },
    { peerIdentityMode: "datagram-address" as const },
  ])(
    "a dual-stack client answers a DTLS 1.2 HelloVerifyRequest with a cookie ClientHello of message_seq 1 ($peerIdentityMode)",
    async ({ peerIdentityMode }) => {
      // Arrange: dual-stack client [1.3, 1.2]（ICE 相当の認証済み経路、または素の UDP）と
      // DTLS 1.2 の cookie server。server は pion/dtls のように message_seq 1 以外の
      // cookie 付き ClientHello を受け付けない
      const pair = createDtlsPair({
        client: {
          protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
          peerIdentityMode,
        },
      });
      pair.clientTransport.impair = (data) =>
        isCookieHelloNotSeq1(data) ? [] : [data];
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(
        () => seen.clientConnected && seen.serverConnected,
        10_000,
      );

      // Assert: 最初の ClientHello は message_seq 0 で cookie なし、
      // HelloVerifyRequest に答える ClientHello はどの経路でも message_seq 1 で cookie 付きで、接続する
      expect(sentHelloShapes(pair.clientTransport.sent)).toEqual([
        "0:false",
        "1:true",
      ]);
      expect(seen.clientConnected && seen.serverConnected).toBe(true);
    },
    20_000,
  );
});
