import { describe, expect, test } from "vitest";
import {
  CipherSuite,
  type CipherSuites,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
} from "../../src";
import {
  connectWithMediaAndDataChannel,
  roundTrip,
  sendRtpUntil,
} from "./dtlsHybridArrange";
import { transportStatsOf } from "./warpArrange";

const CHACHA: CipherSuites[] = [
  CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393,
  CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
];

/** Arrange: a local-only DTLS 1.2 PeerConnection with the given cipher suites. */
const createCipherSuitesPeer = (
  cipherSuites: readonly CipherSuites[] | undefined,
  extra: RTCPeerConnectionConfig = {},
) =>
  new RTCPeerConnection({
    iceServers: [],
    iceUseDefaultStunServer: false,
    ...extra,
    dtls: { cipherSuites, ...extra.dtls },
  });

/**
 * PeerConfig.dtls.cipherSuites: the DTLS 1.2 cipher suites (ChaCha20-Poly1305
 * on request) between werift PeerConnections and the configuration errors.
 * The offerer is the DTLS server, the answerer the DTLS client.
 */
describe("PeerConfig.dtls.cipherSuites (DTLS 1.2)", () => {
  test.each([
    ["ChaCha20-Poly1305 only", "default", /_CHACHA20_POLY1305_SHA256$/],
    ["default", "ChaCha20-Poly1305 only", /_CHACHA20_POLY1305_SHA256$/],
    ["default", "default", /_AES_128_GCM_SHA256$/],
  ] as const)(
    "cipherSuites %s (offerer) × %s (answerer) negotiates %s and carries DataChannel and SRTP media",
    async (offerer, answerer, expected) => {
      // Arrange: 名前で指定した suite のリストを持つ 2 つの PeerConnection
      const list = (name: string) => (name === "default" ? undefined : CHACHA);
      const pc1 = createCipherSuitesPeer(list(offerer));
      const pc2 = createCipherSuitesPeer(list(answerer));
      try {
        const { dc1, dc2, track1, track2, receivedBy1, receivedBy2 } =
          await connectWithMediaAndDataChannel(pc1, pc2);

        // Act: DataChannel を往復させ、双方向に RTP を送る
        const ping = await roundTrip(dc1, dc2, "ping");
        const pong = await roundTrip(dc2, dc1, "pong");
        const rtpAt2 = await sendRtpUntil(track1, "from-pc1", receivedBy2);
        const rtpAt1 = await sendRtpUntil(track2, "from-pc2", receivedBy1);

        // Assert: メッセージと SRTP のメディアが届き、両側の getStats() が同じ suite を報告する
        expect([ping, pong]).toEqual(["ping", "pong"]);
        expect(rtpAt2.toString()).toBe("from-pc1");
        expect(rtpAt1.toString()).toBe("from-pc2");
        const ciphers = await Promise.all(
          [pc1, pc2].map(async (pc) => (await transportStatsOf(pc)).dtlsCipher),
        );
        expect(ciphers[0]).toMatch(expected);
        expect(ciphers[1]).toBe(ciphers[0]);
      } finally {
        await Promise.allSettled([pc1.close(), pc2.close()]);
      }
    },
    30_000,
  );

  test.each([
    [[]],
    [[0x009c]],
    [[CHACHA[0], CHACHA[0]]],
    [[CipherSuite.TLS_AES_128_GCM_SHA256_0x1301]],
  ])(
    "an invalid cipherSuites (%j) throws a configuration TypeError",
    async (value) => {
      // Arrange: cipherSuites を指定しない PeerConnection
      const pc = createCipherSuitesPeer(undefined);
      try {
        // Act / Assert: コンストラクタと setConfiguration が TypeError を同期的に投げ、設定は変わらない
        expect(() => createCipherSuitesPeer(value as never)).toThrow(TypeError);
        expect(() => createCipherSuitesPeer(value as never)).toThrow(
          /^dtls\.cipherSuites/,
        );
        expect(() =>
          pc.setConfiguration({ dtls: { cipherSuites: value as never } }),
        ).toThrow(TypeError);
        expect(pc.getConfiguration().dtls.cipherSuites).toBeUndefined();
      } finally {
        await pc.close();
      }
    },
  );

  test("cipherSuites cannot be changed after a DTLS transport is created", async () => {
    // Arrange: ChaCha だけの cipherSuites で offer を適用して DTLS transport を作った PeerConnection
    const pc = createCipherSuitesPeer(CHACHA);
    try {
      pc.createDataChannel("dc");
      await pc.setLocalDescription(await pc.createOffer());
      expect(pc.dtlsTransports.length).toBeGreaterThan(0);

      // Act: 同じリストと、異なるリストで setConfiguration する
      const same = () =>
        pc.setConfiguration({ dtls: { cipherSuites: [...CHACHA] } });
      const changed = () =>
        pc.setConfiguration({ dtls: { cipherSuites: [CHACHA[1]] } });

      // Assert: 同じなら許され、変更は例外になり設定は保たれる
      expect(same).not.toThrow();
      expect(changed).toThrow(
        "dtls.cipherSuites cannot be changed after a DTLS transport is created",
      );
      expect(pc.getConfiguration().dtls.cipherSuites).toEqual(CHACHA);
    } finally {
      await pc.close();
    }
  });
});
