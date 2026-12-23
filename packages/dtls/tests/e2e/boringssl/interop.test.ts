import { existsSync } from "fs";
import {
  DtlsVersion,
  HybridNamedGroup,
  isX25519MLKEM768Supported,
  NamedCurveAlgorithm,
} from "../../../src";
import {
  createMlDsa44Certificate,
  isMlDsa44Supported,
} from "../../../src/cipher/tls13/mlDsa";
import { HandshakeType } from "../../../src/handshake/const";
import { SignatureScheme13 } from "../../../src/handshake/extensions/signatureAlgorithms";
import { ServerHelloVerifyRequest } from "../../../src/handshake/message/server/helloVerifyRequest";
import { ContentType } from "../../../src/record/const";
import { serializePlaintextRecord } from "../../../src/record/v1_3/record";
import {
  BORINGSSL_PIN_REVISION,
  bsslClientToWeriftServer,
  readBuiltRevision,
  resolveBsslPath,
  resolveEchoPath,
  type WireImpairment,
  weriftClientToBsslServer,
  weriftClientToBsslServerExpectFailure,
} from "./helpers";

const X25519MLKEM768 = HybridNamedGroup.X25519MLKEM768;
const X25519 = NamedCurveAlgorithm.x25519_29;
const P256 = NamedCurveAlgorithm.secp256r1_23;

/** werift `namedGroups` of each opt-in mode. */
const hybridPreferred = [X25519MLKEM768, X25519, P256];
const hybridRequired = [X25519MLKEM768];
/** Classic first, hybrid also supported: the initial key_share is X25519 only. */
const classicFirstHybridSupported = [X25519, X25519MLKEM768];

const echoPath = resolveEchoPath();
const bsslPath = resolveBsslPath();
const hasHarness = !!echoPath;
/** ML-KEM-768 in node:crypto (Node.js 24.7+ with OpenSSL 3.5+). */
const hybridSupported = isX25519MLKEM768Supported();
/**
 * Require harness only when explicitly opted in (dedicated CI job sets this).
 * Do NOT key off CI=true — the main `build` job runs npm test without the
 * BoringSSL pin build; only `dtls13-boringssl` must enforce interop.
 */
const requireHarness = process.env.WERIFT_REQUIRE_BORINGSSL === "1";
const describeBssl = hasHarness || requireHarness ? describe : describe.skip;
const describeHybrid =
  (hasHarness && hybridSupported) || requireHarness ? describe : describe.skip;

describe("e2e/boringssl harness gate", () => {
  test("CI requires dtls13_echo harness (P0 interop)", () => {
    // Arrange: 前提を準備する
    if (requireHarness) {
      expect(
        hasHarness,
        "CI must build packages/dtls/tests/e2e/boringssl/dtls13_echo via fetch-and-build-boringssl.sh",
      ).toBe(true);
    } else if (!hasHarness) {
      console.info(
        "[boringssl] skipped: run fetch-and-build-boringssl.sh; " +
          "set WERIFT_REQUIRE_BORINGSSL=1 only in the dedicated CI job",
      );
    }
    expect(BORINGSSL_PIN_REVISION.length).toBeGreaterThan(8);
  });

  test("required interop runs on a runtime with ML-KEM-768 (X25519MLKEM768 interop)", () => {
    // Act / Assert: 必須モードでは hybrid の interop を黙って skip させない
    if (requireHarness) {
      expect(
        hybridSupported,
        "X25519MLKEM768 interop needs node:crypto ML-KEM-768 (Node.js 24.7+ with OpenSSL 3.5+)",
      ).toBe(true);
    } else if (!hybridSupported) {
      console.info(
        "[boringssl] hybrid interop skipped: node:crypto has no ML-KEM-768",
      );
    }
  });

  test("built revision matches pin when .built-revision present", () => {
    // Arrange: 前提を準備する
    const built = readBuiltRevision();
    // Act / Assert: pin ビルド後は revision 一致を強制
    if (built) {
      expect(built.startsWith(BORINGSSL_PIN_REVISION.slice(0, 12))).toBe(true);
    } else if (requireHarness) {
      // CI で pin スクリプト経由なら .built-revision が必須
      if (process.env.WERIFT_BORINGSSL_ENFORCE_PIN === "1") {
        expect(
          built,
          "run fetch-and-build-boringssl.sh to record pin",
        ).toBeTruthy();
      }
    }
  });
});

