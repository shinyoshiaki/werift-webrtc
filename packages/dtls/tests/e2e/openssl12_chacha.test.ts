import { afterEach, describe, expect, test, vi } from "vitest";
import type { Address } from "../../../common/src";
import { DtlsVersion } from "../../src";
import { CipherSuite } from "../../src/cipher/const";
import { ContentType } from "../../src/record/const";
import { DtlsPlaintext } from "../../src/record/message/plaintext";
import { collectOpensslOutput, spawnOpensslDtls12Client } from "../fixture";
import {
  arrangeDtls12KeyClient,
  arrangeDtls12KeyServer,
  arrangeOpensslDtls12Server,
  nextDtlsAppData,
  opensslKeyingMaterial,
  opensslPemFiles,
  runTestCleanups,
  type TestCleanups,
  waitForDtlsConnect,
} from "../utils";

/**
 * DTLS 1.2 AEAD_CHACHA20_POLY1305 (RFC 7905) against OpenSSL, in both roles:
 * an OpenSSL peer restricted to a ChaCha20-Poly1305 suite negotiates it with
 * werift (0xCCA8 with RSA, 0xCCA9 with ECDSA), and a werift server still picks
 * AES-128-GCM for a client that offers ChaCha20-Poly1305 first.
 */

const RSA_CHACHA = "ECDHE-RSA-CHACHA20-POLY1305";
const ECDSA_CHACHA = "ECDHE-ECDSA-CHACHA20-POLY1305";
const SRTP_KEYING_MATERIAL = [
  "-use_srtp",
  "SRTP_AES128_CM_SHA1_80",
  "-keymatexport",
  "EXTRACTOR-dtls_srtp",
  "-keymatexportlen",
  "60",
];

const cleanups: TestCleanups = [];
afterEach(() => runTestCleanups(cleanups));

