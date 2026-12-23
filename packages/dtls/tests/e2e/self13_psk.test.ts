import { describe, expect, test, vi } from "vitest";

import { DtlsVersion } from "../../src";
import { OfferedPsks } from "../../src/handshake/extensions/preSharedKey";
import { SignatureAlgorithms } from "../../src/handshake/extensions/signatureAlgorithms";
import { ClientHello } from "../../src/handshake/message/client/hello";
import { ServerHello } from "../../src/handshake/message/server/hello";
import {
  createDtlsClientInternal,
  createDtlsServerInternal,
} from "../../src/internal";
import {
  CLIENT_HELLO,
  epoch0Messages,
  groupModes,
  SERVER_HELLO,
} from "../hybrid13";
import {
  classicOptions,
  closePair,
  createPqAuthPair,
  echo,
  type InternalOverrides,
  mlDsaOptions,
  PSK,
  pskOptions,
  runHandshake,
} from "../pqAuth13";
import {
  createHandshakeTamper,
  dtls13Engine,
  flipByte,
  observeDtlsPair,
  PairedTransport,
  seededLoss,
  settlePairedTransport,
  waitUntil,
} from "../utils";

const PRE_SHARED_KEY = 41;
const SIGNATURE_ALGORITHMS = 13;

const clientHellos = (transport: PairedTransport) =>
  epoch0Messages(transport.sent, CLIENT_HELLO).map((body) =>
    ClientHello.deSerialize(body),
  );

const expectNotConnected = async (
  pair: ReturnType<typeof createPqAuthPair>,
  message: RegExp,
) => {
  // Act: ハンドシェイクを試み、遅れて届くメッセージまで処理させる
  const seen = await runHandshake(pair);
  await settlePairedTransport();

  // Assert: 証明書認証へ切り替わらず、どちらも接続しない
  expect(seen.clientConnected || seen.serverConnected).toBe(false);
  expect(
    [...seen.clientErrors, ...seen.serverErrors].map(String).join(),
  ).toMatch(message);
};