describeBssl("e2e/boringssl DTLS 1.3 interop", () => {
  test("documents pinned revision and harness", () => {
    // Arrange: 前提を準備する
    expect(BORINGSSL_PIN_REVISION.length).toBeGreaterThan(8);
    expect(echoPath && existsSync(echoPath)).toBe(true);
  });

  test("werift client connects to BoringSSL DTLS 1.3 server with bidirectional data", async () => {
    // Act: 既定設定 (X25519) でハンドシェイクし、データを往復させる
    const result = await weriftClientToBsslServer({
      logName: "werift-client-bssl-server",
    });

    // Assert: echo が返り、BoringSSL 側も TLS_AES_128_GCM_SHA256 / X25519 を報告する
    expect(result.received).toBe("hello-bssl");
    expect(result.bssl.cipher).toBe("TLS_AES_128_GCM_SHA256");
    expect(result.bssl.groupId).toBe(X25519);
    expect(result.weriftGroup).toBe(X25519);
  }, 25_000);

  test("BoringSSL client → werift server: must receive client data and echo response", async () => {
    // Act: BoringSSL client から既定設定 (X25519) で接続する
    const result = await bsslClientToWeriftServer({
      logName: "bssl-client-werift-server",
    });

    // Assert: server が client のデータを受け取り、client が echo を受け取る
    expect(result.received).toContain("hello-from-bssl");
    expect(result.stdout).toContain("hello-from-bssl");
    expect(result.bssl.cipher).toBe("TLS_AES_128_GCM_SHA256");
    expect(result.bssl.groupId).toBe(X25519);
    expect(result.weriftGroup).toBe(X25519);
  }, 30_000);
});