describe("e2e/openssl12 ChaCha20-Poly1305: werift client × openssl s_server", () => {
  test.each([
    [
      "rsa",
      RSA_CHACHA,
      CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
    ],
    [
      "ec",
      ECDSA_CHACHA,
      CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393,
    ],
  ] as const)(
    "a %s client negotiates %s with a ChaCha-only s_server and exchanges data both ways",
    async (type, opensslCipher, suite) => {
      // Arrange: ChaCha だけを許す s_server と werift 1.2 client
      const openssl = await arrangeOpensslDtls12Server(cleanups, type, [
        "-cipher",
        opensslCipher,
        ...SRTP_KEYING_MATERIAL,
      ]);
      const { client } = await arrangeDtls12KeyClient(
        cleanups,
        type,
        openssl.port,
      );

      // Act: 接続する
      const connecting = waitForDtlsConnect(client);
      await client.connect();
      await connecting;

      // Assert: ChaCha の suite を交渉する
      expect(client.cipher.cipherSuite).toBe(suite);
      expect(client.cipher.cipher.name).toBe(
        type === "rsa"
          ? "TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256"
          : "TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256",
      );
      await openssl.output.waitFor(`CIPHER is ${opensslCipher}`);

      // Act: werift → OpenSSL、OpenSSL → werift にアプリデータを送る
      const toOpenssl = openssl.output.waitFor("werift_to_openssl");
      await client.send(Buffer.from("werift_to_openssl"));
      await toOpenssl;
      const toWerift = nextDtlsAppData(client);
      openssl.stdin.write("openssl_to_werift\n");

      // Assert: 両方向で復号できる
      expect(await toWerift).toContain("openssl_to_werift");
      // Assert: SRTP の鍵（EXTRACTOR-dtls_srtp）が OpenSSL と一致する
      expect(
        client.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60).toString("hex"),
      ).toBe(opensslKeyingMaterial(openssl.output.text()));
    },
    25_000,
  );

  test("mutual authentication (s_server -Verify 1) with ChaCha20-Poly1305 accepts the werift client's CertificateVerify", async () => {
    // Arrange: client 証明書を必須にした ChaCha だけの s_server
    const openssl = await arrangeOpensslDtls12Server(cleanups, "rsa", [
      "-cipher",
      RSA_CHACHA,
      "-Verify",
      "1",
    ]);
    const { client } = await arrangeDtls12KeyClient(
      cleanups,
      "rsa",
      openssl.port,
    );

    // Act: 接続してアプリデータを送る
    const connecting = waitForDtlsConnect(client);
    await client.connect();
    await connecting;
    const received = openssl.output.waitFor("werift_mutual_chacha");
    await client.send(Buffer.from("werift_mutual_chacha"));
    const output = await received;

    // Assert: OpenSSL が client 証明書を受け取り、ChaCha で通信できる
    expect(client.cipher.cipherSuite).toBe(
      CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
    );
    expect(output).toContain("Client certificate");
    expect(output).toContain(`CIPHER is ${RSA_CHACHA}`);
  }, 25_000);

  test("a dual-version [1.3, 1.2] client falls back to DTLS 1.2 ChaCha20-Poly1305 with a ChaCha-only s_server", async () => {
    // Arrange: ChaCha だけの s_server -dtls1_2 と dual-stack の werift client
    const openssl = await arrangeOpensslDtls12Server(cleanups, "rsa", [
      "-cipher",
      RSA_CHACHA,
    ]);
    const { client } = await arrangeDtls12KeyClient(
      cleanups,
      "rsa",
      openssl.port,
      [DtlsVersion.V1_3, DtlsVersion.V1_2],
    );

    // Act: 接続してアプリデータを送る
    const connecting = waitForDtlsConnect(client);
    await client.connect();
    await connecting;
    const received = openssl.output.waitFor("werift_dual_chacha");
    await client.send(Buffer.from("werift_dual_chacha"));
    await received;

    // Assert: DTLS 1.2 に fallback して 0xCCA8 を交渉する
    expect(client.isDtls13).toBe(false);
    expect(client.cipher.cipherSuite).toBe(
      CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
    );
  }, 25_000);

  test("malformed and tampered ChaCha20-Poly1305 records are discarded without closing the connection", async () => {
    // Arrange: ChaCha で接続済みの werift client
    const openssl = await arrangeOpensslDtls12Server(cleanups, "rsa", [
      "-cipher",
      RSA_CHACHA,
    ]);
    const { client, transport } = await arrangeDtls12KeyClient(
      cleanups,
      "rsa",
      openssl.port,
    );
    const connecting = waitForDtlsConnect(client);
    await client.connect();
    await connecting;
    const errors: Error[] = [];
    client.onError.subscribe((e) => errors.push(e));
    const serverAddress: Address = ["127.0.0.1", openssl.port];
    const decrypt = vi.spyOn(client.cipher.cipher, "decrypt");
    const forged = (fragment: Buffer, sequenceNumber: number) => {
      const record = new DtlsPlaintext(
        {
          contentType: ContentType.applicationData,
          protocolVersion: { major: 254, minor: 253 },
          epoch: 1,
          sequenceNumber,
          contentLen: fragment.length,
        },
        fragment,
      );
      return record.serialize();
    };

    // Act: tag より短い record と、改ざんした（認証できない）record を受信させる
    transport.onData(forged(Buffer.alloc(5), 2 ** 40), serverAddress);
    transport.onData(
      forged(Buffer.alloc(40, 0xab), 2 ** 40 + 1),
      serverAddress,
    );
    const toWerift = nextDtlsAppData(client);
    openssl.stdin.write("after_forged_records\n");

    // Assert: 不正な record は ChaCha の復号で失敗して捨てられ、その後の正しい record は届く
    expect(await toWerift).toContain("after_forged_records");
    expect(decrypt.mock.results.map((r) => r.type)).toEqual([
      "throw",
      "throw",
      "return",
    ]);
    expect(client.connected).toBe(true);
    expect(errors).toEqual([]);
  }, 25_000);
});

