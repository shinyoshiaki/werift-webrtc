import { describe, expect, test, vi } from "vitest";
import type { DtlsAlertError } from "../../src";
import type { HashAlgorithm } from "../../src/cipher/const";
import {
  CLIENT_SENT_NO_CERTIFICATE,
  SERVER_SENT_NO_CERTIFICATE,
} from "../../src/cipher/signature12";
import { Flight4 } from "../../src/flight/server/flight4";
import { HandshakeType } from "../../src/handshake/const";
import { Certificate } from "../../src/handshake/message/certificate";
import { AlertDesc, ContentType } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { parsePacket } from "../../src/record/receive";
import { DtlsVersion } from "../../src/version";
import {
  certificateOptions,
  createDtlsPair,
  createHandshakeTamper,
  flipByte,
  localAlert,
  mismatchedKeyPem,
  observeDtlsPair,
  rsaCertificateOptionsOfSize,
  sentRecords,
  waitUntil,
} from "../utils";

/**
 * DTLS 1.2 peer authentication (ticket defects A, B): the ServerKeyExchange and
 * CertificateVerify signatures must be verified with the peer certificate
 * key before the handshake continues.
 */

/** Byte offset of the ServerKeyExchange signature (after params + 2 + 2). */
const skeSignatureOffset = (body: Buffer) => 4 + body[3] + 4;

