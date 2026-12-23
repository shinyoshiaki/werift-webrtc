import { describe, expect, test } from "vitest";

import { DtlsVersion } from "../../src";
import { SignatureScheme13 } from "../../src/handshake/extensions/signatureAlgorithms";
import { ClientHello } from "../../src/handshake/message/client/hello";
import {
  createDtlsClientInternal,
  createDtlsServerInternal,
} from "../../src/internal";
import { CLIENT_HELLO, epoch0Messages } from "../hybrid13";
import {
  classicOptions,
  closePair,
  createPqAuthPair,
  echo,
  type InternalOverrides,
  mlDsaOptions,
  pskOptions,
  runHandshake,
} from "../pqAuth13";
import {
  certificateOptions,
  dtls13Engine,
  PairedTransport,
  seededLoss,
  settlePairedTransport,
  waitUntil,
} from "../utils";

const { mldsa44 } = SignatureScheme13;
const SIGNATURE_ALGORITHMS = 13;

const signatureAlgorithmsOf = (transport: PairedTransport) => {
  const [body] = epoch0Messages(transport.sent, CLIENT_HELLO);
  return ClientHello.deSerialize(body)
    .extensions.find((e) => e.type === SIGNATURE_ALGORITHMS)
    ?.data.toString("hex");
};

