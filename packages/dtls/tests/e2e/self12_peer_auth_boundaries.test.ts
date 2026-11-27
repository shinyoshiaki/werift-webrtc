import { X509Certificate } from "crypto";
import { describe, expect, test } from "vitest";
import { DtlsAlertError } from "../../src";
import { HandshakeType } from "../../src/handshake/const";
import { Certificate } from "../../src/handshake/message/certificate";
import { CertificateVerify } from "../../src/handshake/message/client/certificateVerify";
import { AlertDesc, ContentType } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { parsePacket } from "../../src/record/receive";
import { ecdsaP256CertPem } from "../fixture";
import {
  createDtlsPair,
  createHandshakeRecord,
  createReplayWindowImpairment,
  hugeCertificateOptions,
  largeCertificateOptions,
  observeDtlsPair,
  sentRecordNumbers,
  sentRecords,
  waitUntil,
} from "../utils";

/**
 * DTLS 1.2 peer-authentication boundaries: pre-cookie input keeps no server
 * state (RFC 6347 §4.2.1), a client flight with a missing message fails with
 * a fatal alert, and large flights are sent in datagrams within the MTU
 * (RFC 6347 §4.1.1.1).
 */

/** The single local DtlsAlertError reported on onError, or undefined. */
const localAlert = (errors: Error[]) => {
  const alerts = errors.filter(
    (e): e is DtlsAlertError =>
      e instanceof DtlsAlertError && e.source === "local",
  );
  return alerts.length === 1 && errors.length === 1 ? alerts[0] : undefined;
};

/** Plaintext Flight5-style records an off-path sender injects before any cookie. */
const preCookieInjection = () => {
  const certificate = new Certificate([
    new X509Certificate(ecdsaP256CertPem).raw,
  ]);
  certificate.messageSeq = 2;
  const certificateVerify = new CertificateVerify(0x0403, Buffer.alloc(70, 1));
  certificateVerify.messageSeq = 4;
  return [
    createHandshakeRecord(certificate.toFragment()),
    createHandshakeRecord(certificateVerify.toFragment()),
  ];
};

describe("e2e/self12 peer auth: pre-cookie input", () => {
  test("a Certificate injected before the cookie reaches neither the verifier nor the transcript", async () => {
    // Arrange: 証明書を検証する certificateRequest の server に、cookie 前の Certificate / CV を注入する
    const verified: string[] = [];
    const genuine = new X509Certificate(largeCertificateOptions().cert)
      .fingerprint256;
    const pair = createDtlsPair({
      server: {
        certificateRequest: true,
        verifyRemoteCertificate: (der) => {
          const fp = new X509Certificate(der).fingerprint256;
          verified.push(fp);
          return fp === genuine;
        },
      },
      client: largeCertificateOptions(),
    });
    const seen = observeDtlsPair(pair);
    for (const record of preCookieInjection()) {
      pair.serverTransport.onData(record, pair.clientTransport.address);
    }
    await new Promise((r) => setTimeout(r, 50));
    const cachedBefore = Object.keys((pair.server as any).dtls.handshakeCache);

    // Act: 続けて正規の client が接続する
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 8000);

    // Assert: 注入は状態を変えず（キャッシュ・検証なし）、正規の client が接続する
    expect(cachedBefore).toEqual([]);
    expect(verified).toEqual([genuine]);
    expect(seen.serverConnected).toBe(true);
    expect(seen.clientConnected).toBe(true);
    expect(seen.serverErrors).toEqual([]);
    expect(seen.clientErrors).toEqual([]);
  });

  test("without a verifier, pre-cookie Flight5 messages do not fail the next genuine handshake", async () => {
    // Arrange: 証明書を要求しない server に、cookie 前の Certificate / CV を注入する
    const pair = createDtlsPair();
    const seen = observeDtlsPair(pair);
    for (const record of preCookieInjection()) {
      pair.serverTransport.onData(record, pair.clientTransport.address);
    }
    await new Promise((r) => setTimeout(r, 50));

    // Act: 続けて正規の client が接続する
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 8000);

    // Assert: 余分なメッセージとして判定されず、両側が接続する
    expect(seen.serverConnected).toBe(true);
    expect(seen.clientConnected).toBe(true);
    expect(seen.serverErrors).toEqual([]);
  });
});

