import { describe, expect, test } from "vitest";

import { DtlsClient, DtlsServer, DtlsVersion } from "../../src";
import { SessionType } from "../../src/cipher/suites/abstract";
import {
  createServerKeyShare,
  deriveClientSharedSecret,
} from "../../src/cipher/tls13/keyExchange";
import { Dtls13Connection } from "../../src/engine/v1_3/connection";
import { MAX_FRAGMENT_RANGES_PER_MESSAGE } from "../../src/engine/v1_3/types";
import {
  createDtlsClientInternal,
  createDtlsServerInternal,
} from "../../src/internal";
import { certPem, keyPem } from "../fixture";
import {
  CLIENT_HELLO,
  clientHelloGroups,
  createUdpPair,
  dtls13Options,
  epoch0FragmentCount,
  epoch0Messages,
  epoch0RecordNumberConflicts,
  groupModes,
  P256,
  SERVER_HELLO,
  serverHelloKeyShare,
  X25519,
  X25519MLKEM768,
} from "../hybrid13";
import {
  connectDtlsPair,
  createDtlsPair,
  createReplayWindowImpairment,
  observeDtlsPair,
  seededLoss,
  sentRecordNumbers,
  waitUntil,
} from "../utils";

type Pair = ReturnType<typeof createDtlsPair>;

/** Connect, exchange one message each way, and return the negotiated groups. */
async function connectAndEcho(pair: Pair) {
  const seen = observeDtlsPair(pair);
  await connectDtlsPair(pair);
  await pair.client.send(Buffer.from("ping"));
  await waitUntil(() => seen.serverData.length > 0);
  await pair.server.send(Buffer.from("pong"));
  await waitUntil(() => seen.clientData.length > 0);
  return {
    seen,
    client: pair.client.negotiatedGroup,
    server: pair.server.negotiatedGroup,
  };
}

/** Start a handshake that must fail; wait for both sides' errors. */
async function failHandshake(pair: { client: DtlsClient; server: DtlsServer }) {
  const seen = {
    connected: false,
    clientErrors: [] as Error[],
    serverErrors: [] as Error[],
  };
  pair.client.onConnect.subscribe(() => {
    seen.connected = true;
  });
  pair.server.onConnect.subscribe(() => {
    seen.connected = true;
  });
  pair.client.onError.subscribe((e) => seen.clientErrors.push(e));
  pair.server.onError.subscribe((e) => seen.serverErrors.push(e));
  void pair.client.connect().catch(() => {});
  await waitUntil(
    () => seen.clientErrors.length > 0 && seen.serverErrors.length > 0,
    5_000,
  );
  return seen;
}

/** ServerHello / HelloRetryRequest bodies the server sent, in order. */
const serverHellos = (pair: Pair) =>
  epoch0Messages(pair.serverTransport.sent, SERVER_HELLO);
/** ClientHello bodies the client sent (first CH, CH after HRR), in order. */
const clientHellos = (pair: Pair) =>
  epoch0Messages(pair.clientTransport.sent, CLIENT_HELLO);

async function closePair(pair: { client: DtlsClient; server: DtlsServer }) {
  await pair.client.close().catch(() => {});
  await pair.server.close().catch(() => {});
}

