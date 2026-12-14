import {
  browserDtlsCipher,
  browserName,
  dtls12ChaChaOnly,
  expectMessage,
  openWeriftDtlsDataChannel,
} from "../fixture";

/**
 * DTLS 1.2 cipher suite between werift and the browser under test (Chrome
 * suite and the Firefox job). werift offers AES-128-GCM first and
 * ChaCha20-Poly1305 after it (RFC 7905, 0xCCA9 / 0xCCA8):
 * - werift as DTLS server picks by its own preference (AES-128-GCM first) for
 *   its certificate's key type. The e2e server's certificate is RSA or ECDSA
 *   (`DtlsKeysContext`, chosen at random), so the suite is
 *   TLS_ECDHE_RSA_ or TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256.
 * - Chromium (BoringSSL) as DTLS server follows the client's order, and
 *   Firefox (NSS) as DTLS server its own order, which ranks AES-128-GCM above
 *   ChaCha20-Poly1305 (Firefox 159 picks 0xC02B), so neither depends on AES
 *   hardware support. Both browsers use an ECDSA certificate, so with werift
 *   as DTLS client the suite is TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256.
 */
const expectedCipher = {
  client: /^TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256$/,
  server: /^TLS_ECDHE_(ECDSA|RSA)_WITH_AES_128_GCM_SHA256$/,
} as const;

describe(`datachannel over DTLS 1.2 cipher suite (${browserName})`, () => {
  for (const weriftRole of ["client", "server"] as const) {
    it(`werift DTLS ${weriftRole}: DTLS 1.2 negotiates AES-128-GCM although werift also offers ChaCha20-Poly1305`, async () => {
      // Arrange: werift を DTLS 1.2 だけにして DataChannel を開く
      const { pc, channel, weriftStats } = await openWeriftDtlsDataChannel(
        weriftRole,
        { protocolVersions: ["1.2"] },
      );
      try {
        // Act: ブラウザ → werift ping、werift → ブラウザ pong
        await expectMessage(channel, "pingpong", () => channel.send("ping"));
        const werift = await weriftStats();

        // Assert: DTLS 1.2 で、ブラウザ・werift のどちらが server でも AES-128-GCM（ChaCha20-Poly1305 ではない）
        expect(werift.dtlsRole).toBe(weriftRole);
        expect(werift.tlsVersion).toBe("DTLS 1.2");
        expect(werift.dtlsCipher).toMatch(expectedCipher[weriftRole]);
      } finally {
        pc.close();
      }
    }, 30_000);
  }
});

/**
 * werift with `dtls.cipherSuites` restricted to ChaCha20-Poly1305: the
 * browser negotiates ChaCha20-Poly1305 in either DTLS role and the
 * DataChannel (SCTP over DTLS application data) carries messages both ways.
 */
describe(`datachannel over DTLS 1.2 ChaCha20-Poly1305 (${browserName})`, () => {
  for (const weriftRole of ["client", "server"] as const) {
    it(`werift DTLS ${weriftRole}: DataChannel messages go both ways over ChaCha20-Poly1305`, async () => {
      // Arrange: werift を DTLS 1.2・ChaCha20-Poly1305 だけにして DataChannel を開く
      const { pc, channel, weriftStats } = await openWeriftDtlsDataChannel(
        weriftRole,
        {
          protocolVersions: ["1.2"],
          cipherSuites: dtls12ChaChaOnly.cipherSuites,
        },
      );
      try {
        // Act: ブラウザ → werift ping、werift → ブラウザ pong
        await expectMessage(channel, "pingpong", () => channel.send("ping"));
        const werift = await weriftStats();
        const browserCipher = await browserDtlsCipher(pc);

        // Assert: DTLS 1.2 の ChaCha20-Poly1305 で、ブラウザが報告する suite（報告する場合）も同じ
        expect(werift.dtlsRole).toBe(weriftRole);
        expect(werift.tlsVersion).toBe("DTLS 1.2");
        expect(werift.dtlsCipher).toMatch(
          dtls12ChaChaOnly.expected[weriftRole],
        );
        if (browserCipher !== undefined) {
          expect(browserCipher).toBe(werift.dtlsCipher);
        }
      } finally {
        pc.close();
      }
    }, 30_000);
  }
});
