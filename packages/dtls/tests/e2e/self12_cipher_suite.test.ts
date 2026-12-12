import { describe, expect, test } from "vitest";
import { DtlsVersion } from "../../src";
import { CipherSuite } from "../../src/cipher/const";
import { connectUdpDtlsPair } from "../fixture";
import { certificateOptions } from "../utils";

/**
 * werift 同士の DTLS 1.2 は、client が ChaCha20-Poly1305 も提示するように
 * なっても、今までどおり AES-128-GCM を交渉する（server の優先順位）。
 */
describe("e2e/self12 cipher suite between werift peers", () => {
  test.each([
    [
      "rsa",
      [DtlsVersion.V1_2],
      CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199,
      "TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256",
    ],
    [
      "ec",
      [DtlsVersion.V1_2],
      CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195,
      "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256",
    ],
    // dual-stack の server が 1.2-only の client に 1.2 を選ぶ場合
    [
      "ec",
      [DtlsVersion.V1_3, DtlsVersion.V1_2],
      CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195,
      "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256",
    ],
  ] as const)(
    "a %s certificate (server %j) negotiates AES-128-GCM, not ChaCha20-Poly1305",
    async (type, serverVersions, suite, name) => {
      // Arrange / Act: 鍵種別ごとの werift 同士で DTLS 1.2 を接続する
      const { server, client, serverTransport, clientTransport } =
        await connectUdpDtlsPair({
          shared: certificateOptions(type),
          server: { protocolVersions: [...serverVersions] },
          client: { protocolVersions: [DtlsVersion.V1_2] },
        });
      try {
        // Assert: 両端が AES-128-GCM を使う
        for (const socket of [server, client]) {
          expect(socket.isDtls13).toBe(false);
          expect(socket.cipher.cipherSuite).toBe(suite);
          expect(socket.cipher.cipher.name).toBe(name);
        }
      } finally {
        client.close();
        server.close();
        await Promise.allSettled([
          serverTransport.close(),
          clientTransport.close(),
        ]);
      }
    },
    20_000,
  );
});