describe("e2e/self13 hybrid key exchange (X25519MLKEM768) negotiation", () => {
  test("both hybrid preferred: X25519MLKEM768 is negotiated and application data round-trips", async () => {
    // Arrange: 双方 hybrid 優先
    const pair = createDtlsPair({
      client: dtls13Options(groupModes.hybridPreferred),
      server: dtls13Options(groupModes.hybridPreferred),
    });
    try {
      // Act: 接続してデータを往復させる
      const result = await connectAndEcho(pair);

      // Assert: 両端で 0x11ec が交渉され、データが往復する
      expect(result.client).toBe(X25519MLKEM768);
      expect(result.server).toBe(X25519MLKEM768);
      expect(result.seen.serverData[0].toString()).toBe("ping");
      expect(result.seen.clientData[0].toString()).toBe("pong");
      // Assert: CH は hybrid(1216 B) + X25519(32 B) の 2 share、HRR はなく SH は 1120 B
      const [ch, ...moreCh] = clientHellos(pair);
      expect(moreCh).toEqual([]);
      expect(clientHelloGroups(ch).keyShares).toEqual([
        { group: X25519MLKEM768, length: 1216 },
        { group: X25519, length: 32 },
      ]);
      expect(clientHelloGroups(ch).supportedGroups).toEqual(
        groupModes.hybridPreferred,
      );
      const [sh] = serverHellos(pair);
      expect(serverHelloKeyShare(sh)?.serverShare?.group).toBe(X25519MLKEM768);
      expect(serverHelloKeyShare(sh)?.serverShare?.keyExchange.length).toBe(
        1120,
      );
      // Assert: 既定 MTU 1200 で CH は 2 断片以上に分割される
      expect(
        epoch0FragmentCount(pair.clientTransport.sent, CLIENT_HELLO),
      ).toBeGreaterThanOrEqual(2);
    } finally {
      await closePair(pair);
    }
  });

  test("client hybrid preferred × classic server: X25519 share from the first ClientHello, no HRR", async () => {
    // Arrange: client は hybrid 優先、server は従来グループのみ
    const pair = createDtlsPair({
      client: dtls13Options(groupModes.hybridPreferred),
      server: dtls13Options(groupModes.classic),
    });
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: X25519 で成立し、ClientHello は 1 回だけ（HRR 往復なし）
      expect(result.client).toBe(X25519);
      expect(result.server).toBe(X25519);
      expect(clientHellos(pair)).toHaveLength(1);
      expect(serverHellos(pair)).toHaveLength(1);
    } finally {
      await closePair(pair);
    }
  });

  test("client hybrid + P-256 × P-256-only server: group HRR to P-256 after the two-share ClientHello", async () => {
    // Arrange: client は hybrid / X25519 の share、server は P-256 のみ
    const pair = createDtlsPair({
      client: dtls13Options(groupModes.hybridPreferred),
      server: dtls13Options([P256]),
    });
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: HRR(selected_group=P-256) → CH2 は P-256 の 1 share だけで成立する
      expect(result.client).toBe(P256);
      const [hrr] = serverHellos(pair);
      expect(serverHelloKeyShare(hrr)?.selectedGroup).toBe(P256);
      const [, ch2] = clientHellos(pair);
      expect(clientHelloGroups(ch2).keyShares).toEqual([
        { group: P256, length: 65 },
      ]);
    } finally {
      await closePair(pair);
    }
  });

  test("client with a lone hybrid share × classic server: group HRR to X25519", async () => {
    // Arrange: hybrid 1 share だけを送る client（engine の初期 share を hybrid のみにする）と従来 server
    const pair = createDtlsPair({
      client: dtls13Options(groupModes.hybridPreferred),
      server: dtls13Options(groupModes.classic),
    });
    const engine = new Dtls13Connection(
      {
        transport: pair.clientTransport,
        cert: certPem,
        key: keyPem,
        groups: [...groupModes.hybridPreferred],
        addressValidation: "none",
      },
      SessionType.CLIENT,
    );
    engine.initialKeyShareGroups = [X25519MLKEM768];
    const connected = engine.onConnect.asPromise();
    try {
      // Act: engine から接続する
      await engine.connect();
      await connected;

      // Assert: HRR(selected_group=X25519) → X25519 で成立する
      expect(engine.negotiatedGroup).toBe(X25519);
      const [hrr] = serverHellos(pair);
      expect(serverHelloKeyShare(hrr)?.selectedGroup).toBe(X25519);
      const [ch1, ch2] = clientHellos(pair);
      expect(clientHelloGroups(ch1).keyShares).toEqual([
        { group: X25519MLKEM768, length: 1216 },
      ]);
      expect(clientHelloGroups(ch2).keyShares).toEqual([
        { group: X25519, length: 32 },
      ]);
    } finally {
      engine.close();
      await closePair(pair);
    }
  });

  test("client hybrid required × classic server fails with handshake_failure", async () => {
    // Arrange: client は hybrid 必須、server は従来グループのみ
    const pair = await createUdpPair({
      client: dtls13Options(groupModes.hybridRequired),
      server: dtls13Options(groupModes.classic),
    });
    try {
      // Act: 接続を試みる
      const seen = await failHandshake(pair);

      // Assert: 従来方式に黙って落ちず、handshake_failure で両端が失敗する
      expect(seen.connected).toBe(false);
      expect(seen.clientErrors.map((e) => e.message)).toContain(
        "fatal alert 40 (HandshakeFailure)",
      );
      expect(seen.serverErrors.map((e) => e.message).join("\n")).toMatch(
        /handshake_failure: no overlapping named groups/,
      );
      expect(pair.client.negotiatedGroup).toBeUndefined();
    } finally {
      await closePair(pair);
    }
  }, 15_000);

  test("server hybrid required × classic client fails with handshake_failure", async () => {
    // Arrange: server は hybrid 必須、client は従来グループのみ
    const pair = await createUdpPair({
      client: dtls13Options(groupModes.classic),
      server: dtls13Options(groupModes.hybridRequired),
    });
    try {
      // Act: 接続を試みる
      const seen = await failHandshake(pair);

      // Assert: 接続は成立せず handshake_failure で失敗する
      expect(seen.connected).toBe(false);
      expect(seen.clientErrors.map((e) => e.message)).toContain(
        "fatal alert 40 (HandshakeFailure)",
      );
      expect(seen.serverErrors.map((e) => e.message).join("\n")).toMatch(
        /handshake_failure/,
      );
    } finally {
      await closePair(pair);
    }
  }, 15_000);

  test("classic client × server hybrid preferred: X25519 as before, ClientHello unchanged", async () => {
    // Arrange: client は既定（namedGroups 未指定）、server は hybrid 優先
    const pair = createDtlsPair({
      client: dtls13Options(undefined),
      server: dtls13Options(groupModes.hybridPreferred),
    });
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: X25519 で HRR なし。client の CH に hybrid は現れない
      expect(result.client).toBe(X25519);
      expect(result.server).toBe(X25519);
      const [ch, ...more] = clientHellos(pair);
      expect(more).toEqual([]);
      expect(clientHelloGroups(ch)).toEqual({
        keyShares: [{ group: X25519, length: 32 }],
        supportedGroups: [X25519, P256],
      });
    } finally {
      await closePair(pair);
    }
  });

  test("server hybrid preferred × client with X25519 share only and hybrid in supported_groups: HRR for X25519MLKEM768", async () => {
    // Arrange: client は X25519 を先頭に hybrid も supported_groups に載せる（share は X25519 だけ）
    const pair = createDtlsPair({
      client: dtls13Options([X25519, X25519MLKEM768]),
      server: dtls13Options(groupModes.hybridPreferred),
    });
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: server 優先順位で hybrid を選び HRR で要求する（ダウングレードしない）
      expect(result.client).toBe(X25519MLKEM768);
      expect(result.server).toBe(X25519MLKEM768);
      const [hrr] = serverHellos(pair);
      expect(serverHelloKeyShare(hrr)?.selectedGroup).toBe(X25519MLKEM768);
      const [ch1, ch2] = clientHellos(pair);
      expect(clientHelloGroups(ch1).keyShares).toEqual([
        { group: X25519, length: 32 },
      ]);
      expect(clientHelloGroups(ch2).keyShares).toEqual([
        { group: X25519MLKEM768, length: 1216 },
      ]);
    } finally {
      await closePair(pair);
    }
  });

  test("server [X25519, hybrid] × client whose only share (P-256) is unacceptable: the HRR asks for X25519, the server's first choice", async () => {
    // Arrange: client の share は P-256 だけ（server は非対応）で、X25519 と hybrid は supported_groups のみ
    const pair = createDtlsPair({
      client: dtls13Options([P256, X25519, X25519MLKEM768]),
      server: dtls13Options([X25519, X25519MLKEM768]),
    });
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: HRR のアップグレードは server が上位に置く X25519 を無視せず、X25519 を要求する
      const [hrr] = serverHellos(pair);
      expect(serverHelloKeyShare(hrr)?.selectedGroup).toBe(X25519);
      expect(result.client).toBe(X25519);
      expect(result.server).toBe(X25519);
    } finally {
      await closePair(pair);
    }
  });

  test("server classic preference over shares: X25519 picked from hybrid + X25519 shares when the server ranks X25519 first", async () => {
    // Arrange: client は hybrid 優先、server は X25519 を hybrid より上位にする
    const pair = createDtlsPair({
      client: dtls13Options(groupModes.hybridPreferred),
      server: dtls13Options([X25519, X25519MLKEM768]),
    });
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: client の share 順ではなく server の優先順位で X25519 を選ぶ
      expect(result.server).toBe(X25519);
      expect(serverHellos(pair)).toHaveLength(1);
    } finally {
      await closePair(pair);
    }
  });

  test.each([
    [
      "client X25519 share, server P-256 first",
      [X25519, P256],
      [P256, X25519],
      X25519,
    ],
    [
      "client P-256 share, server X25519 first",
      [P256, X25519],
      [X25519, P256],
      P256,
    ],
  ] as const)(
    "classic groups keep the group of the client's share (%s)",
    async (_name, client, server, expected) => {
      // Arrange: 従来グループ同士で優先順位が食い違う組み合わせ
      const pair = createDtlsPair({
        client: dtls13Options(client),
        server: dtls13Options(server),
      });
      try {
        // Act: 接続する
        const result = await connectAndEcho(pair);

        // Assert: 従来どおり client が share を送ったグループで HRR なしに成立する
        expect(result.server).toBe(expected);
        expect(serverHellos(pair)).toHaveLength(1);
      } finally {
        await closePair(pair);
      }
    },
  );
});