describe("e2e/self12 peer auth: ServerKeyExchange signature (client)", () => {
  test.each(["rsa", "ec"] as const)(
    "server key does not match its %s certificate → client decrypt_error, no Flight5",
    async (type) => {
      // Arrange: server の証明書と秘密鍵を不一致にする（SKE 署名が別鍵）
      const server = certificateOptions(type);
      const pair = createDtlsPair({
        server: { ...server, key: mismatchedKeyPem(type) },
      });
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect();
      await waitUntil(() => seen.clientErrors.length > 0);

      // Assert: client が decrypt_error で 1 回だけ失敗し、どちらも接続しない
      expect(localAlert(seen.clientErrors)?.description).toBe(
        AlertDesc.DecryptError,
      );
      expect(seen.clientConnected).toBe(false);
      expect(pair.client.connected).toBe(false);
      // Assert: client は Flight5（ChangeCipherSpec / ClientKeyExchange）を送らない
      const sent = sentRecords(pair.clientTransport.sent);
      expect(
        sent.some((r) => r.contentType === ContentType.changeCipherSpec),
      ).toBe(false);
      // Assert: server は alert を受けて失敗し、接続しない
      await waitUntil(() => seen.serverErrors.length > 0);
      expect(seen.serverConnected).toBe(false);
    },
  );

  test.each([
    ["ECDHE public key", (body: Buffer) => flipByte(body, 5)],
    ["signature", (body: Buffer) => flipByte(body, -1)],
  ] as const)(
    "MITM rewrites the ServerKeyExchange %s → client decrypt_error",
    async (_name, mutate) => {
      // Arrange: server → client の SKE を中間者が 1 バイト改ざんする
      const pair = createDtlsPair();
      pair.serverTransport.impair = createHandshakeTamper({
        msgType: HandshakeType.server_key_exchange_12,
        mutate,
      });
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect();
      await waitUntil(() => seen.clientErrors.length > 0);

      // Assert: client は decrypt_error で失敗し、接続しない
      expect(localAlert(seen.clientErrors)?.description).toBe(
        AlertDesc.DecryptError,
      );
      expect(seen.clientConnected).toBe(false);
      expect(seen.serverConnected).toBe(false);
    },
  );

  test("ServerKeyExchange signature algorithm not offered → client illegal_parameter", async () => {
    // Arrange: SKE の hash を sha384(5) に書き換える（client は提示していない）
    const pair = createDtlsPair();
    pair.serverTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.server_key_exchange_12,
      mutate: (body) => {
        const copy = Buffer.from(body);
        copy[skeSignatureOffset(body) - 4] = 5;
        return copy;
      },
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientErrors.length > 0);

    // Assert: client は illegal_parameter で失敗する
    expect(localAlert(seen.clientErrors)?.description).toBe(
      AlertDesc.IllegalParameter,
    );
    expect(seen.clientConnected).toBe(false);
  });

  test.each([
    {
      name: "unsupported curve secp384r1",
      curve: 24,
      client: {},
    },
    {
      name: "supported x25519 the dual-stack client did not offer",
      curve: 29,
      client: {
        protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
        namedGroups: [23],
      },
    },
  ])(
    "ServerKeyExchange named curve not in the offered supported_groups ($name) → client illegal_parameter",
    async ({ curve, client }) => {
      // Arrange: SKE の named curve を client が提示していない値に書き換える
      const pair = createDtlsPair({
        client: client as any,
        server: { protocolVersions: [DtlsVersion.V1_2] },
      });
      pair.serverTransport.impair = createHandshakeTamper({
        msgType: HandshakeType.server_key_exchange_12,
        mutate: (body) => {
          const copy = Buffer.from(body);
          copy.writeUInt16BE(curve, 1);
          return copy;
        },
      });
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(() => seen.clientErrors.length > 0);

      // Assert: client は提示外の curve を illegal_parameter で拒否し、接続しない
      expect(localAlert(seen.clientErrors)?.description).toBe(
        AlertDesc.IllegalParameter,
      );
      expect(seen.clientConnected).toBe(false);
      // Assert: client は Flight5（ChangeCipherSpec）を送らない
      expect(
        sentRecords(pair.clientTransport.sent).some(
          (r) => r.contentType === ContentType.changeCipherSpec,
        ),
      ).toBe(false);
    },
  );

  test("ServerKeyExchange signature algorithm does not match the certificate key → client illegal_parameter", async () => {
    // Arrange: RSA 証明書の server の SKE で signature を ecdsa(3) に書き換える
    const pair = createDtlsPair();
    pair.serverTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.server_key_exchange_12,
      mutate: (body) => {
        const copy = Buffer.from(body);
        copy[skeSignatureOffset(body) - 3] = 3;
        return copy;
      },
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientErrors.length > 0);

    // Assert: client は illegal_parameter で失敗する
    expect(localAlert(seen.clientErrors)?.description).toBe(
      AlertDesc.IllegalParameter,
    );
    expect(seen.clientConnected).toBe(false);
  });

  test("cipher suite does not match the server certificate key → client unsupported_certificate", async () => {
    // Arrange: RSA 証明書なのに ServerHello の suite を ECDHE_ECDSA(0xc02b) に書き換える
    const pair = createDtlsPair();
    pair.serverTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.server_hello_2,
      mutate: (body) => {
        const copy = Buffer.from(body);
        const suiteOffset = 2 + 32 + 1 + body[34];
        copy.writeUInt16BE(0xc02b, suiteOffset);
        return copy;
      },
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientErrors.length > 0);

    // Assert: client は unsupported_certificate で失敗する
    expect(localAlert(seen.clientErrors)?.description).toBe(
      AlertDesc.UnsupportedCertificate,
    );
    expect(seen.clientConnected).toBe(false);
  });

  test("dual-stack client [1.3, 1.2] falling back to a 1.2 server verifies the ServerKeyExchange", async () => {
    // Arrange: dual-stack client × 1.2-only server、server の秘密鍵が証明書と不一致
    const pair = createDtlsPair({
      client: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
      server: { key: mismatchedKeyPem("rsa") },
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientErrors.length > 0);

    // Assert: 1.2 にフォールバックした client も decrypt_error で失敗する
    expect(localAlert(seen.clientErrors)?.description).toBe(
      AlertDesc.DecryptError,
    );
    expect(seen.clientConnected).toBe(false);
    expect(seen.serverConnected).toBe(false);
  });
});

