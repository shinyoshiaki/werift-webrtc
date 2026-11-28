import { describe, expect, test } from "vitest";
import { DtlsAlertError } from "../../src";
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
  mismatchedKeyPem,
  observeDtlsPair,
  sentRecords,
  waitUntil,
} from "../utils";

/**
 * DTLS 1.2 peer authentication (ticket defects A, B): the ServerKeyExchange and
 * CertificateVerify signatures must be verified with the peer certificate
 * key before the handshake continues.
 */

/** The single local DtlsAlertError reported on onError, or undefined. */
const localAlert = (errors: Error[]) => {
  const alerts = errors.filter(
    (e): e is DtlsAlertError =>
      e instanceof DtlsAlertError && e.source === "local",
  );
  return alerts.length === 1 && errors.length === 1 ? alerts[0] : undefined;
};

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

  test("certificateRequest without a verifier refuses an empty client Certificate → server handshake_failure", async () => {
    // Arrange: verifier なしの certificateRequest server と、空の Certificate を送り CV を省く client
    const pair = createDtlsPair({ server: { certificateRequest: true } });
    const seen = observeDtlsPair(pair);
    const client = pair.client as any;
    const handleHandshakes = client.onHandleHandshakes;
    client.onHandleHandshakes = async (...args: any[]) => {
      const flight5 = client.flight5;
      if (flight5) {
        flight5.sendCertificate = () =>
          flight5.createPacket([new Certificate([])]);
        flight5.sendCertificateVerify = () => undefined;
      }
      return handleHandshakes(...args);
    };

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.serverErrors.length > 0);

    // Assert: 証明書の所有証明がないため server は handshake_failure で失敗し、接続しない
    expect(localAlert(seen.serverErrors)?.description).toBe(
      AlertDesc.HandshakeFailure,
    );
    expect(seen.serverConnected).toBe(false);
    expect(seen.clientConnected).toBe(false);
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