describeHybrid("e2e/boringssl DTLS 1.3 X25519MLKEM768 interop", () => {
  test("werift client (hybrid preferred) × BoringSSL server (hybrid preferred): HRR to X25519MLKEM768", async () => {
    // Act: 双方 hybrid 優先で接続する (werift の CH1 は X25519 の key_share だけ、hybrid は supported_groups の先頭)
    const result = await weriftClientToBsslServer({
      logName: "hybrid-werift-client-bssl-server",
      namedGroups: hybridPreferred,
      echo: { groups: "X25519MLKEM768:X25519", expectGroup: "X25519MLKEM768" },
    });

    // Assert: BoringSSL は client の supported_groups の順で 0x11EC を選び、share がないので HRR で求める
    expect(result.received).toBe("hello-bssl");
    expect(result.bssl.groupId).toBe(0x11ec);
    expect(result.bssl.hrr).toBe(true);
    expect(result.weriftGroup).toBe(X25519MLKEM768);
  }, 25_000);

  test("werift client (hybrid preferred, keyShareGroups hybrid + X25519) × BoringSSL server (hybrid preferred): X25519MLKEM768 without HRR", async () => {
    // Act: werift は keyShareGroups で hybrid + X25519 の key_share を CH1 に載せる
    const result = await weriftClientToBsslServer({
      logName: "hybrid-two-shares-werift-client-bssl-server",
      namedGroups: hybridPreferred,
      keyShareGroups: [X25519MLKEM768, X25519],
      echo: { groups: "X25519MLKEM768:X25519", expectGroup: "X25519MLKEM768" },
    });

    // Assert: SSL_get_group_id と werift の negotiatedGroup がともに 0x11EC、HRR なし
    expect(result.received).toBe("hello-bssl");
    expect(result.bssl.groupId).toBe(0x11ec);
    expect(result.bssl.hrr).toBe(false);
    expect(result.weriftGroup).toBe(X25519MLKEM768);
  }, 25_000);

  test("BoringSSL client (hybrid preferred) × werift server (hybrid preferred): X25519MLKEM768", async () => {
    // Act: BoringSSL client が hybrid + X25519 の key_share を送る
    const result = await bsslClientToWeriftServer({
      logName: "hybrid-bssl-client-werift-server",
      namedGroups: hybridPreferred,
      echo: { groups: "X25519MLKEM768:X25519", expectGroup: "X25519MLKEM768" },
    });

    // Assert: 双方が 0x11EC を報告し、アプリケーションデータが往復する
    expect(result.received).toContain("hello-from-bssl");
    expect(result.stdout).toContain("hello-from-bssl");
    expect(result.bssl.groupId).toBe(0x11ec);
    expect(result.bssl.hrr).toBe(false);
    expect(result.weriftGroup).toBe(X25519MLKEM768);
  }, 30_000);

  test("werift client (hybrid required) × BoringSSL server (hybrid preferred): X25519MLKEM768", async () => {
    // Act: werift は hybrid の key_share 1 つだけを送る
    const result = await weriftClientToBsslServer({
      logName: "hybrid-required-werift-client-bssl-server",
      namedGroups: hybridRequired,
      echo: { groups: "X25519MLKEM768:X25519", expectGroup: "X25519MLKEM768" },
    });

    // Assert: 0x11EC が交渉される
    expect(result.bssl.groupId).toBe(0x11ec);
    expect(result.weriftGroup).toBe(X25519MLKEM768);
  }, 25_000);

  test("fallback: werift client (hybrid preferred) × BoringSSL server (X25519 only): X25519", async () => {
    // Act: BoringSSL server は X25519 だけを許可する
    const result = await weriftClientToBsslServer({
      logName: "fallback-werift-client-bssl-server",
      namedGroups: hybridPreferred,
      echo: { groups: "X25519", expectGroup: "X25519" },
    });

    // Assert: hybrid 優先の werift が CH1 の X25519 の share で、HRR なしに X25519 にフォールバックする
    expect(result.received).toBe("hello-bssl");
    expect(result.bssl.groupId).toBe(X25519);
    expect(result.bssl.hrr).toBe(false);
    expect(result.weriftGroup).toBe(X25519);
  }, 25_000);

  test("fallback: BoringSSL client (X25519 only) × werift server (hybrid preferred): X25519", async () => {
    // Act: BoringSSL client は X25519 だけを広告する
    const result = await bsslClientToWeriftServer({
      logName: "fallback-bssl-client-werift-server",
      namedGroups: hybridPreferred,
      echo: { groups: "X25519", expectGroup: "X25519" },
    });

    // Assert: werift server が X25519 を選ぶ
    expect(result.stdout).toContain("hello-from-bssl");
    expect(result.bssl.groupId).toBe(X25519);
    expect(result.weriftGroup).toBe(X25519);
  }, 30_000);

  test("HRR: BoringSSL server (server preference, hybrid first) asks the X25519-first werift client for X25519MLKEM768", async () => {
    // Act: werift は X25519 の key_share だけを送り、BoringSSL server が HRR で 0x11EC を要求する
    const result = await weriftClientToBsslServer({
      logName: "hrr-werift-client-bssl-server",
      namedGroups: classicFirstHybridSupported,
      echo: {
        groups: "X25519MLKEM768:X25519",
        expectGroup: "X25519MLKEM768",
        serverPreference: true,
      },
    });

    // Assert: CH2 の hybrid key_share (1216 B) で 0x11EC が交渉される
    expect(result.received).toBe("hello-bssl");
    expect(result.bssl.groupId).toBe(0x11ec);
    expect(result.bssl.hrr).toBe(true);
    expect(result.weriftGroup).toBe(X25519MLKEM768);
  }, 25_000);

  test("HRR: werift server (hybrid preferred) asks the X25519-share BoringSSL client for X25519MLKEM768", async () => {
    // Act: BoringSSL client は両グループを広告するが key_share は X25519 だけ
    const result = await bsslClientToWeriftServer({
      logName: "hrr-bssl-client-werift-server",
      namedGroups: hybridPreferred,
      echo: {
        groups: "X25519MLKEM768:X25519",
        keyShares: "X25519",
        expectGroup: "X25519MLKEM768",
      },
    });

    // Assert: werift server の HRR で 0x11EC が交渉される
    expect(result.stdout).toContain("hello-from-bssl");
    expect(result.bssl.groupId).toBe(0x11ec);
    expect(result.bssl.hrr).toBe(true);
    expect(result.weriftGroup).toBe(X25519MLKEM768);
  }, 30_000);

  test("downgrade refused: werift client (hybrid required) × BoringSSL server (X25519 only) fails", async () => {
    // Act: 共通グループがない組み合わせで接続する
    const result = await weriftClientToBsslServerExpectFailure({
      logName: "hybrid-required-werift-client-bssl-x25519-server",
      namedGroups: hybridRequired,
      echo: { groups: "X25519", expectGroup: "any" },
    });

    // Assert: werift がエラーを通知し、BoringSSL は共通グループなしで失敗する
    expect(result.weriftError.message).toMatch(/HandshakeFailure/);
    expect(result.bsslExitCode).toBe(1);
    expect(result.stderr).toMatch(/NO_SHARED_GROUP/);
  }, 25_000);
});

