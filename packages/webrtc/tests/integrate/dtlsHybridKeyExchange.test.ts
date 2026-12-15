import type { Connection } from "../../../ice/src";
import { getHostAddresses } from "../../../ice/src/utils";
import {
  createLocalTurnServer,
  getLocalTurnClientTlsOptions,
  TURN_TEST_PASSWORD,
  TURN_TEST_USERNAME,
} from "../../../ice/tests/utils";
import { DtlsVersion, isX25519MLKEM768Supported } from "../../src";
import {
  createLocalPeerConnection,
  exchangeIceCandidates,
  exchangeOfferAnswer,
  waitForConnectionState,
} from "../utils";
import {
  connectRecordingClientHellos,
  connectWithMediaAndDataChannel,
  connectWithoutRemoteSpedOption,
  createKeyExchangePeer,
  createKeyExchangePeers,
  handshakeStatsOf,
  keyExchangePeerConfig,
  recordRelayedDtls,
  recordSpedL1Flights,
  roundTrip,
  sendRtpUntil,
} from "./dtlsHybridArrange";
import { transportStatsOf } from "./warpArrange";

/**
 * PeerConfig.dtls.keyExchange: the DTLS 1.3 hybrid post-quantum key exchange
 * (X25519MLKEM768) between werift PeerConnections, its fallback / failure
 * against a classic peer, SPED, getStats() and the configuration errors.
 */
