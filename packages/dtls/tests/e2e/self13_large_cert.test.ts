import { X509Certificate } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { UdpTransport } from "../../../common/src";
import { DtlsClient, DtlsServer, DtlsVersion } from "../../src";
import {
  MAX_FRAGMENT_BUFFER_BYTES,
  MAX_FRAGMENT_BUFFER_MESSAGES,
  MAX_HS_MESSAGE_BYTES,
} from "../../src/engine/v1_3/types";
import { dtls13Options } from "../hybrid13";
import {
  certificateOptionsOfSize,
  connectDtlsPair,
  createDtlsPair,
  observeDtlsPair,
  trackReassemblerHighWater,
  waitUntil,
} from "../utils";

const assets = join(__dirname, "../../assets");
const largeCertPem = readFileSync(join(assets, "large_cert.pem"), "utf8");
const largeKeyPem = readFileSync(join(assets, "large_key.pem"), "utf8");

describe("e2e/self13 large certificate full handshake", () => {
  test("multi-KB X.509 cert: fragmentation + CertificateVerify + app data", async () => {
    // Arrange: 前提を準備する
    expect(Buffer.from(largeCertPem).length).toBeGreaterThan(2000);

    const serverTransport = await UdpTransport.init("udp4");
    const clientTransport = await UdpTransport.init("udp4");
    clientTransport.rinfo = serverTransport.address;

    // Small MTU forces multi-record / fragment reassembly for Certificate
    const server = new DtlsServer({
      transport: serverTransport,
      cert: largeCertPem,
      key: largeKeyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "none",
      mtu: 400,
    });
    const client = new DtlsClient({
      transport: clientTransport,
      cert: largeCertPem,
      key: largeKeyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "none",
      mtu: 400,
    });

    // Act / Assert: フラグメント処理を検証する
    await new Promise<void>(async (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("large cert e2e timeout")),
        20_000,
      );
      let gotClient = false;
      let gotServer = false;
      const maybeDone = () => {
        if (gotClient && gotServer) {
          clearTimeout(timer);
          client.close();
          server.close();
          resolve();
        }
      };
      client.onConnect.subscribe(() => {
        void client.send(Buffer.from("large-cert-c2s"));
      });
      server.onConnect.subscribe(() => {
        void server.send(Buffer.from("large-cert-s2c"));
      });
      server.onData.subscribe((d) => {
        expect(d.toString()).toBe("large-cert-c2s");
        gotServer = true;
        maybeDone();
      });
      client.onData.subscribe((d) => {
        expect(d.toString()).toBe("large-cert-s2c");
        gotClient = true;
        maybeDone();
      });
      client.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      server.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      await client.connect();
    });
  }, 30_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a 16 KB certificate (an ML-DSA-65 chain's size) over mtu 256, every datagram duplicated, fits the reassembly limits", async () => {
    // Arrange
    // 約 16 KB の証明書を両側に持たせ、mtu 256（Certificate が 70 断片以上）で、全 datagram を複製して届ける
    const certificate = certificateOptionsOfSize(16 * 1024);
    const pair = createDtlsPair({
      client: dtls13Options(undefined, { ...certificate, mtu: 256 }),
      server: dtls13Options(undefined, { ...certificate, mtu: 256 }),
    });
    for (const transport of [pair.clientTransport, pair.serverTransport]) {
      transport.impair = (data) => [data, Buffer.from(data)];
    }
    const high = trackReassemblerHighWater();
    const seen = observeDtlsPair(pair);
    try {
      // Act
      // 接続して、双方向にデータを 1 件ずつ送る
      await connectDtlsPair(pair);
      await pair.client.send(Buffer.from("c"));
      await pair.server.send(Buffer.from("s"));
      await waitUntil(
        () => seen.serverData.length > 0 && seen.clientData.length > 0,
      );

      // Assert
      // 証明書は約 16 KB で、1 メッセージの上限 64 KiB に収まる
      const der = new X509Certificate(certificate.cert).raw;
      expect(der.length).toBeGreaterThan(15 * 1024);
      expect(der.length).toBeLessThan(MAX_HS_MESSAGE_BYTES);
      // エラーなく接続し、データが往復する
      expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
      expect(seen.serverData.map(String)).toEqual(["c"]);
      expect(seen.clientData.map(String)).toEqual(["s"]);
      // 再構成中の部分メッセージは 8 件 / 128 KiB の上限に収まる
      expect(high.bufferedBytes).toBeGreaterThan(15 * 1024);
      expect(high.size).toBeLessThanOrEqual(MAX_FRAGMENT_BUFFER_MESSAGES);
      expect(high.bufferedBytes).toBeLessThanOrEqual(MAX_FRAGMENT_BUFFER_BYTES);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  }, 30_000);

  test("a 16 KB certificate over mtu 256 recovers the first records of the server flight lost behind the 64-record replay window", async () => {
    // Arrange
    // 約 16 KB の証明書（Certificate が 70 レコード以上）で、server の最初の送信のうち
    // ServerHello の直後の 3 datagram を落とし、残りを逆順に届ける。後続の 64 レコード超が
    // 先に届くので、落ちたレコードの番号は client の replay window の外に出る
    const certificate = certificateOptionsOfSize(16 * 1024);
    const pair = createDtlsPair({
      client: dtls13Options(undefined, { ...certificate, mtu: 256 }),
      server: dtls13Options(undefined, { ...certificate, mtu: 256 }),
    });
    pair.serverTransport.reverseOrder = true;
    pair.serverTransport.impair = (data, index) =>
      index >= 1 && index <= 3 ? [] : [data];
    const seen = observeDtlsPair(pair);
    try {
      // Act
      // 接続して、双方向にデータを 1 件ずつ送る
      await connectDtlsPair(pair);
      await pair.client.send(Buffer.from("c"));
      await pair.server.send(Buffer.from("s"));
      await waitUntil(
        () => seen.serverData.length > 0 && seen.clientData.length > 0,
      );

      // Assert
      // 再送は新しいレコード番号で届くので replay window の外として捨てられず、接続してデータが往復する
      expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
      expect(seen.serverData.map(String)).toEqual(["c"]);
      expect(seen.clientData.map(String)).toEqual(["s"]);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  }, 30_000);
});