describe("e2e/self13 ML-DSA-44 peer authentication (experimental)", () => {
  test.each([
    ["self-signed", false, "none"],
    ["self-signed, address cookie", false, "dtls-cookie"],
    ["unsigned (RFC 9925)", true, "none"],
    ["unsigned (RFC 9925), address cookie", true, "dtls-cookie"],
  ] as const)(
    "%s certificates: mutual authentication and data",
    async (_name, unsigned, addressValidation) => {
      // Arrange: 双方 ML-DSA-44、server は client 証明書も求める
      const pair = createPqAuthPair({
        client: mlDsaOptions({}, { unsigned }),
        server: mlDsaOptions(
          { certificateRequest: true, addressValidation },
          { unsigned },
        ),
      });
      try {
        // Act: ハンドシェイクを完了し、双方向に 1 回ずつ送る
        const seen = await runHandshake(pair);
        const data = await echo(pair, seen);

        // Assert: 双方が相手を mldsa44 で認証し、データが往復する
        const authentication = {
          type: "certificate",
          signatureScheme: mldsa44,
        };
        expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
        expect(data).toEqual(["ping", "pong"]);
        expect(pair.client.peerAuthentication).toEqual(authentication);
        expect(pair.server.peerAuthentication).toEqual(authentication);
        // Assert: ClientHello は mldsa44 だけを提示する
        expect(signatureAlgorithmsOf(pair.clientTransport)).toBe("00020904");
      } finally {
        await closePair(pair);
      }
    },
  );

  test("connects over mtu 256 with loss and duplication", async () => {
    // Arrange: 小さい MTU、10% loss、全 datagram を複製
    const pair = createPqAuthPair({
      client: mlDsaOptions({ mtu: 256 }),
      server: mlDsaOptions({ mtu: 256, certificateRequest: true }),
    });
    for (const [transport, seed] of [
      [pair.clientTransport, 3],
      [pair.serverTransport, 5],
    ] as const) {
      const lost = seededLoss(0.1, seed);
      transport.impair = (data) => (lost() ? [] : [data, Buffer.from(data)]);
    }
    try {
      // Act: 損失と重複のある経路でハンドシェイクを進める
      const seen = await runHandshake(pair, 25_000);

      // Assert: 再送で回復し、双方が接続する
      expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
      expect(seen.clientConnected && seen.serverConnected).toBe(true);
    } finally {
      await closePair(pair);
    }
  }, 30_000);

  test.each([
    ["ML-DSA client × ECDSA server", "client", "ec"],
    ["ML-DSA client × RSA server", "client", "rsa"],
    ["ECDSA client × ML-DSA server", "server", "ec"],
  ] as const)(
    "%s fails without connecting either side",
    async (_name, mlDsaSide, type) => {
      // Arrange: 片側だけが ML-DSA を要求する
      const classic = classicOptions(certificateOptions(type));
      const pair = createPqAuthPair(
        mlDsaSide === "client"
          ? { client: mlDsaOptions(), server: classic }
          : {
              client: classic,
              server: mlDsaOptions({ certificateRequest: true }),
            },
      );
      try {
        // Act: ハンドシェイクを試み、遅れて届くメッセージまで処理させる
        const seen = await runHandshake(pair);
        await settlePairedTransport();

        // Assert: ECDSA / RSA へ切り替わらず、どちらも接続しない
        expect(seen.clientConnected || seen.serverConnected).toBe(false);
        expect(
          [...seen.clientErrors, ...seen.serverErrors].map(String).join(),
        ).toMatch(/no overlapping|handshake_failure|HandshakeFailure/i);
        expect(pair.client.peerAuthentication).toBeUndefined();
        expect(pair.server.peerAuthentication).toBeUndefined();
      } finally {
        await closePair(pair);
      }
    },
  );

  test("an ECDSA CertificateVerify from a server that ignores signature_algorithms is rejected", async () => {
    // Arrange: ClientHello の提示を無視して ECDSA で署名する server
    const pair = createPqAuthPair({
      client: mlDsaOptions(),
      server: classicOptions(certificateOptions("ec")),
    });
    pair.clientTransport.impair = (data) => {
      // server の engine に、client が ECDSA を提示したものとして扱わせる
      const { engine13 } = pair.server as unknown as {
        engine13: { peerSignatureSchemes: number[] };
      };
      Object.defineProperty(engine13, "peerSignatureSchemes", {
        get: () => [SignatureScheme13.ecdsa_secp256r1_sha256],
        set: () => {},
        configurable: true,
      });
      return [data];
    };
    try {
      // Act: server に ECDSA の CertificateVerify を送らせる
      const seen = await runHandshake(pair);
      await settlePairedTransport();

      // Assert: client が CertificateVerify の方式を理由に失敗し、接続しない
      expect(seen.clientErrors.map(String).join()).toMatch(
        /CertificateVerify|signature/i,
      );
      expect(seen.clientConnected || seen.serverConnected).toBe(false);
    } finally {
      await closePair(pair);
    }
  });

  test("an ECDSA CertificateVerify from a client that ignores CertificateRequest is rejected", async () => {
    // Arrange: mldsa44 も提示するが、CertificateRequest を無視して ECDSA で署名する client
    const { ecdsa_secp256r1_sha256 } = SignatureScheme13;
    const pair = createPqAuthPair({
      client: classicOptions({
        ...certificateOptions("ec"),
        signatureSchemes: [mldsa44, ecdsa_secp256r1_sha256],
      }),
      server: mlDsaOptions({ certificateRequest: true }),
    });
    const ignoreRequest = (property: string, value: unknown) =>
      Object.defineProperty(dtls13Engine(pair.client), property, {
        get: () => value,
        set: () => {},
      });
    ignoreRequest("certificateRequestSignatureSchemes", [
      ecdsa_secp256r1_sha256,
    ]);
    ignoreRequest("presentClientCertificate", true);
    try {
      // Act: client に ECDSA の CertificateVerify を送らせ、server の判定を待つ
      const seen = await runHandshake(pair);
      await waitUntil(() => seen.serverErrors.length > 0);
      await settlePairedTransport();

      // Assert: server が CertificateVerify の方式を理由に失敗し、接続しない
      expect(seen.serverErrors.map(String).join()).toMatch(
        /CertificateVerify algorithm 0x403 not negotiated/,
      );
      expect(seen.serverConnected).toBe(false);
      expect(pair.server.peerAuthentication).toBeUndefined();
    } finally {
      await closePair(pair);
    }
  });

  test("without the option the ClientHello offers the same schemes as before", async () => {
    // Arrange: 実験オプションなし
    const pair = createPqAuthPair({
      client: classicOptions(),
      server: classicOptions(),
    });
    try {
      // Act: 既定の設定でハンドシェイクを完了する
      const seen = await runHandshake(pair);

      // Assert: mldsa44(0x0904) は現れず、従来の方式で認証する
      expect(seen.clientConnected).toBe(true);
      expect(signatureAlgorithmsOf(pair.clientTransport)).not.toContain("0904");
      expect(pair.client.peerAuthentication).toEqual({
        type: "certificate",
        signatureScheme: SignatureScheme13.rsa_pss_rsae_sha256,
      });
    } finally {
      await closePair(pair);
    }
  });

  const rejected: [string, () => InternalOverrides, RegExp][] = [
    [
      "DTLS 1.2 besides 1.3",
      () =>
        mlDsaOptions({
          protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
        }),
      /V1_3/,
    ],
    [
      "the default protocolVersions",
      () => mlDsaOptions({ protocolVersions: undefined }),
      /V1_3/,
    ],
    [
      "an ECDSA key",
      () => mlDsaOptions(certificateOptions("ec")),
      /cannot sign/,
    ],
    [
      "an empty scheme list",
      () => mlDsaOptions({ signatureSchemes: [] }),
      /empty/,
    ],
    [
      "an unknown scheme",
      () => mlDsaOptions({ signatureSchemes: [0x0905] }),
      /unsupported/,
    ],
    [
      "an external PSK besides ML-DSA",
      () => mlDsaOptions({ externalPsk: pskOptions().externalPsk }),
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