describe("PeerConfig.dtls.keyExchange (DTLS 1.3 X25519MLKEM768)", () => {
  test("the runtime of this suite supports X25519MLKEM768", () => {
    // Assert: CI の Node.js (24.7+ / OpenSSL 3.5+) は ML-KEM-768 を持つ。
    // 持たない環境では以下の接続テストが構築時エラーで失敗する (skip しない)
    expect(isX25519MLKEM768Supported()).toBe(true);
  });

  test("hybrid-preferred peers negotiate X25519MLKEM768 and carry DataChannel and SRTP media", async () => {
    // Arrange: 双方 DTLS 1.3 + hybrid-preferred
    const { pc1, pc2, close } = createKeyExchangePeers(
      "hybrid-preferred",
      "hybrid-preferred",
    );
    try {
      const { dc1, dc2, track1, track2, receivedBy1, receivedBy2 } =
        await connectWithMediaAndDataChannel(pc1, pc2);

      // Act: DataChannel を往復させ、双方向に RTP を送る
      const ping = await roundTrip(dc1, dc2, "ping");
      const pong = await roundTrip(dc2, dc1, "pong");
      const rtpAt2 = await sendRtpUntil(track1, "from-pc1", receivedBy2);
      const rtpAt1 = await sendRtpUntil(track2, "from-pc2", receivedBy1);

      // Assert: メッセージと SRTP のメディアが届き、両側の getStats() が hybrid グループを報告する
      expect([ping, pong]).toEqual(["ping", "pong"]);
      expect(rtpAt2.toString()).toBe("from-pc1");
      expect(rtpAt1.toString()).toBe("from-pc2");
      for (const pc of [pc1, pc2]) {
        expect(await handshakeStatsOf(pc)).toEqual({
          tlsVersion: "DTLS 1.3",
          warpTlsGroup: "X25519MLKEM768",
          srtpCipher: expect.any(String),
        });
      }
    } finally {
      await close();
    }
  }, 30_000);

  test.each([
    ["hybrid-preferred", "classic"],
    ["classic", "hybrid-preferred"],
    ["hybrid-preferred", undefined],
  ] as const)(
    "%s (offerer, DTLS server) × %s (answerer, DTLS client) falls back to x25519",
    async (offerer, answerer) => {
      // Arrange: 片側だけ hybrid-preferred、もう片側は従来方式
      const { pc1, pc2, close } = createKeyExchangePeers(offerer, answerer);
      try {
        const { dc1, dc2 } = await connectWithMediaAndDataChannel(pc1, pc2);

        // Act: DataChannel でメッセージを送る
        const received = await roundTrip(dc1, dc2, "classic-peer");

        // Assert: 接続でき、offerer が DTLS server、両側とも X25519 で合意している
        expect(received).toBe("classic-peer");
        expect((await transportStatsOf(pc1)).dtlsRole).toBe("server");
        expect((await transportStatsOf(pc2)).dtlsRole).toBe("client");
        for (const pc of [pc1, pc2]) {
          expect(await handshakeStatsOf(pc)).toMatchObject({
            tlsVersion: "DTLS 1.3",
            warpTlsGroup: "x25519",
          });
        }
      } finally {
        await close();
      }
    },
    30_000,
  );

  test("a default DTLS 1.2 connection reports its ECDHE curve in warpTlsGroup", async () => {
    // Arrange: keyExchange も protocolVersions も指定しない (DTLS 1.2 only) 2 者
    const pc1 = createLocalPeerConnection();
    const pc2 = createLocalPeerConnection();
    try {
      // Act: DataChannel を開いて接続する
      await connectWithMediaAndDataChannel(pc1, pc2);

      // Assert: DTLS 1.2 の ECDHE 曲線 (X25519) が IANA 名で報告される
      for (const pc of [pc1, pc2]) {
        expect(await handshakeStatsOf(pc)).toMatchObject({
          tlsVersion: "DTLS 1.2",
          warpTlsGroup: "x25519",
        });
      }
    } finally {
      await Promise.allSettled([pc1.close(), pc2.close()]);
    }
  }, 30_000);

  test.each([
    ["hybrid-required", "hybrid-preferred"],
    ["hybrid-preferred", "hybrid-required"],
  ] as const)(
    "%s (offerer) × %s (answerer) negotiates X25519MLKEM768",
    async (offerer, answerer) => {
      // Arrange: 片側が hybrid-required、もう片側が hybrid-preferred
      const { pc1, pc2, close } = createKeyExchangePeers(offerer, answerer);
      try {
        const { dc1, dc2 } = await connectWithMediaAndDataChannel(pc1, pc2);

        // Act: DataChannel でメッセージを送る
        const received = await roundTrip(dc1, dc2, "required");

        // Assert: hybrid グループで接続する
        expect(received).toBe("required");
        expect((await handshakeStatsOf(pc1)).warpTlsGroup).toBe(
          "X25519MLKEM768",
        );
        expect((await handshakeStatsOf(pc2)).warpTlsGroup).toBe(
          "X25519MLKEM768",
        );
      } finally {
        await close();
      }
    },
    30_000,
  );

  test.each([
    ["hybrid-required", "classic"],
    ["classic", "hybrid-required"],
  ] as const)(
    "hybrid-required fails against a classic peer instead of falling back (%s offerer × %s answerer)",
    async (offerer, answerer) => {
      // Arrange: hybrid-required と従来方式の組み合わせ
      const { pc1, pc2, close } = createKeyExchangePeers(offerer, answerer);
      try {
        // Act: DataChannel を作って交渉し、接続の失敗を待つ
        pc1.createDataChannel("dc");
        exchangeIceCandidates(pc1, pc2);
        await exchangeOfferAnswer(pc1, pc2);
        await Promise.all([
          waitForConnectionState(pc1, "failed", 10_000),
          waitForConnectionState(pc2, "failed", 10_000),
        ]);

        // Assert: どちらも X25519 に落とさず handshake_failure (alert 40) で失敗し、
        // DTLS transport も failed になる
        for (const pc of [pc1, pc2]) {
          expect(pc.dtlsTransports.map((t) => t.state)).toEqual(["failed"]);
          expect(pc.dtlsTransports[0].lastError?.message).toMatch(
            /handshake_failure|\(HandshakeFailure\)/,
          );
          expect((await transportStatsOf(pc)).warpTlsGroup).toBeUndefined();
        }
      } finally {
        await close();
      }
    },
    30_000,
  );

  test("SPED with a peer that advertises SPED sends the hybrid and X25519 shares in the first ClientHello and negotiates X25519MLKEM768 without a HelloRetryRequest", async () => {
    // Arrange: SPED + DTLS 1.3 + hybrid-preferred の 2 者 (offer / answer とも
    // a=ice-options に sped を載せる) と、SPED L1 flight の記録
    const flights = recordSpedL1Flights();
    const { pc1, pc2, close } = createKeyExchangePeers(
      "hybrid-preferred",
      "hybrid-preferred",
      { sped: true },
    );
    try {
      // Act: メディアと DataChannel を接続し、メッセージを往復させる
      const { dc1, dc2, track1, receivedBy2 } =
        await connectWithMediaAndDataChannel(pc1, pc2);
      const ping = await roundTrip(dc1, dc2, "sped-hybrid");
      const rtp = await sendRtpUntil(track1, "sped-media", receivedBy2);

      // Assert: SPED のまま（fallback せず）hybrid グループで接続し、
      // hybrid と X25519 の 2 share を持つ CH1 (message_seq 0) だけが
      // L1 (ICE Binding) で運ばれた（HelloRetryRequest の 1 往復がない）。
      // CH1 / SH はそれぞれ複数断片で、各 datagram は 1200 B 以下
      expect(ping).toBe("sped-hybrid");
      expect(rtp.toString()).toBe("sped-media");
      for (const pc of [pc1, pc2]) {
        const stats = await transportStatsOf(pc);
        expect({
          warpSpedState: stats.warpSpedState,
          warpTlsGroup: stats.warpTlsGroup,
        }).toEqual({ warpSpedState: "active", warpTlsGroup: "X25519MLKEM768" });
      }
      expect(flights.clientHelloSequences()).toEqual([0]);
      const hellos = flights.maxHelloFragments();
      expect(hellos.clientHello).toBeGreaterThan(1);
      expect(hellos.serverHello).toBeGreaterThan(1);
      expect(flights.maxDatagramBytes()).toBeLessThanOrEqual(1200);
    } finally {
      flights.stop();
      await close();
    }
  }, 30_000);

  test.each([
    ["UDP", "udp", "UdpTransport"],
    ["TCP", "tcp", "TcpTransport"],
    ["TLS", "tls", "TlsTransport"],
  ] as const)(
    "SPED peers on a relay-only path (TURN over %s) send the two-share first ClientHello directly through TURN in datagrams of at most 1200 bytes and negotiate X25519MLKEM768",
    async (_name, transport, transportClass) => {
      // Arrange: SPED + hybrid-preferred の 2 者を relay 候補だけ（ローカル TURN、
      // client ↔ TURN server を UDP / TCP / TLS）にし、TURN 経由で送る DTLS datagram を
      // 記録する（relay の pair は SPED を運ばない）
      const host = getHostAddresses(true, false)[0]!;
      const turn = await createLocalTurnServer(host, {
        tls: transport === "tls",
      });
      const [turnHost, turnPort] =
        transport === "tls" ? turn.tlsAddress! : turn.address!;
      const urls =
        transport === "udp"
          ? `turn:${turnHost}:${turnPort}`
          : transport === "tcp"
            ? `turn:${turnHost}:${turnPort}?transport=tcp`
            : `turns:${turnHost}:${turnPort}?transport=tcp`;
      const relayed = recordRelayedDtls();
      const { pc1, pc2, close } = createKeyExchangePeers(
        "hybrid-preferred",
        "hybrid-preferred",
        {
          sped: true,
          iceTransportPolicy: "relay",
          iceServers: [
            {
              urls,
              username: TURN_TEST_USERNAME,
              credential: TURN_TEST_PASSWORD,
            },
          ],
          turnTlsOptions: getLocalTurnClientTlsOptions(),
        },
      );
      try {
        // Act: DataChannel を接続し、メッセージを往復させる
        const { dc1, dc2 } = await connectWithMediaAndDataChannel(pc1, pc2);
        const ping = await roundTrip(dc1, dc2, "relay-hybrid");

        // Assert: relay の pair で、TURN server への指定どおりの transport を通り、
        // 2 share の CH1 (message_seq 0、複数断片) だけが TURN 経由で送られ
        // （HelloRetryRequest なし）、どの DTLS datagram も 1200 B 以下で、
        // X25519MLKEM768 で接続した
        expect(ping).toBe("relay-hybrid");
        for (const pc of [pc1, pc2]) {
          const connection = pc.iceTransports[0]!
            .connection as unknown as Connection;
          expect(connection.nominated?.localCandidate.type).toBe("relay");
          expect((await handshakeStatsOf(pc)).warpTlsGroup).toBe(
            "X25519MLKEM768",
          );
        }
        expect(relayed.turnTransports()).toEqual([transportClass]);
        expect(relayed.clientHelloSequences()).toEqual([0]);
        expect(relayed.clientHelloFragments()).toBeGreaterThan(1);
        expect(relayed.maxDatagramBytes()).toBeLessThanOrEqual(1200);
      } finally {
        relayed.stop();
        await close();
        await turn.close();
      }
    },
    30_000,
  );

  test("SPED carries the HelloRetryRequest and the fragmented hybrid ClientHello / ServerHello in ICE Binding when the remote description does not advertise SPED", async () => {
    // Arrange: SPED + DTLS 1.3 + hybrid-preferred の 2 者と SPED L1 flight の記録。
    // DTLS client (answerer の pc2) が受け取る offer から sped の ice-option だけを除く
    const flights = recordSpedL1Flights();
    const { pc1, pc2, close } = createKeyExchangePeers(
      "hybrid-preferred",
      "hybrid-preferred",
      { sped: true },
    );
    try {
      // Act: sped を除いた offer で交渉して接続する
      const { strippedOfferSdp } = await connectWithoutRemoteSpedOption(
        pc1,
        pc2,
      );

      // Assert: offer に sped がなく、SPED はそのまま使われた（ICE 内の検出）。
      // client は fallback に備えて X25519 の share だけの CH1 を送り、
      // HelloRetryRequest → hybrid の CH2 (message_seq 1) が L1 で運ばれて
      // X25519MLKEM768 で接続した。CH2 / SH はそれぞれ複数断片
      expect(strippedOfferSdp).not.toMatch(/^a=ice-options:.*\bsped\b/m);
      expect((await transportStatsOf(pc2)).dtlsRole).toBe("client");
      for (const pc of [pc1, pc2]) {
        const stats = await transportStatsOf(pc);
        expect({
          warpSpedState: stats.warpSpedState,
          warpTlsGroup: stats.warpTlsGroup,
        }).toEqual({ warpSpedState: "active", warpTlsGroup: "X25519MLKEM768" });
      }
      expect(flights.clientHelloSequences()).toEqual([0, 1]);
      const hellos = flights.maxHelloFragments();
      expect(hellos.clientHello).toBeGreaterThan(1);
      expect(hellos.serverHello).toBeGreaterThan(1);
      expect(flights.maxDatagramBytes()).toBeLessThanOrEqual(1200);
    } finally {
      flights.stop();
      await close();
    }
  }, 30_000);

  test.each([
    ["auto", [0, 1], 1],
    ["hybrid-and-x25519", [0], 2],
  ] as const)(
    "hybridKeyShares %s without SPED: the DTLS client sends ClientHellos with message_seq %j and negotiates X25519MLKEM768",
    async (hybridKeyShares, expectedSequences, expectedFragments) => {
      // Arrange: SPED なしの DTLS 1.3 + hybrid-preferred の 2 者。DTLS client (answerer の pc2) だけ hybridKeyShares を指定する
      const pc1 = createKeyExchangePeer("hybrid-preferred");
      const pc2 = createKeyExchangePeer("hybrid-preferred", {
        dtls: { hybridKeyShares },
      });
      try {
        // Act: 接続し、pc2 が送った ClientHello の message_seq を記録する
        const { clientHelloSequences, firstClientHelloFragments } =
          await connectRecordingClientHellos(pc1, pc2);

        // Assert: "auto" は X25519 だけの 1 datagram の CH1 → HelloRetryRequest → CH2、
        // "hybrid-and-x25519" は 2 share で 2 断片の CH1 だけ（HelloRetryRequest なし）。
        // どちらも SPED は使わず X25519MLKEM768 で接続する
        expect(clientHelloSequences).toEqual(expectedSequences);
        expect(firstClientHelloFragments).toBe(expectedFragments);
        expect((await transportStatsOf(pc2)).dtlsRole).toBe("client");
        for (const pc of [pc1, pc2]) {
          const stats = await transportStatsOf(pc);
          expect(stats.warpSpedState ?? "disabled").toBe("disabled");
          expect(stats.warpTlsGroup).toBe("X25519MLKEM768");
        }
      } finally {
        await Promise.allSettled([pc1.close(), pc2.close()]);
      }
    },
    30_000,
  );

  test("hybridKeyShares hybrid-and-x25519 × a classic DTLS server connects with X25519 from the second share without a HelloRetryRequest", async () => {
    // Arrange: classic の DTLS server (offerer の pc1) と、2 share の CH1 を送る hybrid-preferred の DTLS client (pc2)
    const pc1 = createKeyExchangePeer("classic");
    const pc2 = createKeyExchangePeer("hybrid-preferred", {
      dtls: { hybridKeyShares: "hybrid-and-x25519" },
    });
    try {
      // Act: 接続し、pc2 が送った ClientHello の message_seq を記録する
      const { clientHelloSequences, firstClientHelloFragments } =
        await connectRecordingClientHellos(pc1, pc2);

      // Assert: CH1 は 2 share（2 断片）で、server はその 2 つ目の share (X25519) を選び、
      // HelloRetryRequest なしで接続する
      expect(firstClientHelloFragments).toBe(2);
      expect(clientHelloSequences).toEqual([0]);
      for (const pc of [pc1, pc2]) {
        expect((await transportStatsOf(pc)).warpTlsGroup).toBe("x25519");
      }
    } finally {
      await Promise.allSettled([pc1.close(), pc2.close()]);
    }
  }, 30_000);

  describe("configuration", () => {
    test("keyExchange defaults to classic and reaches every DTLS transport", async () => {
      // Arrange: 既定と hybrid-preferred の PeerConnection
      const classic = createLocalPeerConnection({
        dtls: { protocolVersions: [DtlsVersion.V1_3] },
      });
      const hybrid = createKeyExchangePeer("hybrid-preferred");
      try {
        // Act: DataChannel の offer を適用して DTLS transport を作る
        for (const pc of [classic, hybrid]) {
          pc.createDataChannel("dc");
          await pc.setLocalDescription(await pc.createOffer());
        }

        // Assert: 既定は未指定（classic）のまま、指定値は DTLS transport の設定に入る
        expect(classic.getConfiguration().dtls.keyExchange).toBeUndefined();
        expect(classic.dtlsTransports[0].config.keyExchange).toBeUndefined();
        expect(hybrid.getConfiguration().dtls.keyExchange).toBe(
          "hybrid-preferred",
        );
        expect(hybrid.dtlsTransports[0].config.keyExchange).toBe(
          "hybrid-preferred",
        );
      } finally {
        await Promise.allSettled([classic.close(), hybrid.close()]);
      }
    });

    test.each(["quantum", "", 1, null])(
      "an invalid keyExchange (%s) throws a configuration TypeError",
      async (value) => {
        // Arrange: DTLS 1.3 の PeerConnection
        const pc = createKeyExchangePeer(undefined);
        try {
          const config = keyExchangePeerConfig(value as any);

          // Act / Assert: コンストラクタと setConfiguration が TypeError を同期的に投げ、設定は変わらない
          expect(() => createKeyExchangePeer(value as any)).toThrow(
            "dtls.keyExchange must be one of classic, hybrid-preferred, hybrid-required",
          );
          expect(() => pc.setConfiguration(config)).toThrow(TypeError);
          expect(pc.getConfiguration().dtls.keyExchange).toBeUndefined();
        } finally {
          await pc.close();
        }
      },
    );

    test.each([
      ["hybrid-preferred", undefined],
      ["hybrid-required", [DtlsVersion.V1_2]],
      ["hybrid-preferred", []],
    ] as const)(
      "a hybrid keyExchange without DTLS 1.3 throws from the constructor and setConfiguration (%s, protocolVersions %j)",
      async (keyExchange, protocolVersions) => {
        // Arrange: DTLS 1.2 のみの PeerConnection
        const pc = createLocalPeerConnection();
        const config = { dtls: { keyExchange, protocolVersions } };
        try {
          // Act / Assert: どちらも同期的に例外を投げ、設定は変わらない
          const message = `dtls.keyExchange "${keyExchange}" requires DTLS 1.3 in dtls.protocolVersions`;
          expect(() => createLocalPeerConnection(config)).toThrow(message);
          expect(() => pc.setConfiguration(config)).toThrow(message);
          expect(pc.getConfiguration().dtls.keyExchange).toBeUndefined();
        } finally {
          await pc.close();
        }
      },
    );

    test.each([
      [[DtlsVersion.V1_3, DtlsVersion.V1_2]],
      [[DtlsVersion.V1_2, DtlsVersion.V1_3]],
    ])(
      "hybrid-required with DTLS 1.2 in protocolVersions throws from the constructor and setConfiguration (%j)",
      async (protocolVersions) => {
        // Arrange: DTLS 1.2 を含む dual-stack の PeerConnection（required は 1.2 peer と ECDHE で繋がってしまう）
        const pc = createLocalPeerConnection();
        const config = {
          dtls: { keyExchange: "hybrid-required" as const, protocolVersions },
        };
        try {
          // Act / Assert: どちらも同期的に例外を投げ、設定は変わらない
          const message = /"hybrid-required" cannot be combined with DTLS 1.2/;
          expect(() => createLocalPeerConnection(config)).toThrow(message);
          expect(() => pc.setConfiguration(config)).toThrow(message);
          expect(pc.getConfiguration().dtls.keyExchange).toBeUndefined();
        } finally {
          await pc.close();
        }
      },
    );

    test("a dual-stack [1.3, 1.2] PeerConnection accepts a hybrid keyExchange", async () => {
      // Arrange / Act: DTLS 1.3 を含む dual-stack で hybrid を指定する
      const pc = createLocalPeerConnection({
        dtls: {
          protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
          keyExchange: "hybrid-preferred",
        },
      });
      try {
        // Assert: 設定がそのまま入る
        expect(pc.getConfiguration().dtls).toMatchObject({
          protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
          keyExchange: "hybrid-preferred",
        });
      } finally {
        await pc.close();
      }
    });

    test.each(["hybrid-preferred", "hybrid-required"] as const)(
      "a hybrid keyExchange on a runtime without ML-KEM-768 throws instead of downgrading (%s)",
      async (keyExchange) => {
        // Arrange: ML-KEM-768 がないランタイムを test seam で模擬した classic の PeerConnection
        const unsupported = () => false;
        const pc = createKeyExchangePeer("classic", {
          dtls: { isX25519MLKEM768Supported: unsupported },
        });
        try {
          const message = `dtls.keyExchange "${keyExchange}" requires ML-KEM-768 in node:crypto (Node.js 24.7+ with OpenSSL 3.5+)`;

          // Act / Assert: hybrid の指定はコンストラクタでも setConfiguration でも例外になり、classic のまま
          expect(() =>
            createKeyExchangePeer(keyExchange, {
              dtls: { isX25519MLKEM768Supported: unsupported },
            }),
          ).toThrow(message);
          expect(() => pc.setConfiguration({ dtls: { keyExchange } })).toThrow(
            message,
          );
          expect(pc.getConfiguration().dtls.keyExchange).toBe("classic");
        } finally {
          await pc.close();
        }
      },
    );

    test.each(["both", "", 1, null])(
      "an invalid hybridKeyShares (%s) throws a configuration TypeError",
      async (value) => {
        // Arrange: hybrid-preferred の PeerConnection
        const pc = createKeyExchangePeer("hybrid-preferred");
        try {
          const config = { dtls: { hybridKeyShares: value as any } };

          // Act / Assert: コンストラクタと setConfiguration が TypeError を同期的に投げ、設定は変わらない
          expect(() =>
            createKeyExchangePeer("hybrid-preferred", config),
          ).toThrow(
            "dtls.hybridKeyShares must be one of auto, hybrid-and-x25519",
          );
          expect(() => pc.setConfiguration(config)).toThrow(TypeError);
          expect(pc.getConfiguration().dtls.hybridKeyShares).toBeUndefined();
        } finally {
          await pc.close();
        }
      },
    );

    test.each(["classic", "hybrid-required", undefined] as const)(
      "hybridKeyShares other than auto without keyExchange hybrid-preferred throws from the constructor and setConfiguration (%s)",
      async (keyExchange) => {
        // Arrange: hybrid-preferred 以外の PeerConnection
        const pc = createKeyExchangePeer(keyExchange);
        const config = {
          dtls: { hybridKeyShares: "hybrid-and-x25519" as const },
        };
        try {
          // Act / Assert: どちらも同期的に例外を投げ、"auto" は受け付ける
          const message =
            'dtls.hybridKeyShares "hybrid-and-x25519" requires dtls.keyExchange "hybrid-preferred"';
          expect(() => createKeyExchangePeer(keyExchange, config)).toThrow(
            message,
          );
          expect(() => pc.setConfiguration(config)).toThrow(message);
          expect(pc.getConfiguration().dtls.hybridKeyShares).toBeUndefined();
          expect(() =>
            pc.setConfiguration({ dtls: { hybridKeyShares: "auto" } }),
          ).not.toThrow();
        } finally {
          await pc.close();
        }
      },
    );

    test("hybridKeyShares cannot be changed after a DTLS transport is created", async () => {
      // Arrange: hybridKeyShares 未指定の hybrid-preferred で offer を適用して DTLS transport を作った PeerConnection
      const pc = createKeyExchangePeer("hybrid-preferred");
      try {
        pc.createDataChannel("dc");
        await pc.setLocalDescription(await pc.createOffer());
        expect(pc.dtlsTransports.length).toBeGreaterThan(0);

        // Act: 実効値が同じ "auto" と、異なる "hybrid-and-x25519" で setConfiguration する
        const same = () =>
          pc.setConfiguration({ dtls: { hybridKeyShares: "auto" } });
        const changed = () =>
          pc.setConfiguration({
            dtls: { hybridKeyShares: "hybrid-and-x25519" },
          });

        // Assert: 実効値が同じなら許され、変更は例外になり設定は保たれる
        expect(same).not.toThrow();
        expect(changed).toThrow(
          "dtls.hybridKeyShares cannot be changed after a DTLS transport is created",
        );
        expect(pc.getConfiguration().dtls.hybridKeyShares ?? "auto").toBe(
          "auto",
        );
      } finally {
        await pc.close();
      }
    });

    test("keyExchange cannot be changed after a DTLS transport is created", async () => {
      // Arrange: keyExchange 未指定のまま offer を適用して DTLS transport を作った PeerConnection
      const pc = createKeyExchangePeer(undefined);
      try {
        pc.createDataChannel("dc");
        await pc.setLocalDescription(await pc.createOffer());
        expect(pc.dtlsTransports.length).toBeGreaterThan(0);

        // Act: 実効値が同じ "classic" と、異なる hybrid で setConfiguration する
        const same = () =>
          pc.setConfiguration({ dtls: { keyExchange: "classic" } });
        const changed = () =>
          pc.setConfiguration({ dtls: { keyExchange: "hybrid-preferred" } });

        // Assert: 実効値が同じなら許され、変更は例外になり設定は保たれる
        expect(same).not.toThrow();
        expect(changed).toThrow(
          "dtls.keyExchange cannot be changed after a DTLS transport is created",
        );
        expect(pc.getConfiguration().dtls.keyExchange).toBe("classic");
      } finally {
        await pc.close();
      }
    });
  });
});