describe("e2e/self12 peer auth: CertificateVerify signature (server)", () => {
  test.each(["rsa", "ec"] as const)(
    "client key does not match its %s certificate → server decrypt_error, no Flight6",
    async (type) => {
      // Arrange: certificateRequest の server と、証明書と秘密鍵が不一致の client
      const client = certificateOptions(type);
      const pair = createDtlsPair({
        client: { ...client, key: mismatchedKeyPem(type) },
        server: { certificateRequest: true },
      });
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect();
      await waitUntil(() => seen.serverErrors.length > 0);

      // Assert: server が decrypt_error で 1 回だけ失敗し、接続しない
      expect(localAlert(seen.serverErrors)?.description).toBe(
        AlertDesc.DecryptError,
      );
      expect(seen.serverConnected).toBe(false);
      // Assert: server は Flight6（ChangeCipherSpec + Finished）を送らない
      const sent = sentRecords(pair.serverTransport.sent);
      expect(
        sent.some((r) => r.contentType === ContentType.changeCipherSpec),
      ).toBe(false);
      // Assert: client も接続しない
      await waitUntil(() => seen.clientErrors.length > 0);
      expect(seen.clientConnected).toBe(false);
    },
  );

  test("MITM rewrites the CertificateVerify signature → server decrypt_error", async () => {
    // Arrange: client → server の CV 署名を 1 バイト改ざんする
    const pair = createDtlsPair({ server: { certificateRequest: true } });
    pair.clientTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.certificate_verify_15,
      mutate: (body) => flipByte(body, -1),
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.serverErrors.length > 0);

    // Assert: server は decrypt_error で失敗し、どちらも接続しない
    expect(localAlert(seen.serverErrors)?.description).toBe(
      AlertDesc.DecryptError,
    );
    expect(seen.serverConnected).toBe(false);
    expect(seen.clientConnected).toBe(false);
  });

  test("CertificateVerify algorithm outside CertificateRequest → server illegal_parameter", async () => {
    // Arrange: CV の algorithm を rsa_pss_rsae_sha256(0x0804) に書き換える（CR に含まれない）
    const pair = createDtlsPair({ server: { certificateRequest: true } });
    pair.clientTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.certificate_verify_15,
      mutate: (body) => {
        const copy = Buffer.from(body);
        copy.writeUInt16BE(0x0804, 0);
        return copy;
      },
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.serverErrors.length > 0);

    // Assert: server は illegal_parameter で失敗する
    expect(localAlert(seen.serverErrors)?.description).toBe(
      AlertDesc.IllegalParameter,
    );
    expect(seen.serverConnected).toBe(false);
  });

  test("client sends a Certificate without CertificateVerify → server handshake_failure", async () => {
    // Arrange: client の Flight5 から CertificateVerify を省く（message_seq は詰まる）
    const pair = createDtlsPair({ server: { certificateRequest: true } });
    const seen = observeDtlsPair(pair);
    const client = pair.client as any;
    const handleHandshakes = client.onHandleHandshakes;
    client.onHandleHandshakes = async (...args: any[]) => {
      if (client.flight5)
        client.flight5.sendCertificateVerify = () => undefined;
      return handleHandshakes(...args);
    };

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.serverErrors.length > 0);

    // Assert: server は handshake_failure で失敗し、接続しない
    expect(localAlert(seen.serverErrors)?.description).toBe(
      AlertDesc.HandshakeFailure,
    );
    expect(seen.serverConnected).toBe(false);
    expect(seen.clientConnected).toBe(false);
  });

  test.each([false, true])(
    "a client without a certificate answers a CertificateRequest with an empty Certificate; the server fails it with handshake_failure (verifier: %s)",
    async (withVerifier) => {
      // Arrange: certificateRequest の server（verifier あり／なし）と、証明書・鍵のない client
      const verified: Buffer[] = [];
      const pair = createDtlsPair({
        client: { cert: undefined, key: undefined },
        server: {
          certificateRequest: true,
          verifyRemoteCertificate: withVerifier
            ? (certificate) => {
                verified.push(certificate);
                return true;
              }
            : undefined,
        },
      });
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect();
      await waitUntil(() => seen.serverErrors.length > 0);

      // Assert: client は空の Certificate を送り、CertificateVerify を送らない（RFC 5246 §7.4.6）
      const handshakes = sentRecords(pair.clientTransport.sent).filter(
        (r) => r.contentType === ContentType.handshake && r.epoch === 0,
      );
      const certificates = handshakes.filter(
        (r) => r.fragment[0] === HandshakeType.certificate_11,
      );
      expect(certificates.length).toBeGreaterThan(0);
      for (const r of certificates) {
        expect(
          Certificate.deSerialize(r.fragment.subarray(12)).certificateList,
        ).toEqual([]);
      }
      expect(
        handshakes.some(
          (r) => r.fragment[0] === HandshakeType.certificate_verify_15,
        ),
      ).toBe(false);
      // Assert: verifier の有無にかかわらず server は同じ handshake_failure と理由で失敗し、
      // verifier は呼ばれず、どちらも接続しない
      const alert = localAlert(seen.serverErrors);
      expect(alert?.description).toBe(AlertDesc.HandshakeFailure);
      expect((alert?.reason as Error | undefined)?.message).toBe(
        CLIENT_SENT_NO_CERTIFICATE,
      );
      expect(verified).toEqual([]);
      expect(seen.serverConnected).toBe(false);
      expect(seen.clientConnected).toBe(false);
    },
  );

  test.each([false, true])(
    "an empty server Certificate fails with handshake_failure, with and without a verifier (verifier: %s)",
    async (withVerifier) => {
      // Arrange: 空の Certificate を送る server と、verifier あり／なしの client
      const verified: Buffer[] = [];
      const pair = createDtlsPair({
        client: {
          verifyRemoteCertificate: withVerifier
            ? (certificate) => {
                verified.push(certificate);
                return true;
              }
            : undefined,
        },
      });
      const spy = vi
        .spyOn(Flight4.prototype as any, "sendCertificate")
        .mockImplementation(function (this: any) {
          return this.createPacket([new Certificate([])]);
        });
      const seen = observeDtlsPair(pair);

      try {
        // Act: ハンドシェイクを開始する
        void pair.client.connect().catch(() => {});
        await waitUntil(() => seen.clientErrors.length > 0);

        // Assert: verifier の有無にかかわらず client は同じ handshake_failure と理由で失敗し、
        // verifier は呼ばれず、Flight5 を送らない
        const alert = localAlert(seen.clientErrors);
        expect(alert?.description).toBe(AlertDesc.HandshakeFailure);
        expect((alert?.reason as Error | undefined)?.message).toBe(
          SERVER_SENT_NO_CERTIFICATE,
        );
        expect(verified).toEqual([]);
        expect(
          sentRecords(pair.clientTransport.sent).some(
            (r) =>
              r.contentType === ContentType.handshake &&
              r.fragment[0] === HandshakeType.client_key_exchange_16,
          ),
        ).toBe(false);
        expect(seen.clientConnected).toBe(false);
      } finally {
        spy.mockRestore();
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
  );

  test("certificateRequest with a verifier fails a client flight without a Certificate like without one (handshake_failure)", async () => {
    // Arrange: verifier ありの certificateRequest server と、Certificate と CV を省く client
    const verified: Buffer[] = [];
    const pair = createDtlsPair({
      server: {
        certificateRequest: true,
        verifyRemoteCertificate: (certificate) => {
          verified.push(certificate);
          return true;
        },
      },
    });
    const seen = observeDtlsPair(pair);
    const client = pair.client as any;
    const handleHandshakes = client.onHandleHandshakes;
    client.onHandleHandshakes = async (...args: any[]) => {
      const flight5 = client.flight5;
      if (flight5) {
        flight5.sendCertificate = () => undefined;
        flight5.sendCertificateVerify = () => undefined;
      }
      return handleHandshakes(...args);
    };

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.serverErrors.length > 0);

    // Assert: bad_certificate ではなく、verifier なしと同じ handshake_failure（理由つき）で失敗する
    const alert = localAlert(seen.serverErrors);
    expect(alert?.description).toBe(AlertDesc.HandshakeFailure);
    expect(alert?.reason).toBeInstanceOf(Error);
    expect(verified).toEqual([]);
    expect(seen.serverConnected).toBe(false);
  });
});