describe("e2e/self12 peer auth: missing message in the client flight", () => {
  test("a CertificateVerify gap that retransmissions never fill → server handshake_failure alert", async () => {
    // Arrange: certificateRequest の server へ、client の CertificateVerify を毎回落として届ける
    //（message_seq に欠番が残り、暗号化 Finished は届く）
    const pair = createDtlsPair({ server: { certificateRequest: true } });
    pair.clientTransport.impair = (data) =>
      parsePacket(data).some(
        (p) =>
          p.recordLayerHeader.contentType === ContentType.handshake &&
          p.recordLayerHeader.epoch === 0 &&
          FragmentedHandshake.deSerialize(p.fragment).msg_type ===
            HandshakeType.certificate_verify_15,
      )
        ? []
        : [data];
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始し、再送の猶予が尽きるまで待つ
    void pair.client.connect();
    await waitUntil(() => seen.serverErrors.length > 0, 10_000);
    await waitUntil(() => seen.clientErrors.length > 0, 2000);

    // Assert: server はローカル DtlsAlertError を 1 回だけ通知し、
    // client は handshake_failure の fatal alert を受け取り、どちらも接続しない
    expect(localAlert(seen.serverErrors)?.description).toBe(
      AlertDesc.HandshakeFailure,
    );
    const remote = seen.clientErrors[0] as DtlsAlertError;
    expect(remote).toBeInstanceOf(DtlsAlertError);
    expect(remote.source).toBe("remote");
    expect(remote.description).toBe(AlertDesc.HandshakeFailure);
    expect(seen.serverConnected).toBe(false);
    expect(seen.clientConnected).toBe(false);
  }, 20_000);
});

describe("e2e/self12 peer auth: datagram size", () => {
  test.each([
    [undefined, 1200],
    [600, 600],
  ] as const)(
    "a large certificate in both roles is sent in datagrams within mtu=%s (limit %s bytes)",
    async (mtu, limit) => {
      // Arrange: 両側に分割が必要な大きな証明書を設定し、相互認証する
      const pair = createDtlsPair({
        server: {
          ...largeCertificateOptions(),
          certificateRequest: true,
          ...(mtu ? { mtu } : {}),
        },
        client: { ...largeCertificateOptions(), ...(mtu ? { mtu } : {}) },
      });
      const seen = observeDtlsPair(pair);

      // Act: 接続する
      void pair.client.connect();
      await waitUntil(() => seen.clientConnected && seen.serverConnected, 8000);

      // Assert: 両側が接続し、送信した全 datagram が上限以下で、Certificate は複数レコードに分割される
      expect(seen.serverConnected).toBe(true);
      expect(seen.clientConnected).toBe(true);
      for (const t of [pair.clientTransport, pair.serverTransport]) {
        expect(Math.max(...t.sent.map((d) => d.length))).toBeLessThanOrEqual(
          limit,
        );
        const certificateRecords = sentRecords(t.sent)
          .filter(
            (r) => r.contentType === ContentType.handshake && r.epoch === 0,
          )
          .filter(
            (r) =>
              FragmentedHandshake.deSerialize(r.fragment).msg_type ===
              HandshakeType.certificate_11,
          );
        expect(certificateRecords.length).toBeGreaterThan(1);
      }
    },
  );
});

describe("e2e/self12 peer auth: record size and numbering limits", () => {
  test("a HelloVerifyRequest split by a small mtu gets one record sequence number per record", async () => {
    // Arrange: mtu=100 の両側、server → client に replay window を持たせる
    const pair = createDtlsPair({ server: { mtu: 100 }, client: { mtu: 100 } });
    const window = createReplayWindowImpairment();
    pair.serverTransport.impair = window.impair;
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 8000);

    // Assert: HelloVerifyRequest は複数レコードに分割され、server の全レコード番号が一意で、
    // replay window で何も捨てられずに接続する
    const hvrRecords = sentRecords(pair.serverTransport.sent)
      .filter((r) => r.contentType === ContentType.handshake && r.epoch === 0)
      .filter(
        (r) =>
          FragmentedHandshake.deSerialize(r.fragment).msg_type ===
          HandshakeType.hello_verify_request_3,
      );
    expect(hvrRecords.length).toBeGreaterThan(1);
    const numbers = sentRecordNumbers(pair.serverTransport.sent);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(window.discarded).toEqual([]);
    expect(seen.clientConnected).toBe(true);
    expect(seen.serverConnected).toBe(true);
  });

  test("a certificate over 16 KiB with mtu=20000 is split into records of at most 2^14 plaintext bytes", async () => {
    // Arrange: 16 KiB を超える DER 証明書を両側に設定し、mtu を 20000 にする
    const huge = hugeCertificateOptions();
    expect(new X509Certificate(huge.cert).raw.length).toBeGreaterThan(16_384);
    const pair = createDtlsPair({
      server: { ...huge, certificateRequest: true, mtu: 20_000 },
      client: { ...huge, mtu: 20_000 },
    });
    const seen = observeDtlsPair(pair);

    // Act: 接続する
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 10_000);

    // Assert: 両側が接続し、平文レコードの本体はすべて 2^14 byte 以下で、Certificate は複数レコードになる
    expect(seen.serverConnected).toBe(true);
    expect(seen.clientConnected).toBe(true);
    for (const t of [pair.clientTransport, pair.serverTransport]) {
      const records = sentRecords(t.sent);
      expect(
        Math.max(
          ...records.filter((r) => r.epoch === 0).map((r) => r.fragment.length),
        ),
      ).toBeLessThanOrEqual(16_384);
      expect(
        records
          .filter(
            (r) => r.contentType === ContentType.handshake && r.epoch === 0,
          )
          .filter(
            (r) =>
              FragmentedHandshake.deSerialize(r.fragment).msg_type ===
              HandshakeType.certificate_11,
          ).length,
      ).toBeGreaterThan(1);
    }
  }, 20_000);
});