describe("e2e/self13 hybrid key exchange: cookie HRR, fragmentation and impairment", () => {
  test("dtls-cookie: fragmented CH1 → cookie HRR → fragmented CH2 negotiates X25519MLKEM768", async () => {
    // Arrange: server は dtls-cookie で送信元を検証する
    const pair = createDtlsPair({
      client: dtls13Options(groupModes.hybridPreferred, {
        addressValidation: "dtls-cookie",
      }),
      server: dtls13Options(groupModes.hybridPreferred, {
        addressValidation: "dtls-cookie",
      }),
    });
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: cookie だけの HRR（group 変更なし）の後、同じ 2 share の CH2 で hybrid が成立する
      expect(result.server).toBe(X25519MLKEM768);
      const [hrr] = serverHellos(pair);
      expect(serverHelloKeyShare(hrr)).toBeUndefined();
      const [ch1, ch2] = clientHellos(pair);
      expect(clientHelloGroups(ch1).keyShares.map((s) => s.group)).toEqual([
        X25519MLKEM768,
        X25519,
      ]);
      expect(clientHelloGroups(ch2).keyShares.map((s) => s.group)).toEqual([
        X25519MLKEM768,
        X25519,
      ]);
      // Assert: CH1 / CH2 ともに断片化されている（2 通 × 2 断片以上）
      expect(
        epoch0FragmentCount(pair.clientTransport.sent, CLIENT_HELLO),
      ).toBeGreaterThanOrEqual(4);
    } finally {
      await closePair(pair);
    }
  });

  test("dtls-cookie + hybrid upgrade: one HRR carries cookie and selected_group 0x11ec, CH2 has a single 1216 B share", async () => {
    // Arrange: client は X25519 share のみ（hybrid は supported_groups）、server は hybrid 優先 + cookie
    const pair = createDtlsPair({
      client: dtls13Options([X25519, X25519MLKEM768], {
        addressValidation: "dtls-cookie",
      }),
      server: dtls13Options(groupModes.hybridPreferred, {
        addressValidation: "dtls-cookie",
      }),
    });
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: HRR は 1 回で cookie と selected_group=0x11ec を同時に運ぶ
      expect(result.server).toBe(X25519MLKEM768);
      const hellos = serverHellos(pair);
      expect(hellos).toHaveLength(2); // HRR + ServerHello
      expect(serverHelloKeyShare(hellos[0])?.selectedGroup).toBe(
        X25519MLKEM768,
      );
      const [, ch2] = clientHellos(pair);
      expect(clientHelloGroups(ch2).keyShares).toEqual([
        { group: X25519MLKEM768, length: 1216 },
      ]);
    } finally {
      await closePair(pair);
    }
  });

  test.each([290, 1340])(
    "dtls-cookie: a fragmented ClientHello whose last datagram is small still gets its HRR (mtu %i)",
    async (mtu) => {
      // Arrange: CH の最後の断片が小さくなる MTU（最後の datagram だけでは HRR の 3 倍予算に足りない）
      const pair = createDtlsPair({
        client: dtls13Options(groupModes.hybridPreferred, {
          addressValidation: "dtls-cookie",
          mtu,
        }),
        server: dtls13Options(groupModes.hybridPreferred, {
          addressValidation: "dtls-cookie",
          mtu,
        }),
      });
      try {
        // Act: 接続する
        const result = await connectAndEcho(pair);

        // Assert: CH の全断片を予算に数えるので HRR が送られ、hybrid で成立する
        expect(result.server).toBe(X25519MLKEM768);
        expect(
          epoch0FragmentCount(pair.clientTransport.sent, CLIENT_HELLO),
        ).toBeGreaterThanOrEqual(4);
      } finally {
        await closePair(pair);
      }
    },
  );

  test.each([
    ["mtu 1200, reversed order", 1200, "reverse"],
    ["mtu 400, reversed order", 400, "reverse"],
    ["mtu 400, every datagram duplicated", 400, "duplicate"],
    ["mtu 200, seeded 20% loss", 200, "loss"],
  ] as const)(
    "fragmented hybrid ClientHello / ServerHello survive impairment (%s)",
    async (_name, mtu, mode) => {
      // Arrange: 両方向に順序逆転・重複・損失を入れる
      const pair = createDtlsPair({
        client: dtls13Options(groupModes.hybridPreferred, { mtu }),
        server: dtls13Options(groupModes.hybridPreferred, { mtu }),
      });
      for (const [transport, seed] of [
        [pair.clientTransport, 7],
        [pair.serverTransport, 11],
      ] as const) {
        if (mode === "reverse") {
          transport.impair = (data) => [data];
          transport.reverseOrder = true;
        } else if (mode === "duplicate") {
          transport.impair = (data) => [data, Buffer.from(data)];
        } else {
          const lose = seededLoss(0.2, seed);
          transport.impair = (data) => (lose() ? [] : [data]);
        }
      }
      try {
        // Act: 接続してデータを往復させる
        const result = await connectAndEcho(pair);

        // Assert: hybrid のまま成立し、CH / SH はともに複数断片（上限内）
        expect(result.client).toBe(X25519MLKEM768);
        expect(result.server).toBe(X25519MLKEM768);
        const chFragments = epoch0FragmentCount(
          pair.clientTransport.sent,
          CLIENT_HELLO,
        );
        expect(chFragments).toBeGreaterThanOrEqual(2);
        expect(Math.ceil(1600 / (mtu - 25))).toBeLessThanOrEqual(
          MAX_FRAGMENT_RANGES_PER_MESSAGE,
        );
        expect(
          epoch0FragmentCount(pair.serverTransport.sent, SERVER_HELLO),
        ).toBeGreaterThanOrEqual(mtu < 1200 ? 2 : 1);
        // Assert: client / server ともに epoch-0 のレコード番号を別の内容に再利用しない
        expect(epoch0RecordNumberConflicts(pair.clientTransport.sent)).toEqual(
          [],
        );
        expect(epoch0RecordNumberConflicts(pair.serverTransport.sent)).toEqual(
          [],
        );
      } finally {
        await closePair(pair);
      }
    },
    30_000,
  );

  test("losing one ClientHello fragment once: the client retransmits and completes with X25519MLKEM768", async () => {
    // Arrange: client の最初の送信の 2 番目の datagram（CH の後半断片）を 1 回だけ落とす
    const pair = createDtlsPair({
      client: dtls13Options(groupModes.hybridPreferred),
      server: dtls13Options(groupModes.hybridPreferred),
    });
    pair.clientTransport.impair = (data, index) => (index === 1 ? [] : [data]);
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: 再送で成立し、CH 断片の送信数は初回より多い
      expect(result.server).toBe(X25519MLKEM768);
      expect(
        epoch0FragmentCount(pair.clientTransport.sent, CLIENT_HELLO),
      ).toBeGreaterThan(2);
      expect(clientHellos(pair)).toHaveLength(1);
    } finally {
      await closePair(pair);
    }
  }, 20_000);

  test("anti-amplification: before cookie validation the server answers a fragmented hybrid CH with at most 3× its bytes", async () => {
    // Arrange: dtls-cookie の server と hybrid 優先 client。server 応答は client に届けない
    const pair = createDtlsPair({
      client: dtls13Options(groupModes.hybridPreferred, {
        addressValidation: "dtls-cookie",
      }),
      server: dtls13Options(groupModes.hybridPreferred, {
        addressValidation: "dtls-cookie",
      }),
    });
    pair.serverTransport.impair = () => [];
    try {
      // Act: client が CH を（再送を含めて）送る間、server の送信量を測る
      void pair.client.connect().catch(() => {});
      await waitUntil(() => pair.clientTransport.sent.length >= 4, 10_000);
      const rx = pair.clientTransport.sent.reduce((n, d) => n + d.length, 0);
      const tx = pair.serverTransport.sent.reduce((n, d) => n + d.length, 0);

      // Assert: 3 倍上限を超えず、HRR 以外（SH = ML-KEM encapsulate の結果）は送らない
      expect(tx).toBeGreaterThan(0);
      expect(tx).toBeLessThanOrEqual(3 * rx);
      expect(
        serverHellos(pair).every(
          (sh) => serverHelloKeyShare(sh)?.serverShare === undefined,
        ),
      ).toBe(true);
    } finally {
      await closePair(pair);
    }
  }, 20_000);
});