describe("e2e/self13 external PSK (experimental)", () => {
  test.each(["client", "server"] as const)(
    "a lost first %s flight is sent again after 400 ms as with DTLS-SRTP, although use_srtp is not negotiated",
    async (side) => {
      // Arrange: 片側の最初のフライトをすべて失う (100 ms 以内の送信)
      const pair = createPqAuthPair({
        client: pskOptions(),
        server: pskOptions(),
      });
      const transport = pair[`${side}Transport`];
      const sentAt: number[] = [];
      transport.impair = (data) => {
        sentAt.push(performance.now());
        return sentAt.at(-1)! - sentAt[0] < 100 ? [] : [data];
      };
      try {
        // Act: ハンドシェイクを完了まで進める
        const seen = await runHandshake(pair);

        // Assert: RFC 9147 §5.8.2 のリアルタイム用の初回タイマーで再送し、接続する
        expect(seen.clientConnected && seen.serverConnected).toBe(true);
        const again = sentAt.find((at) => at - sentAt[0] >= 100)!;
        expect(again - sentAt[0]).toBeGreaterThan(350);
        expect(again - sentAt[0]).toBeLessThan(900);
      } finally {
        await closePair(pair);
      }
    },
  );

  test.each([
    ["one ClientHello", {}, {}, 1],
    [
      "address cookie HelloRetryRequest",
      {},
      { addressValidation: "dtls-cookie" },
      2,
    ],
    [
      "group HelloRetryRequest",
      { namedGroups: groupModes.hybridPreferred },
      {},
      2,
    ],
    [
      "cookie and group HelloRetryRequest",
      { namedGroups: groupModes.hybridPreferred },
      { addressValidation: "dtls-cookie" },
      2,
    ],
  ] as [string, InternalOverrides, InternalOverrides, number][])(
    "%s: connects without certificates on either side",
    async (_name, client, server, hellos) => {
      // Arrange: 双方が同じ PSK を持ち、証明書を持たない
      const pair = createPqAuthPair({
        client: pskOptions(client),
        server: pskOptions(server),
      });
      try {
        // Act: ハンドシェイクを完了し、双方向に 1 回ずつ送る
        const seen = await runHandshake(pair);
        const data = await echo(pair, seen);

        // Assert: PSK で認証し、相手の証明書は存在しない
        expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
        expect(data).toEqual(["ping", "pong"]);
        for (const side of [pair.client, pair.server]) {
          expect(side.peerAuthentication).toEqual({ type: "external-psk" });
          expect(dtls13Engine(side).remoteCert).toBeUndefined();
          // Assert: engine は PSK の写しを残さない
          expect(dtls13Engine(side).externalPsk).toBeUndefined();
        }
        // Assert: 呼び出し側の PSK は消されない
        expect(PSK.key).toEqual(Buffer.alloc(32, 7));
        // Assert: pre_shared_key は最後の拡張で、signature_algorithms はない
        const sent = clientHellos(pair.clientTransport);
        expect(sent).toHaveLength(hellos);
        for (const { extensions } of sent) {
          expect(extensions.at(-1)?.type).toBe(PRE_SHARED_KEY);
          expect(extensions.map((e) => e.type)).not.toContain(
            SIGNATURE_ALGORITHMS,
          );
        }
      } finally {
        await closePair(pair);
      }
    },
  );

  test("both sides export the same keying material", async () => {
    // Arrange: 双方が同じ PSK を持つ
    const pair = createPqAuthPair({
      client: pskOptions(),
      server: pskOptions(),
    });
    try {
      // Act: 接続後、同じラベルで鍵素材を取り出す
      await runHandshake(pair);
      const exported = [pair.client, pair.server].map((side) =>
        side.exportKeyingMaterial("EXTRACTOR-test", 32),
      );

      // Assert: 証明書がなくても双方の鍵素材が一致する
      expect(exported[0]).toEqual(exported[1]);
    } finally {
      await closePair(pair);
    }
  });

  test("connects over mtu 256 with loss and duplication", async () => {
    // Arrange: 小さい MTU、20% loss、全 datagram を複製
    const pair = createPqAuthPair({
      client: pskOptions({ mtu: 256 }),
      server: pskOptions({ mtu: 256 }),
    });
    for (const [transport, seed] of [
      [pair.clientTransport, 3],
      [pair.serverTransport, 5],
    ] as const) {
      const lost = seededLoss(0.2, seed);
      transport.impair = (data) => (lost() ? [] : [data, Buffer.from(data)]);
    }
    try {
      // Act: 損失のある経路でハンドシェイクを進める
      const seen = await runHandshake(pair, 25_000);

      // Assert: 再送で回復し、双方が接続する
      expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
      expect(seen.clientConnected && seen.serverConnected).toBe(true);
    } finally {
      await closePair(pair);
    }
  }, 30_000);

  test.each([
    ["none", {}],
    ["dtls-cookie", { addressValidation: "dtls-cookie" }],
  ] as [string, InternalOverrides][])(
    "a different PSK under the same identity fails with decrypt_error (address validation %s)",
    async (_name, server) => {
      // Arrange: identity は同じで鍵だけが異なる
      const pair = createPqAuthPair({
        client: pskOptions({
          externalPsk: { ...PSK, key: Buffer.alloc(32, 8) },
        }),
        server: pskOptions(server),
      });
      try {
        // Act / Assert: server が binder の不一致で拒否する
        await expectNotConnected(pair, /binder verification failed/);
      } finally {
        await closePair(pair);
      }
    },
  );

  test("an unknown PSK identity fails with decrypt_error", async () => {
    // Arrange: 鍵は同じで、server が知らない identity を提示する
    const pair = createPqAuthPair({
      client: pskOptions({
        externalPsk: { ...PSK, identity: Buffer.from("other") },
      }),
      server: pskOptions(),
    });
    try {
      // Act / Assert: server が identity を理由に拒否し、どちらも接続しない
      await expectNotConnected(pair, /unknown PSK identity/);
    } finally {
      await closePair(pair);
    }
  });

  test.each([
    [
      "the binder",
      (ch: ClientHello) => {
        const last = ch.extensions.at(-1)!;
        last.data = flipByte(last.data, -1);
      },
      /binder verification failed/,
    ],
    [
      "the random (covered by the binder)",
      (ch: ClientHello) => {
        ch.random.random_bytes = flipByte(ch.random.random_bytes, 0);
      },
      /binder verification failed/,
    ],
    [
      "the order (pre_shared_key first)",
      (ch: ClientHello) => {
        ch.extensions.unshift(ch.extensions.pop()!);
      },
      /not the last extension/,
    ],
    [
      "the mode (psk_ke only)",
      (ch: ClientHello) => {
        ch.extensions.find((e) => e.type === 45)!.data = Buffer.from([1, 0]);
      },
      /does not support psk_dhe_ke/,
    ],
    [
      "psk_key_exchange_modes removed",
      (ch: ClientHello) => {
        ch.extensions = ch.extensions.filter((e) => e.type !== 45);
      },
      /without psk_key_exchange_modes/,
    ],
    [
      "pre_shared_key removed",
      (ch: ClientHello) => {
        ch.extensions.pop();
      },
      /offers no pre_shared_key/,
    ],
  ] as [string, (ch: ClientHello) => void, RegExp][])(
    "a ClientHello changed on the path is rejected: %s",
    async (_name, change, message) => {
      // Arrange: 1 datagram に収まる X25519 の ClientHello を経路上で書き換える
      const groups = { namedGroups: groupModes.classic };
      const pair = createPqAuthPair({
        client: pskOptions(groups),
        server: pskOptions(groups),
      });
      let changed = 0;
      pair.clientTransport.impair = createHandshakeTamper({
        msgType: CLIENT_HELLO,
        mutate: (body) => {
          const hello = ClientHello.deSerialize(body);
          change(hello);
          changed++;
          return hello.serialize();
        },
      });
      try {
        // Act / Assert: binder の不一致に紛れず、その検査自体が理由で拒否される
        await expectNotConnected(pair, message);
        expect(changed).toBeGreaterThan(0);
      } finally {
        await closePair(pair);
      }
    },
  );

  test("the server finds its PSK among several identities", async () => {
    // Arrange: 先頭に未知の identity を足した ClientHello は、binder の対象範囲が変わるので拒否される
    const groups = { namedGroups: groupModes.classic };
    const pair = createPqAuthPair({
      client: pskOptions(groups),
      server: pskOptions(groups),
    });
    pair.clientTransport.impair = createHandshakeTamper({
      msgType: CLIENT_HELLO,
      mutate: (body) => {
        const hello = ClientHello.deSerialize(body);
        const last = hello.extensions.at(-1)!;
        const psks = OfferedPsks.fromData(last.data);
        psks.identities.unshift({
          identity: Buffer.from("unknown"),
          obfuscatedTicketAge: 0,
        });
        psks.binders.unshift(Buffer.alloc(32));
        last.data = psks.serializeData();
        return hello.serialize();
      },
    });
    try {
      // Act / Assert: identity は見つかる（unknown ではなく binder で失敗する）
      await expectNotConnected(pair, /binder verification failed/);
    } finally {
      await closePair(pair);
    }
  });

  test("a certificate server rejects a PSK client", async () => {
    // Arrange: server は PSK を知らず、client は signature_algorithms を送らない
    const pair = createPqAuthPair({
      client: pskOptions(),
      server: classicOptions(),
    });
    try {
      // Act / Assert: server が必須拡張の不足で拒否し、証明書認証でも接続しない
      await expectNotConnected(pair, /missing_extension|MissingExtension/);
    } finally {
      await closePair(pair);
    }
  });

  test("a ServerHello that selects an identity that was not offered fails the PSK client", async () => {
    // Arrange: 経路上で selected_identity を 0 から 1 に書き換える
    const groups = { namedGroups: groupModes.classic };
    const pair = createPqAuthPair({
      client: pskOptions(groups),
      server: pskOptions(groups),
    });
    pair.serverTransport.impair = createHandshakeTamper({
      msgType: SERVER_HELLO,
      mutate: (body) => {
        const hello = ServerHello.deSerialize(body);
        hello.extensions.find((e) => e.type === PRE_SHARED_KEY)!.data =
          Buffer.from([0, 1]);
        return hello.serialize();
      },
    });
    try {
      // Act / Assert: client が提示していない identity の選択を拒否する
      await expectNotConnected(pair, /selected_identity 1 was not offered/);
    } finally {
      await closePair(pair);
    }
  });

  describe("after a failed ServerHello send", () => {
    /** PSK の binder を検証した server の ServerHello 送信を一度失敗させる。 */
    const failFirstServerFlight = async () => {
      const pair = createPqAuthPair({
        client: pskOptions(),
        server: pskOptions(),
      });
      const seen = observeDtlsPair(pair);
      pair.serverTransport.sendBehavior = "reject";
      void pair.client.connect().catch(() => {});
      await waitUntil(() => pair.serverTransport.sent.length > 0);
      await settlePairedTransport();
      pair.serverTransport.sendBehavior = "deliver";
      return { pair, seen };
    };

    test("after a failed ServerHello send, a client without the PSK is still rejected", async () => {
      // Arrange: 正規の client は沈黙し、PSK を知らない相手が空の PSK（0 埋め）と
      // signature_algorithms を付けた ClientHello を送る
      const { pair, seen } = await failFirstServerFlight();
      pair.clientTransport.closed = true;
      const transport = new PairedTransport();
      transport.peer = pair.serverTransport;
      pair.serverTransport.peer = transport;
      const attacker = createDtlsClientInternal({
        ...pskOptions({ externalPsk: { ...PSK, key: Buffer.alloc(32) } }),
        transport,
      });
      const engine = dtls13Engine(attacker);
      const build = engine.buildClientHelloExtensions.bind(engine);
      vi.spyOn(engine, "buildClientHelloExtensions").mockImplementation(() => [
        SignatureAlgorithms.create([0x0403, 0x0804]).extension,
        ...build(),
      ]);
      try {
        // Act: PSK を知らない相手が接続を試みる
        void attacker.connect().catch(() => {});
        await waitUntil(() => seen.serverErrors.length > 0);
        await settlePairedTransport();

        // Assert: binder を検査し直して拒否し、認証済みとも報告しない
        expect(seen.serverErrors.map(String).join()).toMatch(
          /binder verification failed/,
        );
        expect(seen.serverConnected).toBe(false);
        expect(pair.server.peerAuthentication).toBeUndefined();
      } finally {
        await attacker.close().catch(() => {});
        await closePair(pair);
      }
    });

    test("after a failed ServerHello send, the client's retransmission connects", async () => {
      // Arrange: 正規の client に対する最初の ServerHello の送信が失敗した状態
      const { pair, seen } = await failFirstServerFlight();
      try {
        // Act: 正規の client が ClientHello を再送する
        await waitUntil(
          () =>
            (seen.clientConnected && seen.serverConnected) ||
            seen.serverErrors.length > 0,
        );

        // Assert: 同じ PSK で成立し、完了後は server に PSK が残らない
        expect(seen.serverErrors).toEqual([]);
        expect(await echo(pair, seen)).toEqual(["ping", "pong"]);
        expect(dtls13Engine(pair.server).externalPsk).toBeUndefined();
      } finally {
        await closePair(pair);
      }
    });
  });

  test("a ServerHello without pre_shared_key fails the PSK client", async () => {
    // Arrange: 経路上で ServerHello から pre_shared_key を取り除く
    const groups = { namedGroups: groupModes.classic };
    const pair = createPqAuthPair({
      client: pskOptions(groups),
      server: pskOptions(groups),
    });
    pair.serverTransport.impair = createHandshakeTamper({
      msgType: SERVER_HELLO,
      mutate: (body) => {
        const hello = ServerHello.deSerialize(body);
        hello.extensions = hello.extensions.filter(
          (e) => e.type !== PRE_SHARED_KEY,
        );
        return hello.serialize();
      },
    });
    try {
      // Act / Assert: client が PSK の選ばれていない ServerHello を拒否する
      await expectNotConnected(pair, /did not select the external PSK/);
    } finally {
      await closePair(pair);
    }
  });

  test.each([
    ["a certificate client", () => classicOptions()],
    ["an ML-DSA client", () => mlDsaOptions()],
  ])(
    "a PSK server rejects a client without the PSK: %s",
    async (_name, client) => {
      // Arrange: server だけが PSK を持つ
      const pair = createPqAuthPair({ client: client(), server: pskOptions() });
      try {
        // Act / Assert: server が PSK の提示がないことを理由に拒否する
        await expectNotConnected(pair, /offers no pre_shared_key/);
      } finally {
        await closePair(pair);
      }
    },
  );

  const rejected: [string, () => InternalOverrides, RegExp][] = [
    [
      "DTLS 1.2 besides 1.3",
      () =>
        pskOptions({ protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] }),
      /V1_3/,
    ],
    [
      "the default protocolVersions",
      () => pskOptions({ protocolVersions: undefined }),
      /V1_3/,
    ],
    [
      "a short key",
      () => pskOptions({ externalPsk: { ...PSK, key: Buffer.alloc(31) } }),
      /32 bytes/,
    ],
    [
      "an empty identity",
      () => pskOptions({ externalPsk: { ...PSK, identity: Buffer.alloc(0) } }),
      /identity/,
    ],
    [
      "certificateRequest",
      () => pskOptions({ certificateRequest: true }),
      /combined/,
    ],
  ];
  test.each(rejected)(
    "%s is rejected in the constructor",
    (_name, options, message) => {
      for (const create of [
        createDtlsClientInternal,
        createDtlsServerInternal,
      ]) {
        // Act / Assert: ハンドシェイク前に例外になる
        expect(() =>
          create({ transport: new PairedTransport(), ...options() } as never),
        ).toThrow(message);
      }
    },
  );
});