describe("e2e/self12 peer auth: malformed ServerKeyExchange (client)", () => {
  test.each([
    [
      "truncated signature",
      (body: Buffer) => body.subarray(0, body.length - 1),
    ],
    [
      "trailing byte",
      (body: Buffer) => Buffer.concat([body, Buffer.from([0])]),
    ],
    ["truncated public key", (body: Buffer) => body.subarray(0, 10)],
  ] as const)("%s → client decode_error", async (_name, mutate) => {
    // Arrange: 中間者が SKE の長さを壊す
    const pair = createDtlsPair();
    pair.serverTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.server_key_exchange_12,
      mutate,
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientErrors.length > 0);

    // Assert: client は decode_error の fatal alert とローカル DtlsAlertError で 1 回だけ失敗する
    expect(localAlert(seen.clientErrors)?.description).toBe(
      AlertDesc.DecodeError,
    );
    expect(seen.clientConnected).toBe(false);
    expect(
      sentRecords(pair.clientTransport.sent).some(
        (r) => r.contentType === ContentType.changeCipherSpec,
      ),
    ).toBe(false);
  });
});

/**
 * Policy (ticket §4): plaintext handshake messages before Finished carry no
 * authentication, so an injector that wins the race with a forged copy can
 * always abort the handshake (forged ServerHello / ClientKeyExchange, or by
 * dropping packets). werift stays fail-closed: the first copy of each
 * message is the one verified, a forged ServerKeyExchange / CertificateVerify
 * ends the handshake with decrypt_error, and the genuine copy arriving after
 * it never makes the handshake complete with unverified state.
 */
