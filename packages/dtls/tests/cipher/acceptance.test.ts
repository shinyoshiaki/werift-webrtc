import { afterEach, describe, expect, test } from "vitest";
import { CipherSuite } from "../../src/cipher/const";
import {
  collectOpensslOutput,
  connectUdpDtlsPair,
  spawnOpensslDtls12Client,
} from "../fixture";
import {
  arrangeDtls12KeyClient,
  arrangeDtls12KeyServer,
  arrangeOpensslDtls12Server,
  certificateOptions,
  nextDtlsAppData,
  opensslKeyingMaterial,
  opensslPemFiles,
  runTestCleanups,
  type TestCleanups,
  waitForDtlsConnect,
} from "../utils";

/**
 * Acceptance test of ticket f2a728e0 (PR #617): a DTLS 1.2 peer that accepts
 * only ChaCha20-Poly1305 (RFC 7905) could not connect to werift in either
 * role; now it connects with 0xCCA8 (RSA) / 0xCCA9 (ECDSA), data flows both
 * ways and the SRTP keys match, while peers that offer AES-128-GCM still get
 * AES-128-GCM. The peer is a local `openssl` restricted with `-cipher`.
 */
const cases = [
  {
    key: "rsa",
    cipher: "ECDHE-RSA-CHACHA20-POLY1305",
    suite: CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
  },
  {
    key: "ec",
    cipher: "ECDHE-ECDSA-CHACHA20-POLY1305",
    suite: CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393,
  },
] as const;
const SRTP = ["-use_srtp", "SRTP_AES128_CM_SHA1_80"];
const KEYMAT = [
  "-keymatexport",
  "EXTRACTOR-dtls_srtp",
  "-keymatexportlen",
  "60",
];

const cleanups: TestCleanups = [];
afterEach(() => runTestCleanups(cleanups));

describe("acceptance: DTLS 1.2 interoperates with ChaCha20-Poly1305-only peers", () => {
  test.each(cases)(
    "($key) 1章: werift client が ChaCha だけの server（相互認証）と $cipher で接続しデータが往復する",
    async ({ key, cipher, suite }) => {
      // Arrange: ChaCha だけを許し client 証明書を必須にした s_server と werift client
      const openssl = await arrangeOpensslDtls12Server(cleanups, key, [
        ...["-cipher", cipher, "-Verify", "1"],
        ...[...SRTP, ...KEYMAT],
      ]);
      const { client } = await arrangeDtls12KeyClient(
        cleanups,
        key,
        openssl.port,
      );

      // Act: 接続して werift → OpenSSL、OpenSSL → werift にデータを送る
      const connected = waitForDtlsConnect(client);
      await client.connect();
      await connected;
      const toOpenssl = openssl.output.waitFor("werift_to_openssl");
      await client.send(Buffer.from("werift_to_openssl"));
      await toOpenssl;
      const toWerift = nextDtlsAppData(client);
      openssl.stdin.write("openssl_to_werift\n");

      // Assert: ChaCha の suite で接続し、両方向に届き、SRTP の鍵が一致する
      expect(client.cipher.cipherSuite).toBe(suite);
      expect(await toWerift).toContain("openssl_to_werift");
      expect(
        client.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60).toString("hex"),
      ).toBe(opensslKeyingMaterial(openssl.output.text()));
    },
    25_000,
  );

  test.each(cases)(
    "($key) 1章 / 3.2: ChaCha だけを提示する client が werift server と $cipher で接続しデータが往復する",
    async ({ key, cipher, suite }) => {
      // Arrange: client 証明書を要求する werift server と、ChaCha だけを提示する s_client
      const { server, transport } = await arrangeDtls12KeyServer(
        cleanups,
        key,
        {
          certificateRequest: true,
        },
      );
      const connected = waitForDtlsConnect(server);
      const pem = opensslPemFiles(cleanups, key);
      const openssl = spawnOpensslDtls12Client(transport.address.port, [
        ...["-cipher", cipher, "-cert", pem.certFile, "-key", pem.keyFile],
        ...[...SRTP, ...KEYMAT],
      ]);
      cleanups.push(openssl.close);
      const output = collectOpensslOutput(openssl.stdout);

      // Act: 接続して OpenSSL → werift、werift → OpenSSL にデータを送る
      await connected;
      await output.waitFor(/Keying material: [0-9A-F]+/);
      const toWerift = nextDtlsAppData(server);
      openssl.stdin.write("openssl_to_werift\n");
      const toOpenssl = output.waitFor("werift_to_openssl");
      await server.send(Buffer.from("werift_to_openssl"));

      // Assert: server が ChaCha を選び、両方向に届き、SRTP の鍵が一致する
      expect(server.cipher.cipherSuite).toBe(suite);
      expect(await toWerift).toContain("openssl_to_werift");
      await toOpenssl;
      expect(
        server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60).toString("hex"),
      ).toBe(opensslKeyingMaterial(output.text()));
    },
    25_000,
  );

  test("1章 / 6章: AES-128-GCM を提示する相手とは今までどおり AES-128-GCM", async () => {
    // Act: werift 同士で接続し、ChaCha を先に並べた s_client を werift server に接続する
    const pair = await connectUdpDtlsPair({
      shared: certificateOptions("rsa"),
    });
    cleanups.push(() => pair.clientTransport.close());
    cleanups.push(() => pair.serverTransport.close());
    cleanups.push(() => pair.client.close());
    cleanups.push(() => pair.server.close());
    const { server, transport } = await arrangeDtls12KeyServer(cleanups, "rsa");
    const connected = waitForDtlsConnect(server);
    const openssl = spawnOpensslDtls12Client(transport.address.port, [
      "-cipher",
      "ECDHE-RSA-CHACHA20-POLY1305:ECDHE-RSA-AES128-GCM-SHA256",
    ]);
    cleanups.push(openssl.close);
    await connected;

    // Assert: どちらも AES-128-GCM（client の提示順ではなく server の優先順位）
    const aes = CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199;
    expect(pair.client.cipher.cipherSuite).toBe(aes);
    expect(pair.server.cipher.cipherSuite).toBe(aes);
    expect(server.cipher.cipherSuite).toBe(aes);
  }, 25_000);
});