/**
 * Handshake datagrams only: the first 24 werift datagrams of each direction
 * (the handshake plus its retransmissions), so the echo afterwards is clean.
 */
const HANDSHAKE_DATAGRAMS = 24;
const dropEveryThird = (data: Buffer, index: number) =>
  index < HANDSHAKE_DATAGRAMS && index % 3 === 1 ? [] : [data];
const duplicate = (data: Buffer, index: number) =>
  index < HANDSHAKE_DATAGRAMS ? [data, Buffer.from(data)] : [data];

/**
 * BoringSSL is Chromium's DTLS stack. Loss, duplication and a small werift
 * mtu drive the paths this ticket changed against it: retransmissions under
 * new record numbers and the ACKs that clear them, BoringSSL's ACK-driven
 * partial retransmissions merged by werift's reassembler, re-ACKs of
 * duplicates, and the hybrid HelloRetryRequest / ClientHello fragments.
 */
const wireCases: {
  name: string;
  impairment: WireImpairment;
  hit: (wire: {
    outboundDropped: number;
    inboundDropped: number;
    inboundDuplicated: number;
  }) => number;
}[] = [
  {
    name: "every third werift handshake datagram lost",
    impairment: { outbound: dropEveryThird },
    hit: (w) => w.outboundDropped,
  },
  {
    name: "every third BoringSSL handshake datagram lost",
    impairment: { inbound: dropEveryThird },
    hit: (w) => w.inboundDropped,
  },
  {
    name: "every BoringSSL handshake datagram duplicated",
    impairment: { inbound: duplicate },
    hit: (w) => w.inboundDuplicated,
  },
  {
    name: "werift mtu 300 with every third werift datagram lost",
    impairment: { mtu: 300, outbound: dropEveryThird },
    hit: (w) => w.outboundDropped,
  },
];