describe("e2e/self12 peer auth: forged copy that arrives before the genuine one (fail closed)", () => {
  /** Deliver a forged copy (signature byte flipped) right before the first genuine `msgType`. */
  const forgedFirst = (msgType: number) => {
    const tamper = createHandshakeTamper({
      msgType,
      mutate: (body) => flipByte(body, -1),
    });
    let injected = false;
    let genuineDelivered = 0;
    return {
      impair: (data: Buffer) => {
        const carries = parsePacket(data).some(
          (p) =>
            p.recordLayerHeader.contentType === ContentType.handshake &&
            p.recordLayerHeader.epoch === 0 &&
            FragmentedHandshake.deSerialize(p.fragment).msg_type === msgType,
        );
        if (!carries) return [data];
        genuineDelivered += 1;
        if (injected) return [data];
        injected = true;
        return [...tamper(data), data];
      },
      stats: () => ({ injected, genuineDelivered }),
    };
  };

  test("a forged ServerKeyExchange ahead of the genuine one → client decrypt_error, never connected", async () => {
    // Arrange: server → client で、正規の SKE の直前に署名を改ざんした偽の SKE を 1 回だけ届ける
    const pair = createDtlsPair();
    const attack = forgedFirst(HandshakeType.server_key_exchange_12);
    pair.serverTransport.impair = attack.impair;
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始し、失敗後もしばらく待つ
    void pair.client.connect();
    await waitUntil(() => seen.clientErrors.length > 0);
    await new Promise((r) => setTimeout(r, 300));

    // Assert: 正規の SKE も届いているが、先着の偽物で fail-closed（decrypt_error）となり、
    // どちらも接続しない
    expect(attack.stats()).toEqual({ injected: true, genuineDelivered: 1 });
    expect(localAlert(seen.clientErrors)?.description).toBe(
      AlertDesc.DecryptError,
    );
    expect(seen.clientConnected).toBe(false);
    expect(seen.serverConnected).toBe(false);
  });

  test("a forged CertificateVerify ahead of the genuine one → server decrypt_error, never connected", async () => {
    // Arrange: client → server で、正規の CV の直前に署名を改ざんした偽の CV を 1 回だけ届ける
    const pair = createDtlsPair({ server: { certificateRequest: true } });
    const attack = forgedFirst(HandshakeType.certificate_verify_15);
    pair.clientTransport.impair = attack.impair;
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始し、失敗後もしばらく待つ
    void pair.client.connect();
    await waitUntil(() => seen.serverErrors.length > 0);
    await new Promise((r) => setTimeout(r, 300));

    // Assert: 正規の CV も届いているが、先着の偽物で fail-closed となり、Flight6 を送らず接続しない
    expect(attack.stats().injected).toBe(true);
    expect(attack.stats().genuineDelivered).toBeGreaterThanOrEqual(1);
    expect(localAlert(seen.serverErrors)?.description).toBe(
      AlertDesc.DecryptError,
    );
    expect(seen.serverConnected).toBe(false);
    expect(seen.clientConnected).toBe(false);
    expect(
      sentRecords(pair.serverTransport.sent).some(
        (r) => r.contentType === ContentType.changeCipherSpec,
      ),
    ).toBe(false);
  });
});

/**
 * pion/dtls v3.1.13 / v3.1.14 と同種の修正: 大きすぎる RSA 鍵（GHSA-jp25-wc3w-p9xp）、
 * 空の証明書エントリ、要求していないクライアント証明書。
 */
