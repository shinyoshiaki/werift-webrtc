import { describe, expect, test } from "vitest";
import { CipherSuite, type CipherSuites } from "../../src/cipher/const";
import { HandshakeType } from "../../src/handshake/const";
import { AlertDesc, ContentType } from "../../src/record/const";
import { DtlsVersion } from "../../src/version";
import {
  connectDtlsPair,
  createDtlsPair,
  createHandshakeTamper,
  localAlert,
  nextDtlsAppData,
  observeDtlsPair,
  sentRecords,
  waitUntil,
} from "../utils";

const {
  TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199: RSA_AES,
  TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393: ECDSA_CHACHA,
  TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392: RSA_CHACHA,
} = CipherSuite;

/**
 * `Options.cipherSuites`（DTLS 1.2 の suite と優先順位）: client はこの順で
 * 提示し、server はこの順で選ぶ。createDtlsPair の両端は RSA 証明書。
 */
describe("e2e/self12 cipherSuites option", () => {
  test.each([
    ["default", "default", [1.2], RSA_AES],
    ["[RSA_CHACHA]", "default", [1.2], RSA_CHACHA],
    ["default", "[RSA_CHACHA, RSA_AES]", [1.2], RSA_CHACHA],
    ["[ECDSA_CHACHA, RSA_CHACHA]", "[RSA_AES, RSA_CHACHA]", [1.2], RSA_CHACHA],
    // dual-version client（DTLS 1.3 engine の最初の ClientHello）も設定を使う
    ["[RSA_CHACHA]", "default", [1.3, 1.2], RSA_CHACHA],
  ] as const)(
    "cipherSuites %s × %s negotiates %s",
    async (clientList, serverList, clientVersions, expected) => {
      // Arrange: 名前で指定した suite のリストを持つ client / server
      const lists: Record<string, CipherSuites[] | undefined> = {
        default: undefined,
        "[RSA_CHACHA]": [RSA_CHACHA],
        "[RSA_CHACHA, RSA_AES]": [RSA_CHACHA, RSA_AES],
        "[ECDSA_CHACHA, RSA_CHACHA]": [ECDSA_CHACHA, RSA_CHACHA],
        "[RSA_AES, RSA_CHACHA]": [RSA_AES, RSA_CHACHA],
      };
      const pair = createDtlsPair({
        client: {
          cipherSuites: lists[clientList],
          protocolVersions: clientVersions.map((v) =>
            v === 1.3 ? DtlsVersion.V1_3 : DtlsVersion.V1_2,
          ),
        },
        server: { cipherSuites: lists[serverList] },
      });
      try {
        // Act: 接続して双方向にデータを送る
        await connectDtlsPair(pair);
        const toServer = nextDtlsAppData(pair.server);
        const toClient = nextDtlsAppData(pair.client);
        pair.client.send(Buffer.from("client_to_server"));
        pair.server.send(Buffer.from("server_to_client"));

        // Assert: 両端が同じ suite を使い、データが両方向に届く
        expect(pair.client.cipher.cipherSuite).toBe(expected);
        expect(pair.server.cipher.cipherSuite).toBe(expected);
        expect(await toServer).toBe("client_to_server");
        expect(await toClient).toBe("server_to_client");
      } finally {
        pair.client.close();
        pair.server.close();
      }
    },
  );

  test("a ServerHello selecting a suite outside cipherSuites fails with illegal_parameter", async () => {
    // Arrange: ChaCha だけを提示する client。server の ServerHello の suite を
    // 鍵種別の合う AES-GCM（client が提示していない suite）に書き換える
    const pair = createDtlsPair({
      client: { cipherSuites: [RSA_CHACHA] },
    });
    pair.serverTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.server_hello_2,
      mutate: (body) => {
        const copy = Buffer.from(body);
        copy.writeUInt16BE(RSA_AES, 2 + 32 + 1 + body[34]);
        return copy;
      },
    });
    const seen = observeDtlsPair(pair);
    try {
      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(() => seen.clientErrors.length > 0);

      // Assert: client は提示していない suite を illegal_parameter で拒否する
      expect(localAlert(seen.clientErrors)?.description).toBe(
        AlertDesc.IllegalParameter,
      );
      expect(seen.clientConnected).toBe(false);
      // Assert: client は Flight5（ChangeCipherSpec）を送らない
      expect(
        sentRecords(pair.clientTransport.sent).some(
          (r) => r.contentType === ContentType.changeCipherSpec,
        ),
      ).toBe(false);
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("a server restricted to ChaCha20-Poly1305 fails against a client that offers only AES-128-GCM", async () => {
    // Arrange: AES-GCM だけの client と ChaCha だけの server
    const pair = createDtlsPair({
      client: { cipherSuites: [RSA_AES] },
      server: { cipherSuites: [RSA_CHACHA] },
    });
    const seen = observeDtlsPair(pair);
    try {
      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(
        () => seen.serverErrors.length > 0 || seen.clientErrors.length > 0,
      );

      // Assert: 共通の suite がなく、どちらも接続しない
      expect(
        seen.serverErrors.length + seen.clientErrors.length,
      ).toBeGreaterThan(0);
      expect(seen.clientConnected).toBe(false);
      expect(seen.serverConnected).toBe(false);
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });
});
