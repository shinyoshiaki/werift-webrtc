import { describe, expect, test } from "vitest";
import { HandshakeType } from "../../src/handshake/const";
import { ContentType } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { DtlsVersion } from "../../src/version";
import {
  certificateOptions,
  connectDtlsPair,
  createDtlsPair,
  createRefragmentingImpairment,
  largeCertificateOptions,
  observeDtlsPair,
  sentRecords,
} from "../utils";

/**
 * GHSA-wf92-463g-mfw2: peer authentication must not break legitimate DTLS
 * 1.2 handshakes — ECDSA / RSA in every combination, with and without the
 * extended master secret, and under retransmission, duplication,
 * reordering (CertificateVerify before ClientKeyExchange) and
 * re-fragmentation.
 */

/** Connect within `ms` and check application data flows both ways. */
const expectConnectedAndExchanging = async (
  pair: ReturnType<typeof createDtlsPair>,
  ms = 10_000,
) => {
  const seen = observeDtlsPair(pair);
  await Promise.race([
    connectDtlsPair(pair),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("connect timeout")), ms),
    ),
  ]);
  const toServer = pair.server.onData.asPromise();
  const toClient = pair.client.onData.asPromise();
  await pair.client.send(Buffer.from("ping"));
  await pair.server.send(Buffer.from("pong"));
  const [[fromClient], [fromServer]] = await Promise.all([toServer, toClient]);
  return { seen, fromClient, fromServer };
};

describe("e2e/self12 peer auth: compatible handshakes", () => {
  test.each([
    ["ec", "ec", true],
    ["ec", "ec", false],
    ["rsa", "rsa", true],
    ["rsa", "rsa", false],
    ["rsa", "ec", true],
    ["ec", "rsa", false],
  ] as const)(
    "server %s × client %s certificates connect with mutual auth (extendedMasterSecret=%s)",
    async (serverType, clientType, extendedMasterSecret) => {
      // Arrange: certificateRequest の server と、各鍵種別の証明書を持つ client
      const pair = createDtlsPair({
        server: {
          ...certificateOptions(serverType),
          certificateRequest: true,
          extendedMasterSecret,
        },
        client: { ...certificateOptions(clientType), extendedMasterSecret },
      });

      // Act: 接続してアプリデータを双方向に送る
      const { seen, fromClient, fromServer } =
        await expectConnectedAndExchanging(pair);

      // Assert: 両側が接続し、エラーなくデータが届く
      expect(pair.client.connected).toBe(true);
      expect(pair.server.connected).toBe(true);
      expect(fromClient.toString()).toBe("ping");
      expect(fromServer.toString()).toBe("pong");
      expect(seen.clientErrors).toEqual([]);
      expect(seen.serverErrors).toEqual([]);
    },
  );

  test("reordered and duplicated flights (CertificateVerify before ClientKeyExchange) connect with EMS", async () => {
    // Arrange: 両方向で同じ tick の datagram を逆順にし、さらに全 datagram を複製する
    const pair = createDtlsPair({
      server: { certificateRequest: true, extendedMasterSecret: true },
      client: { extendedMasterSecret: true },
    });
    const order: number[] = [];
    for (const t of [pair.clientTransport, pair.serverTransport]) {
      t.reverseOrder = true;
      t.impair = (data) => [data, data];
    }
    const observe = pair.server.dtls;
    const original = observe.bufferHandshakeCache.bind(observe);
    observe.bufferHandshakeCache = (handshakes, isLocal, flight) => {
      if (flight === 5) order.push(...handshakes.map((h) => h.msg_type));
      return original(handshakes, isLocal, flight);
    };

    // Act: 接続してアプリデータを双方向に送る
    const { seen } = await expectConnectedAndExchanging(pair);

    // Assert: server は CV を CKE より先に受け取っても接続する（EMS session_hash が一致）
    expect(order.indexOf(HandshakeType.certificate_verify_15)).toBeLessThan(
      order.indexOf(HandshakeType.client_key_exchange_16),
    );
    expect(seen.clientErrors).toEqual([]);
    expect(seen.serverErrors).toEqual([]);
  });

  test("re-fragmented flights with a lost fragment connect with mutual auth", async () => {
    // Arrange: 両方向の平文ハンドシェイクを 100 byte 片に分割し、CV / SKE の片を 1 回落とす
    const pair = createDtlsPair({ server: { certificateRequest: true } });
    pair.clientTransport.impair = createRefragmentingImpairment({
      maxFragmentLength: 100,
      firstFragmentLast: true,
      dropOnce: (f: FragmentedHandshake) =>
        f.msg_type === HandshakeType.certificate_verify_15,
    });
    pair.serverTransport.impair = createRefragmentingImpairment({
      maxFragmentLength: 100,
      dropOnce: (f: FragmentedHandshake) =>
        f.msg_type === HandshakeType.server_key_exchange_12,
    });

    // Act: 接続してアプリデータを双方向に送る
    const { seen } = await expectConnectedAndExchanging(pair, 15_000);

    // Assert: 再送で欠落が埋まり、検証が通って接続する
    expect(seen.clientErrors).toEqual([]);
    expect(seen.serverErrors).toEqual([]);
  }, 20_000);

  test.each(["rsa", "ec"] as const)(
    "dual-stack client [1.3, 1.2] falls back to a 1.2-only %s server and connects",
    async (type) => {
      // Arrange: dual-stack client × 1.2-only server（certificateRequest あり）
      const pair = createDtlsPair({
        client: {
          ...certificateOptions(type),
          protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
        },
        server: { ...certificateOptions(type), certificateRequest: true },
      });

      // Act: 接続してアプリデータを双方向に送る
      const { seen } = await expectConnectedAndExchanging(pair);

      // Assert: 1.2 で接続し、エラーがない
      expect(pair.client.isDtls13).toBe(false);
      expect(seen.clientErrors).toEqual([]);
      expect(seen.serverErrors).toEqual([]);
    },
  );

  test.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "a certificate the sender splits into several fragments connects (certificateRequest=%s, extendedMasterSecret=%s)",
    async (certificateRequest, extendedMasterSecret) => {
      // Arrange: 両側に 1 フラグメントに収まらない証明書を設定する（送信元が自動分割する）
      const pair = createDtlsPair({
        server: {
          ...largeCertificateOptions(),
          certificateRequest,
          extendedMasterSecret,
        },
        client: { ...largeCertificateOptions(), extendedMasterSecret },
      });
  
      // Act: 接続してアプリデータを双方向に送る
      const { seen } = await expectConnectedAndExchanging(pair);

      // Assert: Certificate は送信元で複数フラグメントに分割されている
      const serverCertificateFragments = sentRecords(pair.serverTransport.sent)
        .filter((r) => r.contentType === ContentType.handshake && r.epoch === 0)
        .map((r) => FragmentedHandshake.deSerialize(r.fragment))
        .filter((h) => h.msg_type === HandshakeType.certificate_11);
      expect(serverCertificateFragments.length).toBeGreaterThan(1);
        // Assert: 署名・Finished 検証が通り、エラーなく接続する
      expect(pair.client.connected).toBe(true);
      expect(pair.server.connected).toBe(true);
      expect(seen.clientErrors).toEqual([]);
      expect(seen.serverErrors).toEqual([]);
    },
  );
});