describe("e2e/self12 peer auth: peer certificate limits", () => {
  test("a peer RSA key over 8192 bits is refused before its signature is verified", async () => {
    // Arrange: 8200 bit の RSA 鍵の証明書を持つ server / client（相手はそれぞれ通常の証明書）
    const oversized = rsaCertificateOptionsOfSize(8200);
    const toClient = createDtlsPair({ server: oversized });
    const toServer = createDtlsPair({
      server: { certificateRequest: true },
      client: oversized,
    });
    const seenByClient = observeDtlsPair(toClient);
    const seenByServer = observeDtlsPair(toServer);

    // Act: どちらのペアもハンドシェイクを開始する
    void toClient.client.connect().catch(() => {});
    void toServer.client.connect().catch(() => {});
    await waitUntil(
      () =>
        seenByClient.clientErrors.length > 0 &&
        seenByServer.serverErrors.length > 0,
      10_000,
    );

    // Assert: 相手の鍵を受け取った側が unsupported_certificate で失敗し、接続しない
    expect(localAlert(seenByClient.clientErrors)?.description).toBe(
      AlertDesc.UnsupportedCertificate,
    );
    expect(localAlert(seenByServer.serverErrors)?.description).toBe(
      AlertDesc.UnsupportedCertificate,
    );
    expect(seenByClient.clientConnected || seenByServer.serverConnected).toBe(
      false,
    );
  }, 30_000);

  test("a peer RSA key of exactly 8192 bits is accepted", async () => {
    // Arrange: 8192 bit（上限ちょうど）の RSA 鍵の証明書を持つ server
    const pair = createDtlsPair({ server: rsaCertificateOptionsOfSize(8192) });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});
    await waitUntil(
      () =>
        (seen.clientConnected && seen.serverConnected) ||
        seen.clientErrors.length > 0,
      10_000,
    );

    // Assert: 上限ちょうどの鍵では接続する
    expect(seen.clientErrors).toEqual([]);
    expect(seen.clientConnected).toBe(true);
  }, 30_000);

  test.each(["client", "server"] as const)(
    "a Certificate with an empty certificate entry fails with decode_error (both roles: %s receives it)",
    async (receiver) => {
      // Arrange: 受け取る側へ向かう Certificate を、長さ 0 のエントリ 1 つだけの本文に書き換える
      const verified: Buffer[] = [];
      const pair = createDtlsPair({
        server: {
          certificateRequest: true,
          verifyRemoteCertificate: (c) => (verified.push(c), true),
        },
        client: { verifyRemoteCertificate: (c) => (verified.push(c), true) },
      });
      const sender =
        receiver === "client" ? pair.serverTransport : pair.clientTransport;
      sender.impair = createHandshakeTamper({
        msgType: HandshakeType.certificate_11,
        mutate: () => Buffer.from([0, 0, 3, 0, 0, 0]),
      });
      const seen = observeDtlsPair(pair);
      const errorsOf = () =>
        receiver === "client" ? seen.clientErrors : seen.serverErrors;

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(() => errorsOf().length > 0, 10_000);

      // Assert: 受け取った側が decode_error で失敗し、空の証明書は verifyRemoteCertificate に渡らない
      expect(localAlert(errorsOf())?.description).toBe(AlertDesc.DecodeError);
      expect(verified.every((c) => c.length > 0)).toBe(true);
      expect(seen.clientConnected || seen.serverConnected).toBe(false);
    },
  );

  test("an unrequested client Certificate fails with unexpected_message before verifyRemoteCertificate", async () => {
    // Arrange: certificateRequest なしの server と、CertificateRequest を受けたかのように
    // Certificate / CertificateVerify を送る client
    let verifierCalls = 0;
    const pair = createDtlsPair({
      server: {
        verifyRemoteCertificate: () => {
          verifierCalls++;
          return true;
        },
      },
    });
    const clientDtls = (pair.client as any).dtls;
    clientDtls.requestedCertificateTypes = [1, 64];
    clientDtls.requestedSignatureAlgorithms = [{ hash: 4, signature: 1 }];
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});
    await waitUntil(() => seen.serverErrors.length > 0, 10_000);

    // Assert: server は要求していない証明書を unexpected_message で拒否し、
    // verifyRemoteCertificate も呼ばずに接続しない
    expect(localAlert(seen.serverErrors)?.description).toBe(
      AlertDesc.UnexpectedMessage,
    );
    expect(verifierCalls).toBe(0);
    expect((pair.server as any).cipher.remoteCertificate).toBeUndefined();
    expect(seen.serverConnected).toBe(false);
  });
});

