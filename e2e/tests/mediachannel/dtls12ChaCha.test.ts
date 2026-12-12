import {
  browserDtlsCipher,
  browserName,
  dtls12ChaChaOnly,
  openWeriftDtlsMedia,
} from "../fixture";

/**
 * werift with `dtls.cipherSuites` restricted to ChaCha20-Poly1305: the
 * browser negotiates ChaCha20-Poly1305 in either DTLS role, and SRTP media
 * keyed from that handshake flows both ways (werift echoes the browser's
 * video back, and the browser plays it).
 */
describe(`mediachannel over DTLS 1.2 ChaCha20-Poly1305 (${browserName})`, () => {
  for (const weriftRole of ["client", "server"] as const) {
    it(`werift DTLS ${weriftRole}: echoed video plays over ChaCha20-Poly1305`, async () => {
      // Arrange / Act: werift を DTLS 1.2・ChaCha20-Poly1305 だけにして、ブラウザの映像を werift が折り返し、再生されるまで待つ
      const { pc, weriftStats } = await openWeriftDtlsMedia(weriftRole, {
        protocolVersions: ["1.2"],
        cipherSuites: dtls12ChaChaOnly.cipherSuites,
      });
      try {
        const werift = await weriftStats();
        const browserCipher = await browserDtlsCipher(pc);

        // Assert: werift が RTP を受け取り、DTLS 1.2 の ChaCha20-Poly1305 で、ブラウザが報告する suite（報告する場合）も同じ
        expect(werift.rtpPacketsReceived).toBeGreaterThan(0);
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
    }, 50_000);
  }
});