describeHybrid(
  "e2e/boringssl DTLS 1.3 hybrid handshake under loss, duplication and a small mtu",
  () => {
    for (const { name, impairment, hit } of wireCases) {
      test(`werift client (hybrid preferred) × BoringSSL server (hybrid preferred), ${name}: HRR to X25519MLKEM768`, async () => {
        // Act: 劣化させた経路で、双方 hybrid 優先で接続する
        const result = await weriftClientToBsslServer({
          logName: `wire-werift-client-${name.replace(/\W+/g, "-")}`,
          namedGroups: hybridPreferred,
          echo: {
            groups: "X25519MLKEM768:X25519",
            expectGroup: "X25519MLKEM768",
          },
          impairment,
        });

        // Assert: 劣化が実際に起き、HRR を経て 0x11EC で接続し、echo が返る
        expect(hit(result.wire)).toBeGreaterThan(0);
        expect(result.received).toBe("hello-bssl");
        expect(result.bssl.groupId).toBe(0x11ec);
        expect(result.bssl.hrr).toBe(true);
        expect(result.weriftGroup).toBe(X25519MLKEM768);
      }, 30_000);

      test(`BoringSSL client (hybrid preferred) × werift server (hybrid preferred), ${name}: X25519MLKEM768`, async () => {
        // Act: 劣化させた経路で、BoringSSL client が hybrid + X25519 の key_share を送る
        const result = await bsslClientToWeriftServer({
          logName: `wire-werift-server-${name.replace(/\W+/g, "-")}`,
          namedGroups: hybridPreferred,
          echo: {
            groups: "X25519MLKEM768:X25519",
            expectGroup: "X25519MLKEM768",
          },
          impairment,
        });

        // Assert: 劣化が実際に起き、0x11EC で接続し、データが往復する
        expect(hit(result.wire)).toBeGreaterThan(0);
        expect(result.received).toContain("hello-from-bssl");
        expect(result.stdout).toContain("hello-from-bssl");
        expect(result.bssl.groupId).toBe(0x11ec);
        expect(result.weriftGroup).toBe(X25519MLKEM768);
      }, 35_000);
    }
  },
);

/** A DTLS 1.2 HelloVerifyRequest record (epoch 0, unauthenticated), as an off-path forger would send. */
const forgedHelloVerifyRequest = () => {
  const hvr = new ServerHelloVerifyRequest(
    { major: 254, minor: 253 },
    Buffer.alloc(16, 0xab),
  );
  hvr.messageSeq = 0;
  const fragment = hvr.toFragment();
  fragment.message_seq = 0;
  return serializePlaintextRecord(
    ContentType.handshake,
    0,
    0,
    fragment.serialize(),
  );
};

/** message_seq of the epoch-0 ClientHello records carrying a cookie in one datagram (DTLSPlaintext). */
const cookieClientHelloSeqs = (datagram: Buffer) => {
  const seqs: number[] = [];
  for (let off = 0; off + 13 <= datagram.length; ) {
    const len = datagram.readUInt16BE(off + 11);
    const body = datagram.subarray(off + 13, off + 13 + len);
    // session_id の後の cookie 長: hs header 12 + version 2 + random 32 + session_id
    if (
      datagram[off] === ContentType.handshake &&
      datagram.readUInt16BE(off + 3) === 0 &&
      body[0] === HandshakeType.client_hello_1 &&
      body.length > 12 + 35
    ) {
      const sidLen = body[12 + 34];
      const cookieLen = body[12 + 35 + sidLen];
      if (cookieLen > 0) seqs.push(body.readUInt16BE(4));
    }
    off += 13 + len;
  }
  return seqs;
};

describeBssl(
  "e2e/boringssl dual-stack client and a forged HelloVerifyRequest",
  () => {
    test("werift dual-stack client [1.3, 1.2] × BoringSSL DTLS 1.3 server: on raw UDP a forged HelloVerifyRequest that arrives before the ServerHello makes BoringSSL abort (documented risk)", async () => {
      // Arrange: 偽の HelloVerifyRequest を BoringSSL の最初の datagram より先に werift へ
      // 届け、BoringSSL の datagram は 300 ms 遅らせる。werift は DTLS 1.2 の cookie 経路で
      // cookie 付き ClientHello を BoringSSL へ送る（BoringSSL は ServerHello を送った後に受ける）
      const sent: Buffer[] = [];

      // Act: 接続する
      const connecting = weriftClientToBsslServer({
        logName: "dual-forged-hvr-werift-client-bssl-server",
        protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
        impairment: {
          outbound: (data) => {
            sent.push(Buffer.from(data));
            return [data];
          },
          inboundFirst: [forgedHelloVerifyRequest()],
          holdInboundMs: 300,
        },
      });

      // Assert: cookie 付き ClientHello は素の UDP でも message_seq 1（RFC 6347 §4.2.2、
      // pion/dtls との互換を優先）。BoringSSL は ServerHello の後の epoch 0 の
      // message_seq 1 を EXCESS_HANDSHAKE_DATA で拒否し、接続しない。素の UDP の
      // HelloVerifyRequest は認証されないため、README に既知のリスクとして記載している
      await expect(connecting).rejects.toThrow(/EXCESS_HANDSHAKE_DATA/);
      const cookieHelloSeqs = sent.flatMap(cookieClientHelloSeqs);
      expect(cookieHelloSeqs.length).toBeGreaterThan(0);
      expect(new Set(cookieHelloSeqs)).toEqual(new Set([1]));
    }, 30_000);
  },
);