describe("e2e/self12 peer auth: CertificateRequest the client cannot satisfy", () => {
  /** CertificateRequest body: certificate_types, (hash, signature) pairs, no authorities. */
  const certificateRequestBody = (
    types: number[],
    pairs: [hash: number, signature: number][],
  ) =>
    Buffer.from([
      types.length,
      ...types,
      0,
      pairs.length * 2,
      ...pairs.flat(),
      0,
      0,
    ]);

  test.each([
    {
      name: "ecdsa certificate, only rsa_sign requested",
      client: certificateOptions("ec"),
      body: certificateRequestBody([1], [[4, 1]]),
    },
    {
      name: "rsa certificate, only sha384 signatures requested",
      client: certificateOptions("rsa"),
      body: certificateRequestBody([1, 64], [[5, 1]]),
    },
  ])(
    "a CertificateRequest that does not list this client's certificate type or signature algorithm fails with insufficient_security ($name)",
    async ({ client, body }) => {
      // Arrange: server の CertificateRequest を、client の証明書の種類または署名方式を含まない内容に書き換える
      const pair = createDtlsPair({
        server: { certificateRequest: true },
        client,
      });
      pair.serverTransport.impair = createHandshakeTamper({
        msgType: HandshakeType.certificate_request_13,
        mutate: () => body,
      });
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(() => seen.clientErrors.length > 0, 10_000);

      // Assert: client は Flight5 を送る前に insufficient_security で失敗する
      expect(localAlert(seen.clientErrors)?.description).toBe(
        AlertDesc.InsufficientSecurity,
      );
      expect(
        sentRecords(pair.clientTransport.sent).some(
          (r) => r.contentType === ContentType.changeCipherSpec,
        ),
      ).toBe(false);
      expect(seen.clientConnected).toBe(false);
    },
  );
});

describe("e2e/self12 peer auth: malformed handshake messages", () => {
  test.each([
    {
      receiver: "client" as const,
      msgType: HandshakeType.certificate_request_13,
      body: Buffer.from([5]),
    },
    {
      receiver: "server" as const,
      msgType: HandshakeType.client_key_exchange_16,
      body: Buffer.alloc(0),
    },
  ])(
    "a malformed handshake message fails with decode_error (both roles)",
    async ({ receiver, msgType, body }) => {
      // Arrange: 受け取る側へ向かうメッセージ（CertificateRequest / ClientKeyExchange）の本文を壊す
      const pair = createDtlsPair({ server: { certificateRequest: true } });
      const sender =
        receiver === "client" ? pair.serverTransport : pair.clientTransport;
      sender.impair = createHandshakeTamper({ msgType, mutate: () => body });
      const seen = observeDtlsPair(pair);
      const errorsOf = () =>
        receiver === "client" ? seen.clientErrors : seen.serverErrors;
      const peerErrorsOf = () =>
        receiver === "client" ? seen.serverErrors : seen.clientErrors;

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(
        () => errorsOf().length > 0 && peerErrorsOf().length > 0,
        10_000,
      );

      // Assert: 受け取った側は decode_error の fatal alert で失敗し（黙って終了しない）、
      // 相手はその alert を受けて再送を続けずに失敗する
      expect(localAlert(errorsOf())?.description).toBe(AlertDesc.DecodeError);
      const remote = peerErrorsOf()[0] as DtlsAlertError;
      expect(remote.source).toBe("remote");
      expect(remote.description).toBe(AlertDesc.DecodeError);
      expect(seen.clientConnected || seen.serverConnected).toBe(false);
    },
  );
});