describe("e2e/self13 hybrid key exchange: dual-stack and configuration", () => {
  test("dual-stack client [1.3, 1.2] hybrid preferred × 1.3 server: X25519MLKEM768", async () => {
    // Arrange: dual-stack client と hybrid 優先の 1.3 server
    const pair = createDtlsPair({
      client: dtls13Options(groupModes.hybridPreferred, {
        protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
      }),
      server: dtls13Options(groupModes.hybridPreferred),
    });
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: DTLS 1.3 + hybrid で成立する
      expect(pair.client.isDtls13).toBe(true);
      expect(result.client).toBe(X25519MLKEM768);
    } finally {
      await closePair(pair);
    }
  });

  test("the dual-stack ClientHello carries X25519MLKEM768 in supported_groups / key_share, a 1.2-only one never does, and a 1.2-only server picks X25519", async () => {
    // Arrange: dual-stack の hybrid 優先 client と 1.2 のみの client（どちらも 1.2 のみの server へ）
    const dual = createDtlsPair({
      client: {
        protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
        namedGroups: groupModes.hybridPreferred,
      },
      server: {},
    });
    const only12 = createDtlsPair({
      client: { protocolVersions: [DtlsVersion.V1_2] },
      server: {},
    });
    try {
      // Act: 両方を接続する
      const dualResult = await connectAndEcho(dual);
      await connectAndEcho(only12);

      // Assert: dual CH は 1.3 の key_share のために hybrid を supported_groups と key_share に載せる
      // 1.2 server の HelloVerifyRequest 後の再送で同じ seq の本文が混ざらないよう、最初の CH の datagram だけを見る
      const [dualCh] = epoch0Messages(
        dual.clientTransport.sent.slice(0, 2),
        CLIENT_HELLO,
      );
      expect(clientHelloGroups(dualCh).supportedGroups).toContain(
        X25519MLKEM768,
      );
      expect(clientHelloGroups(dualCh).keyShares.map((k) => k.group)).toEqual([
        X25519MLKEM768,
        X25519,
      ]);
      // Assert: 1.2 のみの CH には現れず、dual でも 1.2 server は X25519 を選ぶ
      const [only12Ch] = epoch0Messages(
        only12.clientTransport.sent.slice(0, 1),
        CLIENT_HELLO,
      );
      expect(clientHelloGroups(only12Ch).supportedGroups).not.toContain(
        X25519MLKEM768,
      );
      expect(dualResult.client).toBe(X25519);
      expect(dualResult.server).toBe(X25519);
    } finally {
      await closePair(dual);
      await closePair(only12);
    }
  }, 20_000);

  test("dual-stack client hybrid preferred × 1.2-only server with mtu=60 falls back to ECDHE and never reuses an epoch-0 record number", async () => {
    // Arrange: mtu=60 で hybrid CH が大量の断片になる dual-stack client と 1.2 のみの server
    const pair = createDtlsPair({
      client: {
        mtu: 60,
        protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
        namedGroups: groupModes.hybridPreferred,
      },
      server: { mtu: 60 },
    });
    const window = createReplayWindowImpairment();
    pair.clientTransport.impair = window.impair;
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: DTLS 1.2 の ECDHE（X25519）で成立し、hybrid は 1.2 の鍵交換に使われない
      expect(pair.client.isDtls13).toBe(false);
      expect(result.client).toBe(X25519);
      expect(result.server).toBe(X25519);
      // Assert: client のレコード番号は重複せず、replay window は何も捨てない
      const numbers = sentRecordNumbers(pair.clientTransport.sent);
      expect(numbers.length - new Set(numbers).size).toBe(0);
      expect(window.discarded).toEqual([]);
    } finally {
      await closePair(pair);
    }
  }, 20_000);

  test("dual resume material carries the ML-KEM key so a fresh engine finishes the hybrid key exchange", async () => {
    // Arrange: hybrid 優先の dual client engine が CH-A を送り、その素材を書き出す
    const pair = createDtlsPair();
    pair.clientTransport.impair = () => [];
    const options = {
      transport: pair.clientTransport,
      cert: certPem,
      key: keyPem,
      groups: [...groupModes.hybridPreferred],
      addressValidation: "none" as const,
      offeredProtocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
    };
    const sender = new Dtls13Connection(options, SessionType.CLIENT);
    const resumed = new Dtls13Connection(options, SessionType.CLIENT);
    try {
      void sender.connect().catch(() => {});
      await waitUntil(() => sender.firstClientHelloBody !== undefined);
      const material = sender.exportDualResumeClientHello()!;

      // Act: 新しい engine に引き継ぎ、CH-A の hybrid share に対する server 応答を処理する
      resumed.primeFromSentClientHello(material);
      const offered = clientHelloGroups(material.clientHelloBody).keyShares;
      const [hybridShare] = resumed.clientKeyShares;
      const server = createServerKeyShare(
        X25519MLKEM768,
        hybridShare.keyExchange,
      );
      const secret = deriveClientSharedSecret(hybridShare, server.keyExchange);

      // Assert: 送信済み CH と同じ 2 share を持ち、ML-KEM 秘密鍵で同じ共有秘密になる
      expect(offered).toEqual([
        { group: X25519MLKEM768, length: 1216 },
        { group: X25519, length: 32 },
      ]);
      expect(resumed.clientKeyShares.map((s) => s.group)).toEqual([
        X25519MLKEM768,
        X25519,
      ]);
      expect(resumed.initialKeyShareGroups).toEqual([X25519MLKEM768, X25519]);
      expect(secret.equals(server.sharedSecret)).toBe(true);
    } finally {
      sender.close();
      resumed.close();
      await closePair(pair);
    }
  });

  test("DTLS 1.2 ClientHello never advertises X25519MLKEM768", async () => {
    // Arrange: DTLS 1.2 のみの client（既定）
    const pair = createDtlsPair();
    try {
      // Act: 接続する
      const result = await connectAndEcho(pair);

      // Assert: 1.2 の supported_elliptic_curves は従来どおり [X25519, P-256]
      const [ch] = clientHellos(pair);
      expect(clientHelloGroups(ch).supportedGroups).toEqual([X25519, P256]);
      expect(clientHelloGroups(ch).keyShares).toEqual([]);
      expect(result.client).toBe(X25519);
    } finally {
      await closePair(pair);
    }
  });

  test.each([
    ["DtlsClient", createDtlsClientInternal],
    ["DtlsServer", createDtlsServerInternal],
  ] as const)(
    "X25519MLKEM768 on a runtime without ML-KEM throws in the DtlsClient / DtlsServer constructor (%s)",
    (_name, create) => {
      // Arrange: ML-KEM 非対応ランタイムを模擬する検出関数
      const { clientTransport } = createDtlsPair();
      const options = {
        transport: clientTransport,
        cert: certPem,
        key: keyPem,
        protocolVersions: [DtlsVersion.V1_3],
        isX25519MLKEM768Supported: () => false,
      };

      // Act / Assert: hybrid を指定すると構築時に明示エラー、従来グループだけなら構築できる
      expect(() =>
        create({ ...options, namedGroups: groupModes.hybridPreferred }),
      ).toThrow(/X25519MLKEM768 \(0x11ec\) needs ML-KEM-768/);
      expect(() =>
        create({ ...options, namedGroups: groupModes.classic }),
      ).not.toThrow();
    },
  );

  test("X25519MLKEM768 without DTLS 1.3 in protocolVersions throws in the constructor", () => {
    // Arrange: DTLS 1.2 のみの構成
    const { clientTransport } = createDtlsPair();

    // Act / Assert: 1.2 では使えない hybrid の指定は構築時エラー
    expect(
      () =>
        new DtlsClient({
          transport: clientTransport,
          protocolVersions: [DtlsVersion.V1_2],
          namedGroups: groupModes.hybridPreferred,
        }),
    ).toThrow(/X25519MLKEM768 is DTLS 1.3 only/);
    expect(
      () =>
        new DtlsServer({
          transport: clientTransport,
          cert: certPem,
          key: keyPem,
          namedGroups: groupModes.hybridRequired,
        }),
    ).toThrow(/X25519MLKEM768 is DTLS 1.3 only/);
  });

  test.each([
    ["DtlsClient", createDtlsClientInternal],
    ["DtlsServer", createDtlsServerInternal],
  ] as const)(
    "a hybrid-only namedGroups with DTLS 1.2 in protocolVersions throws, so required never downgrades to ECDHE (%s)",
    (_name, create) => {
      // Arrange: dual-stack の protocolVersions
      const { clientTransport } = createDtlsPair();
      const options = {
        transport: clientTransport,
        cert: certPem,
        key: keyPem,
        protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
      };

      // Act / Assert: required（hybrid のみ）は構築時エラー、preferred は構築できる
      expect(() =>
        create({ ...options, namedGroups: groupModes.hybridRequired }),
      ).toThrow(/hybrid-only list .* cannot be combined with DtlsVersion.V1_2/);
      expect(() =>
        create({ ...options, namedGroups: groupModes.hybridPreferred }),
      ).not.toThrow();
      expect(() =>
        create({
          ...options,
          protocolVersions: [DtlsVersion.V1_3],
          namedGroups: groupModes.hybridRequired,
        }),
      ).not.toThrow();
    },
  );

  test("the handshake keeps no key_share secret after the key exchange", async () => {
    // Arrange: 双方 hybrid 優先
    const pair = createDtlsPair({
      client: dtls13Options(groupModes.hybridPreferred),
      server: dtls13Options(groupModes.hybridPreferred),
    });
    try {
      // Act: 接続する
      await connectAndEcho(pair);

      // Assert: client engine は ECDHE / ML-KEM の秘密鍵を保持していない
      const engine = (pair.client as unknown as { engine13: Dtls13Connection })
        .engine13;
      expect(engine.clientKeyShares).toEqual([]);
      expect(engine.negotiatedGroup).toBe(X25519MLKEM768);
    } finally {
      await closePair(pair);
    }
  });
});