describe("e2e/openssl12 ChaCha20-Poly1305: openssl s_client × werift server", () => {
  test.each([
    [
      "rsa",
      RSA_CHACHA,
      CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
    ],
    [
      "ec",
      ECDSA_CHACHA,
      CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393,
    ],
  ] as const)(
    "a %s werift server selects %s for a ChaCha-only s_client and exchanges data both ways",
    async (type, opensslCipher, suite) => {
      // Arrange: werift 1.2 server と ChaCha だけを提示する s_client
      const { server, transport } = await arrangeDtls12KeyServer(
        cleanups,
        type,
      );
      const connecting = waitForDtlsConnect(server);
      const openssl = spawnOpensslDtls12Client(transport.address.port, [
        "-cipher",
        opensslCipher,
        ...SRTP_KEYING_MATERIAL,
      ]);
      cleanups.push(openssl.close);
      const output = collectOpensslOutput(openssl.stdout);

      // Act: 接続する
      await connecting;
      await output.waitFor(/Keying material: [0-9A-F]+/);

      // Assert: server の鍵種別に合う ChaCha の suite を選ぶ
      expect(server.cipher.cipherSuite).toBe(suite);
      expect(output.text()).toContain(`Cipher is ${opensslCipher}`);
      // Assert: SRTP の鍵（EXTRACTOR-dtls_srtp）が OpenSSL と一致する
      expect(
        server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60).toString("hex"),
      ).toBe(opensslKeyingMaterial(output.text()));

      // Act: 両方向にアプリデータを送る
      const toOpenssl = output.waitFor("werift_server_to_openssl");
      await server.send(Buffer.from("werift_server_to_openssl"));
      await toOpenssl;
      const toWerift = nextDtlsAppData(server);
      openssl.stdin.write("openssl_client_to_werift\n");

      // Assert: 両方向で復号できる
      expect(await toWerift).toContain("openssl_client_to_werift");
    },
    25_000,
  );

  test("a werift server with certificateRequest authenticates an s_client certificate over ChaCha20-Poly1305", async () => {
    // Arrange: client 証明書を要求する werift server と、証明書付きの s_client
    const { server, transport } = await arrangeDtls12KeyServer(cleanups, "ec", {
      certificateRequest: true,
    });
    const connecting = waitForDtlsConnect(server);
    const pem = opensslPemFiles(cleanups, "ec");
    const openssl = spawnOpensslDtls12Client(transport.address.port, [
      "-cipher",
      ECDSA_CHACHA,
      "-cert",
      pem.certFile,
      "-key",
      pem.keyFile,
    ]);
    cleanups.push(openssl.close);

    // Act: 接続する
    await connecting;

    // Assert: ChaCha で接続し、client 証明書を受け取っている
    expect(server.cipher.cipherSuite).toBe(
      CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393,
    );
    expect(server.cipher.remoteCertificate).toBeDefined();
  }, 25_000);

  test("a werift server picks AES-128-GCM over ChaCha20-Poly1305 even when s_client lists ChaCha first", async () => {
    // Arrange: ChaCha を先に並べた s_client
    const { server, transport } = await arrangeDtls12KeyServer(cleanups, "rsa");
    const connecting = waitForDtlsConnect(server);
    const openssl = spawnOpensslDtls12Client(transport.address.port, [
      "-cipher",
      `${RSA_CHACHA}:ECDHE-RSA-AES128-GCM-SHA256`,
    ]);
    cleanups.push(openssl.close);
    const output = collectOpensslOutput(openssl.stdout);

    // Act: 接続する
    await connecting;
    await output.waitFor("Cipher is");

    // Assert: client の順ではなく server の優先順位で AES-128-GCM を選ぶ
    expect(server.cipher.cipherSuite).toBe(
      CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199,
    );
    expect(output.text()).toContain("Cipher is ECDHE-RSA-AES128-GCM-SHA256");
  }, 25_000);

  test("a dual-version [1.3, 1.2] werift server negotiates DTLS 1.2 ChaCha20-Poly1305 with a ChaCha-only s_client", async () => {
    // Arrange: dual-stack の werift server と ChaCha だけの s_client -dtls1_2
    const { server, transport } = await arrangeDtls12KeyServer(
      cleanups,
      "rsa",
      {
        protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
      },
    );
    const connecting = waitForDtlsConnect(server);
    const openssl = spawnOpensslDtls12Client(transport.address.port, [
      "-cipher",
      RSA_CHACHA,
    ]);
    cleanups.push(openssl.close);
    const output = collectOpensslOutput(openssl.stdout);

    // Act: 接続してアプリデータを送る
    await connecting;
    const received = output.waitFor("werift_dual_server_chacha");
    await server.send(Buffer.from("werift_dual_server_chacha"));
    await received;

    // Assert: DTLS 1.2 で 0xCCA8 を交渉する
    expect(server.isDtls13).toBe(false);
    expect(server.cipher.cipherSuite).toBe(
      CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
    );
  }, 25_000);
});