describe("e2e/self12 peer auth: negotiation failure on an authenticated path", () => {
  test("a cookie-validated ClientHello without a common parameter fails with handshake_failure on an authenticated path", async () => {
    // Arrange: ICE 認証済み（authenticated-single-peer）の server と、共通の SRTP profile がない client
    const pair = createDtlsPair({
      server: {
        peerIdentityMode: "authenticated-single-peer",
        srtpProfiles: [7],
      },
      client: { srtpProfiles: [1] },
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});
    await waitUntil(
      () => seen.serverErrors.length > 0 && seen.clientErrors.length > 0,
      8000,
    );

    // Assert: server は handshake_failure の fatal alert で終了し（黙って終了しない）、
    // client はその alert を受けて再送を続けずに失敗する
    expect(localAlert(seen.serverErrors)?.description).toBe(
      AlertDesc.HandshakeFailure,
    );
    const remote = seen.clientErrors[0] as DtlsAlertError;
    expect(remote.source).toBe("remote");
    expect(remote.description).toBe(AlertDesc.HandshakeFailure);
  });
});

describe("e2e/self12 peer auth: configured signatureHash and the hash actually signed", () => {
  test("a signatureHash naming sha384 signs and advertises sha256 (both roles)", async () => {
    // Arrange: server / client とも signatureHash に sha384 を指定し、クライアント認証あり
    //（werift の DTLS 1.2 の署名は常に SHA-256）
    const sha384 = (type: "ec" | "rsa") => ({
      ...certificateOptions(type),
      signatureHash: {
        ...certificateOptions(type).signatureHash,
        hash: 5 as typeof HashAlgorithm.sha256_4, // sha384
      },
    });
    const pair = createDtlsPair({
      server: { ...sha384("rsa"), certificateRequest: true },
      client: sha384("ec"),
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});
    await waitUntil(
      () =>
        (seen.clientConnected && seen.serverConnected) ||
        seen.clientErrors.length + seen.serverErrors.length > 0,
      10_000,
    );

    // Assert: ServerKeyExchange / CertificateVerify は実際の署名（sha256）を名乗り、
    // 交渉・CertificateRequest の照合も sha256 で行われて両側が接続する
    expect(seen.clientErrors).toEqual([]);
    expect(seen.serverErrors).toEqual([]);
    expect(seen.clientConnected && seen.serverConnected).toBe(true);
  });
});

describe("e2e/self12 peer auth: invalid ECDHE public keys", () => {
  test.each(["server", "client"] as const)(
    "an invalid ECDHE public key fails with illegal_parameter (both roles: %s receives it)",
    async (receiver) => {
      // Arrange: 受け取る側に全ゼロの X25519 公開鍵を届ける。server が受け取る場合は
      // client の ClientKeyExchange を書き換え、client が受け取る場合は server の ECDHE
      // 鍵を全ゼロにして（署名は正しいまま）ServerKeyExchange を送らせる
      const pair = createDtlsPair();
      if (receiver === "server") {
        pair.clientTransport.impair = createHandshakeTamper({
          msgType: HandshakeType.client_key_exchange_16,
          mutate: () => Buffer.concat([Buffer.from([32]), Buffer.alloc(32)]),
        });
      } else {
        const cipher = (pair.server as any).cipher;
        let keyPair: unknown;
        Object.defineProperty(cipher, "localKeyPair", {
          configurable: true,
          get: () => keyPair,
          set: (v: { publicKey: Buffer }) => {
            keyPair = { ...v, publicKey: Buffer.alloc(v.publicKey.length) };
          },
        });
      }
      const seen = observeDtlsPair(pair);
      const errorsOf = () =>
        receiver === "client" ? seen.clientErrors : seen.serverErrors;
      const peerErrorsOf = () =>
        receiver === "client" ? seen.serverErrors : seen.clientErrors;

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(
        () => errorsOf().length > 0 && peerErrorsOf().length > 0,
        10_000,
      );

      // Assert: 受け取った側は illegal_parameter の fatal alert で失敗し（黙って終了しない）、
      // 相手はその alert を受けて失敗する
      expect(localAlert(errorsOf())?.description).toBe(
        AlertDesc.IllegalParameter,
      );
      const remote = peerErrorsOf()[0] as DtlsAlertError;
      expect(remote.source).toBe("remote");
      expect(remote.description).toBe(AlertDesc.IllegalParameter);
      expect(seen.clientConnected || seen.serverConnected).toBe(false);
    },
  );
});
