import { X509Certificate } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import { HandshakeType } from "../../src/handshake/const";
import { AlertDesc } from "../../src/record/const";
import {
  certificateOptions,
  createDtlsPair,
  createHandshakeTamper,
  flipByte,
  localAlert,
  mismatchedKeyPem,
  observeDtlsPair,
} from "../utils";

/**
 * Acceptance test of ticket 7c150f1d: a DTLS 1.2 peer that shows the expected
 * certificate (the verifier, i.e. the SDP fingerprint check, accepts it) but
 * does not hold its private key, or a handshake modified on the path, used to
 * connect; now the handshake ends with a fatal `decrypt_error` and never
 * connects, while genuine peers still connect and exchange data.
 * In-memory transports, the fixture certificates, verifiers as in
 * `RTCPeerConnection` (`certificateRequest: true`).
 */

/** 共通 Arrange: 期待する証明書だけを受理する verifier を両側に付けたペア */
const arrangeVerifiedPair = (
  type: "rsa" | "ec",
  {
    clientKey,
    serverKey,
    extendedMasterSecret = true,
    certificateRequest = true,
  }: {
    clientKey?: string;
    serverKey?: string;
    extendedMasterSecret?: boolean;
    certificateRequest?: boolean;
  },
) => {
  const certs = certificateOptions(type);
  const expected = new X509Certificate(certs.cert).raw;
  const verified: Buffer[] = [];
  const verifyRemoteCertificate = (certificate: Buffer) => {
    verified.push(certificate);
    return certificate.equals(expected);
  };
  const common = { ...certs, extendedMasterSecret };
  const pair = createDtlsPair({
    client: { ...common, verifyRemoteCertificate, key: clientKey ?? certs.key },
    server: {
      ...common,
      key: serverKey ?? certs.key,
      certificateRequest,
      // client 証明書を要求しない server には verifier を付けない
      verifyRemoteCertificate: certificateRequest
        ? verifyRemoteCertificate
        : undefined,
    },
  });
  return { pair, seen: observeDtlsPair(pair), verified };
};

describe("acceptance: DTLS 1.2 authenticates the peer's key and the handshake", () => {
  test.each(["rsa", "ec"] as const)(
    "(%s) P0-1: a server with the expected certificate but not its key is refused by the client with decrypt_error",
    async (type) => {
      const { pair, seen, verified } = arrangeVerifiedPair(type, {
        serverKey: mismatchedKeyPem(type),
      });

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});

      // Assert: 証明書は verifier に受理されたが、client は ServerKeyExchange の署名で decrypt_error を送る
      await vi.waitFor(() => expect(seen.clientErrors).toHaveLength(1));
      expect(verified.length).toBeGreaterThan(0);
      expect(localAlert(seen.clientErrors)?.description).toBe(
        AlertDesc.DecryptError,
      );
      // Assert: どちらも接続しない
      expect(seen.clientConnected || seen.serverConnected).toBe(false);
    },
  );

  test.each(["rsa", "ec"] as const)(
    "(%s) P0-2: a client with the expected certificate but not its key is refused by the server with decrypt_error",
    async (type) => {
      const { pair, seen, verified } = arrangeVerifiedPair(type, {
        clientKey: mismatchedKeyPem(type),
      });

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});

      // Assert: client 証明書は verifier に受理されたが、server は CertificateVerify の署名で decrypt_error を送る
      await vi.waitFor(() => expect(seen.serverErrors).toHaveLength(1));
      expect(verified.length).toBeGreaterThan(0);
      expect(localAlert(seen.serverErrors)?.description).toBe(
        AlertDesc.DecryptError,
      );
      // Assert: どちらも接続しない
      expect(seen.clientConnected || seen.serverConnected).toBe(false);
    },
  );

  test("P0-3: a handshake modified on the path (an unsigned ServerHello byte) fails the Finished check with decrypt_error", async () => {
    // Arrange: 経路上で ServerHello の session_id（署名されない）を書き換える。
    // client 証明書を要求しない server（CertificateVerify がなく、Finished だけが
    // transcript を守る）と extended master secret なし（develop ではこのまま接続していた）
    const { pair, seen } = arrangeVerifiedPair("ec", {
      extendedMasterSecret: false,
      certificateRequest: false,
    });
    pair.serverTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.server_hello_2,
      mutate: (body) => flipByte(body, 2 + 32 + 1),
    });

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});

    // Assert: server は client Finished の verify_data が合わず decrypt_error を送り、どちらも接続しない
    await vi.waitFor(() => expect(seen.serverErrors).toHaveLength(1));
    expect(localAlert(seen.serverErrors)?.description).toBe(
      AlertDesc.DecryptError,
    );
    expect(seen.clientConnected || seen.serverConnected).toBe(false);
  });

  test.each([
    { type: "rsa", extendedMasterSecret: true },
    { type: "ec", extendedMasterSecret: true },
    { type: "ec", extendedMasterSecret: false },
  ] as const)(
    "($type, extendedMasterSecret=$extendedMasterSecret) P0-6: genuine peers connect after both checks and exchange data",
    async ({ type, extendedMasterSecret }) => {
      const { pair, seen, verified } = arrangeVerifiedPair(type, {
        extendedMasterSecret,
      });

      // Act: 接続し、双方向にアプリケーションデータを送る
      void pair.client.connect();
      await vi.waitFor(() =>
        expect(seen.clientConnected && seen.serverConnected).toBe(true),
      );
      await pair.client.send(Buffer.from("to server"));
      await pair.server.send(Buffer.from("to client"));

      // Assert: エラーなく接続し、両側の verifier が 1 回ずつ呼ばれ、データが双方向に届く
      expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
      expect(verified).toHaveLength(2);
      await vi.waitFor(() => {
        expect(seen.serverData.map(String)).toEqual(["to server"]);
        expect(seen.clientData.map(String)).toEqual(["to client"]);
      });
    },
  );
});