/** ML-DSA-44 certificate for werift and one for BoringSSL. */
const mlDsaCertificates = (unsigned: boolean) => {
  const { certPem: cert, keyPem: key } = createMlDsa44Certificate({ unsigned });
  return {
    weriftOptions: {
      cert,
      key,
      signatureSchemes: [SignatureScheme13.mldsa44],
    },
    bsslCertificate: createMlDsa44Certificate({ unsigned }),
  };
};

const describeMlDsa =
  (hasHarness && isMlDsa44Supported()) || requireHarness
    ? describe
    : describe.skip;

describeMlDsa("e2e/boringssl ML-DSA-44 certificates (experimental)", () => {
  const { mldsa44 } = SignatureScheme13;

  test.each([
    ["self-signed", false],
    ["unsigned (RFC 9925)", true],
  ] as const)(
    "werift client × BoringSSL server: mutual mldsa44, %s certificates",
    async (_name, unsigned) => {
      // Act: 双方が ML-DSA-44 の証明書だけを受け入れて接続する
      const result = await weriftClientToBsslServer({
        logName: `mldsa44-werift-client-${unsigned}`,
        echo: { mlDsa44: true },
        ...mlDsaCertificates(unsigned),
      });

      // Assert: 相互認証が成立し、BoringSSL も werift の mldsa44 署名を検証した
      expect(result.received).toBe("hello-bssl");
      expect(result.bssl.peerSignatureAlgorithm).toBe(mldsa44);
      expect(result.weriftPeerSignatureScheme).toBe(mldsa44);
    },
    25_000,
  );

  test.each([
    ["self-signed", false],
    ["unsigned (RFC 9925)", true],
  ] as const)(
    "BoringSSL client × werift server: mutual mldsa44, %s certificates",
    async (_name, unsigned) => {
      // Act: 双方が ML-DSA-44 の証明書を持ち、相互認証で接続する
      const { weriftOptions, bsslCertificate } = mlDsaCertificates(unsigned);
      const result = await bsslClientToWeriftServer({
        logName: `mldsa44-werift-server-${unsigned}`,
        echo: { mlDsa44: true },
        bsslCertificate,
        weriftOptions: { ...weriftOptions, certificateRequest: true },
      });

      // Assert: データが届き、双方が相手の署名を mldsa44 と報告する
      expect(result.received).toBe("hello-from-bssl");
      expect(result.bssl.peerSignatureAlgorithm).toBe(mldsa44);
      expect(result.weriftPeerSignatureScheme).toBe(mldsa44);
    },
    25_000,
  );

  test("a werift ML-DSA client and a BoringSSL server with an RSA certificate do not connect", async () => {
    // Act: BoringSSL は RSA の証明書しか持たない
    const { weriftOptions } = mlDsaCertificates(false);
    const connecting = weriftClientToBsslServer({
      logName: "mldsa44-werift-client-rsa-server",
      weriftOptions,
    });

    // Assert: 共通の署名方式がなく、BoringSSL が handshake_failure で中断する
    await expect(connecting).rejects.toThrow(/HandshakeFailure/);
  }, 25_000);
});

if (!hasHarness && !requireHarness) {
  test("boringssl harness skipped (build tests/e2e/boringssl/dtls13_echo)", () => {
    // Arrange: 前提を準備する
    console.info(
      "[boringssl] skipped: run fetch-and-build-boringssl.sh " +
        `(pin ${BORINGSSL_PIN_REVISION}). bssl tool present=${!!bsslPath}`,
    );
    expect(hasHarness).toBe(false);
  });
}
