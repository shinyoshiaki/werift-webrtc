import { X509Certificate } from "crypto";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { DtlsAlertError, DtlsClient, DtlsServer, DtlsVersion } from "../../src";
import type { Dtls13Connection } from "../../src/engine/v1_3/connection";
import { HandshakeType } from "../../src/handshake/const";
import { Certificate } from "../../src/handshake/message/certificate";
import { CertificateVerify } from "../../src/handshake/message/client/certificateVerify";
import { createPlaintext } from "../../src/record/builder";
import { AlertDesc, ContentType } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { parsePacket } from "../../src/record/receive";
import { ecdsaP256CertPem } from "../fixture";
import {
  carriesClientHelloOnly,
  connectDtlsPair,
  createDtlsPair,
  createHandshakeRecord,
  createHandshakeTamper,
  createReplayWindowImpairment,
  deliverWithRxGeneration,
  hugeCertificateOptions,
  isChangeCipherSpecDatagram,
  isFlight6Datagram,
  largeCertificateOptions,
  localAlert,
  observeDtlsPair,
  sendEachRecordAlone,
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
    // 各 record を別の datagram で送る相手（CCS と Finished を分けて送る実装）を模す
    sendEachRecordAlone(pair.clientTransport);
    sendEachRecordAlone(pair.serverTransport);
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
  test("with the smallest mtu (60) the cookie exchange is sent whole and the HelloVerifyRequest echoes the ClientHello record number", async () => {
    // Arrange: mtu=60（下限）の両側にし、server → client に replay window を持たせる
    const pair = createDtlsPair({ server: { mtu: 60 }, client: { mtu: 60 } });
    const window = createReplayWindowImpairment();
    pair.serverTransport.impair = window.impair;
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 8000);

    // Assert: ClientHello と HelloVerifyRequest はそれぞれ 1 レコード（分割しない）で、
    // HelloVerifyRequest（60 byte）は mtu に収まる
    const recordsOf = (datagrams: Buffer[], type: number) =>
      sentRecords(datagrams)
        .filter((r) => r.contentType === ContentType.handshake && r.epoch === 0)
        .filter(
          (r) => FragmentedHandshake.deSerialize(r.fragment).msg_type === type,
        );
    const hellos = recordsOf(
      pair.clientTransport.sent,
      HandshakeType.client_hello_1,
    );
    const hvrs = recordsOf(
      pair.serverTransport.sent,
      HandshakeType.hello_verify_request_3,
    );
    expect(hvrs).toHaveLength(1);
    for (const r of [...hellos, ...hvrs]) {
      const f = FragmentedHandshake.deSerialize(r.fragment);
      expect(f.fragment_length).toBe(f.length);
    }
    expect(
      pair.serverTransport.sent.filter(
        (d) => recordsOf([d], HandshakeType.hello_verify_request_3).length > 0,
      )[0].length,
    ).toBeLessThanOrEqual(60);
    // Assert: HelloVerifyRequest は最初の ClientHello のレコード番号を返し（RFC 6347 §4.2.1）、
    // server の全レコード番号は一意で、replay window で何も捨てられずに接続する
    expect(hvrs[0].sequenceNumber).toBe(hellos[0].sequenceNumber);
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

describe("e2e/self12 peer auth: early data stats and minimum mtu", () => {
  test("earlyDataStats reports the records held and dropped before the server Finished", async () => {
    // Arrange: 保留上限 1 件の client。server の Flight6 を保留し、アプリデータを先に届ける
    const pair = createDtlsPair({ client: { maxEarlyAppDataRecords: 1 } });
    let held: Buffer[] | undefined = [];
    pair.serverTransport.impair = (data) => {
      if (held && isFlight6Datagram(data)) {
        held.push(data);
        return [];
      }
      return [data];
    };
    const seen = observeDtlsPair(pair);
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected);

    // Act: 27 byte と 11 byte のアプリデータを Finished より先に届ける
    await pair.server.send(Buffer.alloc(27, 1));
    await pair.server.send(Buffer.alloc(11, 2));
    await waitUntil(() => pair.client.earlyDataStats.droppedPackets > 0, 1000);
    const beforeFinished = pair.client.earlyDataStats;
    const release = held;
    held = undefined;
    for (const d of release)
      pair.clientTransport.onData(d, pair.serverTransport.address);
    await waitUntil(() => seen.clientConnected && seen.clientData.length > 0);

    // Assert: Finished 前は 1 件（27 byte）保留・1 件（11 byte）破棄と報告され、
    // 接続後は保留分が配送されて保留 0、破棄の累計は残る
    expect(beforeFinished).toEqual({
      bufferedPackets: 1,
      bufferedBytes: 27,
      droppedPackets: 1,
      droppedBytes: 11,
    });
    expect(seen.clientData.map((d) => d.length)).toEqual([27]);
    expect(pair.client.earlyDataStats).toEqual({
      bufferedPackets: 0,
      bufferedBytes: 0,
      droppedPackets: 1,
      droppedBytes: 11,
    });
  });

  test("mtu below the unfragmented HelloVerifyRequest (59) is rejected before sending", () => {
    // Arrange / Act / Assert: DTLS 1.2 で mtu=59 は client / server とも生成時に例外となる
    expect(() => createDtlsPair({ client: { mtu: 59 } })).toThrow(
      "mtu must be an integer of at least 60 bytes for DTLS 1.2",
    );
    expect(() => createDtlsPair({ server: { mtu: 59 } })).toThrow(
      "mtu must be an integer of at least 60 bytes for DTLS 1.2",
    );
  });

  test("mtu=60 connects over a path that drops datagrams larger than 60 bytes except the whole ClientHello", async () => {
    // Arrange: ClientHello（分割しない）以外で 60 byte を超える datagram を落とす経路と mtu=60 の両側
    const pair = createDtlsPair({ client: { mtu: 60 }, server: { mtu: 60 } });
    const oversized: number[] = [];
    for (const t of [pair.clientTransport, pair.serverTransport]) {
      t.impair = (data) => {
        if (data.length > 60 && !carriesClientHelloOnly(data)) {
          oversized.push(data.length);
          return [];
        }
        return [data];
      };
    }
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 15_000);

    // Assert: ClientHello 以外に上限を超える datagram は 1 つも送られず、両側が接続する
    expect(oversized).toEqual([]);
    expect(seen.clientConnected).toBe(true);
    expect(seen.serverConnected).toBe(true);
  }, 20_000);
});

/** Number of epoch>0 handshake (Finished) records in `data`. */
const finishedRecords = (data: Buffer) =>
  parsePacket(data).filter(
    (p) =>
      p.recordLayerHeader.contentType === ContentType.handshake &&
      p.recordLayerHeader.epoch > 0,
  ).length;

describe("e2e/self12 peer auth: held Finished, missing ServerHello, dual-stack numbering", () => {
  test("every 1-byte fragment of the server Finished arrives twice before the CCS → connected on the first CCS", async () => {
    // Arrange: server の Finished（12 byte）を 1 byte の 12 断片で送らせる。
    // 各断片を 2 回ずつ届け、全断片の後に最初の CCS を届ける
    const chunk = FragmentedHandshake.prototype.chunk;
    const spy = vi
      .spyOn(FragmentedHandshake.prototype, "chunk")
      .mockImplementation(function (
        this: FragmentedHandshake,
        maxFragmentLength?: number,
      ) {
        return chunk.call(
          this,
          this.msg_type === HandshakeType.finished_20 ? 1 : maxFragmentLength,
        );
      });
    onTestFinished(() => spy.mockRestore());
    const pair = createDtlsPair();
    // 各 record を別の datagram で送る相手（CCS と Finished を分けて送る実装）を模す
    sendEachRecordAlone(pair.clientTransport);
    sendEachRecordAlone(pair.serverTransport);
    let heldCcs: Buffer | undefined;
    let released = false;
    let fragments = 0;
    pair.serverTransport.impair = (data) => {
      if (released) return [data];
      if (isChangeCipherSpecDatagram(data)) {
        heldCcs = data;
        return [];
      }
      const n = finishedRecords(data);
      if (heldCcs && n > 0) {
        fragments += n;
        if (fragments >= 12) {
          released = true;
          return [data, data, heldCcs];
        }
        return [data, data];
      }
      return [data];
    };
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 8000);

    // Assert: 重複した断片は保留枠を消費せず、最初の CCS で組み立て・検証されて接続する
    //（server の CCS 送信は 1 回だけ = Flight6 の再送なし）
    expect(fragments).toBe(12);
    expect(seen.clientConnected).toBe(true);
    expect(
      sentRecords(pair.serverTransport.sent).filter(
        (r) => r.contentType === ContentType.changeCipherSpec,
      ),
    ).toHaveLength(1);
  });

  test("a Finished held longer than 2 s before its CCS is dropped, and the handshake completes through retransmission", async () => {
    // Arrange: server の最初の Finished だけを先に届けて保留させ、CCS と以後の Flight6 を 2.15 秒止める
    const pair = createDtlsPair();
    // 各 record を別の datagram で送る相手（CCS と Finished を分けて送る実装）を模す
    sendEachRecordAlone(pair.clientTransport);
    sendEachRecordAlone(pair.serverTransport);
    let heldCcs: Buffer | undefined;
    let blockedUntil: number | undefined;
    let finishedDelivered = false;
    pair.serverTransport.impair = (data) => {
      if (blockedUntil !== undefined && Date.now() >= blockedUntil) {
        return [data];
      }
      if (isChangeCipherSpecDatagram(data)) {
        heldCcs ??= data;
        blockedUntil ??= Date.now() + 2150;
        return [];
      }
      if (finishedRecords(data) > 0) {
        if (finishedDelivered) return [];
        finishedDelivered = true;
        return [data];
      }
      return [data];
    };
    const seen = observeDtlsPair(pair);
    void pair.client.connect();
    await waitUntil(() => blockedUntil !== undefined && finishedDelivered);

    // Act: 2.15 秒後に最初の CCS を届ける
    await new Promise((r) =>
      setTimeout(r, Math.max(0, (blockedUntil as number) - Date.now() + 10)),
    );
    pair.clientTransport.onData(
      heldCcs as Buffer,
      pair.serverTransport.address,
    );
    await new Promise((r) => setTimeout(r, 50));
    const connectedOnStaleFinished = seen.clientConnected;
    await waitUntil(() => seen.clientConnected, 10_000);

    // Assert: 期限切れの保留 Finished では接続せず、その後の再送で接続する
    expect(connectedOnStaleFinished).toBe(false);
    expect(seen.clientConnected).toBe(true);
    expect(seen.clientErrors).toEqual([]);
  }, 20_000);

  test("a ServerHello lost in every transmission → client handshake_failure alert, one local DtlsAlertError", async () => {
    // Arrange: server → client の ServerHello を毎回取り除く（他のメッセージは届く）
    const pair = createDtlsPair();
    pair.serverTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.server_hello_2,
      mutate: () => undefined,
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始し、再送の猶予が尽きるまで待つ
    void pair.client.connect();
    await waitUntil(() => seen.clientErrors.length > 0, 10_000);
    await waitUntil(() => seen.serverErrors.length > 0, 2000);

    // Assert: client はローカル DtlsAlertError(handshake_failure) を 1 回だけ通知し、
    // server は handshake_failure の fatal alert を受け取る
    expect(localAlert(seen.clientErrors)?.description).toBe(
      AlertDesc.HandshakeFailure,
    );
    const remote = seen.serverErrors[0] as DtlsAlertError;
    expect(remote).toBeInstanceOf(DtlsAlertError);
    expect(remote.source).toBe("remote");
    expect(remote.description).toBe(AlertDesc.HandshakeFailure);
    expect(seen.clientConnected || seen.serverConnected).toBe(false);
  }, 20_000);

  test("dual-stack client [1.3, 1.2] with mtu=60 falling back to a 1.2 server never reuses an epoch-0 record number", async () => {
    // Arrange: mtu=60 の dual-stack client と 1.2 のみの server、client → server に replay window
    const pair = createDtlsPair({
      client: {
        mtu: 60,
        protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
      },
      server: { mtu: 60 },
    });
    const window = createReplayWindowImpairment();
    pair.clientTransport.impair = window.impair;
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 10_000);

    // Assert: 1.3 の最初の ClientHello と 1.2 の cookie 付き ClientHello 以降で
    // client のレコード番号は重複せず、replay window は何も捨てずに接続する
    expect(seen.clientConnected && seen.serverConnected).toBe(true);
    const numbers = sentRecordNumbers(pair.clientTransport.sent);
    expect(numbers.length - new Set(numbers).size).toBe(0);
    expect(window.discarded).toEqual([]);
  }, 20_000);

  test("a parked DTLS 1.3 engine draws epoch-0 record numbers from the shared counter and cannot move it back", async () => {
    // Arrange: dual-stack client と 1.2 のみの server。server からは HelloVerifyRequest
    // だけを届け、client を cookie 経路（1.3 エンジンを待機させた状態）に留める
    const pair = createDtlsPair({
      client: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
    });
    pair.serverTransport.impair = (data) =>
      parsePacket(data).some(
        (p) =>
          p.recordLayerHeader.contentType === ContentType.handshake &&
          p.fragment[0] === HandshakeType.hello_verify_request_3,
      )
        ? [data]
        : [];
    const client = pair.client as any;
    try {
      void pair.client.connect().catch(() => {});
      await waitUntil(() => client.dualPhase === "probing", 3000);
      const engine: Dtls13Connection = client.parkedEngine13;
      const shared = () => client.dtls.peekNextRecordSequenceNumber(0);

      // Act: 待機中のエンジンが epoch 0 のレコード番号を 1 つ使う
      const before = shared();
      const drawn = engine.nextEpoch0RecordSequence();

      // Assert: 共有カウンターの番号（cookie 経路の 65536 以上）を使い、共有カウンターが進む
      expect(drawn).toBe(before);
      expect(drawn).toBeGreaterThanOrEqual(0x10000);
      expect(shared()).toBe(before + 1);
      expect(engine.epoch0RecordSequence.peekNext()).toBe(before + 1);

      // Act / Assert: 番号を 0 から振り直す発行元への切り替えは例外になり、番号は戻らない
      const restart = { next: () => 0, peekNext: () => 0 };
      expect(() => engine.useEpoch0RecordSequence(restart)).toThrow(
        /cannot move back/,
      );
      expect(engine.nextEpoch0RecordSequence()).toBe(before + 1);
      expect(shared()).toBe(before + 2);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  }, 10_000);
});

describe("e2e/self12 peer auth: client close and stale-generation Certificate", () => {
  test("close() of a client holding an early Finished and application data releases both before it resolves", async () => {
    // Arrange: server の CCS を止め、Finished とアプリデータだけを client に先に届けて保留させる
    const pair = createDtlsPair();
    // 各 record を別の datagram で送る相手（CCS と Finished を分けて送る実装）を模す
    sendEachRecordAlone(pair.clientTransport);
    sendEachRecordAlone(pair.serverTransport);
    pair.serverTransport.impair = (data) =>
      isChangeCipherSpecDatagram(data) ? [] : [data];
    const seen = observeDtlsPair(pair);
    const client = pair.client as any;
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected);
    await pair.server.send(Buffer.alloc(20, 1));
    await waitUntil(
      () =>
        !!client.legacy12EarlyFinished &&
        pair.client.earlyDataStats.bufferedPackets === 1,
      2000,
    );
    const before = {
      finished: !!client.legacy12EarlyFinished,
      timer: !!client.legacy12EarlyAppDataTimer,
      stats: pair.client.earlyDataStats,
    };

    // Act: client を close する
    await pair.client.close();

    // Assert: 保留していた Finished・アプリデータ・保持タイマーは解放され、
    // アプリデータは破棄として 1 件計上される
    expect(before).toEqual({
      finished: true,
      timer: true,
      stats: {
        bufferedPackets: 1,
        bufferedBytes: 20,
        droppedPackets: 0,
        droppedBytes: 0,
      },
    });
    expect(client.legacy12EarlyFinished).toBeUndefined();
    expect(client.legacy12EarlyAppDataTimer).toBeUndefined();
    expect(pair.client.earlyDataStats).toEqual({
      bufferedPackets: 0,
      bufferedBytes: 0,
      droppedPackets: 1,
      droppedBytes: 20,
    });
    await pair.server.close();
  });

  test("a Certificate of an old RX generation that waited for the ServerHello does not enter the current handshake", async () => {
    // Arrange: 世代つきで受信する client と、server の Flight4 を捕まえて止める経路
    const verified: number[] = [];
    let generation = 1;
    const pair = createDtlsPair({
      client: {
        verifyRemoteCertificate: () => {
          verified.push(generation);
          return true;
        },
      },
    });
    pair.client.setExpectedRxGeneration(() => generation);
    const rx = deliverWithRxGeneration(pair.clientTransport, () => generation);
    const captured: Buffer[] = [];
    let capturing = true;
    pair.serverTransport.impair = (data) => {
      const isHvr = parsePacket(data).some(
        (p) =>
          p.recordLayerHeader.contentType === ContentType.handshake &&
          p.recordLayerHeader.epoch === 0 &&
          FragmentedHandshake.deSerialize(p.fragment).msg_type ===
            HandshakeType.hello_verify_request_3,
      );
      if (!capturing || isHvr) return [data];
      captured.push(...parsePacket(data).map((p) => p.serialize()));
      return [];
    };
    const seen = observeDtlsPair(pair);
    void pair.client.connect();
    const typeOf = (record: Buffer) => {
      const [p] = parsePacket(record);
      return p.recordLayerHeader.contentType === ContentType.handshake &&
        p.recordLayerHeader.epoch === 0
        ? FragmentedHandshake.deSerialize(p.fragment).msg_type
        : -1;
    };
    await waitUntil(() =>
      captured.some((r) => typeOf(r) === HandshakeType.server_hello_done_14),
    );
    const certificate = captured.find(
      (r) => typeOf(r) === HandshakeType.certificate_11,
    ) as Buffer;
    const serverHello = captured.find(
      (r) => typeOf(r) === HandshakeType.server_hello_2,
    ) as Buffer;

    // Act: 世代 1 で Certificate だけを先に届け（ServerHello 待ちになる）、世代を 2 に進めて
    // ServerHello を世代 2 で届ける
    rx.inject(certificate, 1);
    await new Promise((r) => setTimeout(r, 50));
    generation = 2;
    rx.inject(serverHello, 2);
    await new Promise((r) => setTimeout(r, 400));
    const staleCached = !!(
      pair.client as any
    ).dtls.handshakeCache[4]?.data.some(
      (h: FragmentedHandshake) => h.msg_type === HandshakeType.certificate_11,
    );
    const verifiedBeforeCurrent = [...verified];
    for (const record of captured) {
      if (record !== serverHello) rx.inject(record, 2);
    }
    capturing = false;
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 8000);

    // Assert: 旧世代の Certificate はキャッシュにも検証コールバックにも入らず、
    // 世代 2 の Certificate で 1 回だけ検証されて接続する
    expect(staleCached).toBe(false);
    expect(verifiedBeforeCurrent).toEqual([]);
    expect(verified).toEqual([2]);
    expect(seen.clientConnected && seen.serverConnected).toBe(true);
  }, 15_000);
});

describe("e2e/self12 peer auth: local fatal teardown, limit validation, Finished retention timer", () => {
  test("dual-stack client whose ServerHello never arrives: one local handshake_failure, candidates released, alert delivered", async () => {
    // Arrange: dual-stack client × 1.2 のみの server、ServerHello を毎回取り除く
    const pair = createDtlsPair({
      client: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
    });
    pair.serverTransport.impair = createHandshakeTamper({
      msgType: HandshakeType.server_hello_2,
      mutate: () => undefined,
    });
    const seen = observeDtlsPair(pair);
    const client = pair.client as any;

    // Act: 接続を開始し、ServerHello 待ちの期限切れの後もしばらく待つ
    void pair.client.connect();
    await waitUntil(() => seen.clientErrors.length > 0, 10_000);
    const afterError = {
      dualPhase: client.dualPhase,
      parked: client.parkedEngine13,
      engine: client.engine13,
    };
    await waitUntil(() => seen.serverErrors.length > 0, 2000);
    await new Promise((r) => setTimeout(r, 3000));

    // Assert: client のエラー通知はローカル handshake_failure の 1 回だけで、
    // 1.3 候補は解放され、server は alert を受け取る
    expect(localAlert(seen.clientErrors)?.description).toBe(
      AlertDesc.HandshakeFailure,
    );
    expect(afterError).toEqual({
      dualPhase: "closed",
      parked: undefined,
      engine: undefined,
    });
    const remote = seen.serverErrors[0] as DtlsAlertError;
    expect(remote).toBeInstanceOf(DtlsAlertError);
    expect(remote.description).toBe(AlertDesc.HandshakeFailure);
    expect(seen.clientConnected || seen.serverConnected).toBe(false);
  }, 20_000);

  test.each([
    ["maxEarlyAppDataRecords", 0],
    ["maxEarlyAppDataBytes", Number.NaN],
  ] as const)(
    "DTLS 1.2 rejects an invalid %s (%s) in the constructor",
    (name, value) => {
      // Arrange / Act / Assert: 既定（1.2）の client / server は生成時に同期的に例外を投げる
      const transport = {
        onData: () => {},
        send: async () => {},
        close: async () => {},
      } as any;
      expect(() => new DtlsClient({ transport, [name]: value } as any)).toThrow(
        name,
      );
      expect(() => new DtlsServer({ transport, [name]: value } as any)).toThrow(
        name,
      );
    },
  );

  test("a Finished held before its CCS is released by its timer 2 s later without further input", async () => {
    // Arrange: server の最初の Finished だけを届け、以後 server → client を止める
    const pair = createDtlsPair();
    // 各 record を別の datagram で送る相手（CCS と Finished を分けて送る実装）を模す
    sendEachRecordAlone(pair.clientTransport);
    sendEachRecordAlone(pair.serverTransport);
    let finishedDelivered = false;
    pair.serverTransport.impair = (data) => {
      if (finishedDelivered) return [];
      if (isChangeCipherSpecDatagram(data)) return [];
      if (finishedRecords(data) > 0) {
        finishedDelivered = true;
        return [data];
      }
      return [data];
    };
    const client = pair.client as any;
    void pair.client.connect();
    await waitUntil(() => !!client.legacy12EarlyFinished, 3000);
    const held = {
      finished: !!client.legacy12EarlyFinished,
      timer: !!client.legacy12EarlyFinishedTimer,
    };

    // Act: 入力なしで 2 秒を超えて待つ
    await new Promise((r) => setTimeout(r, 2150));

    // Assert: 保留した Finished とそのタイマーは解放される
    expect(held).toEqual({ finished: true, timer: true });
    expect(client.legacy12EarlyFinished).toBeUndefined();
    expect(client.legacy12EarlyFinishedTimer).toBeUndefined();
    await pair.client.close();
    await pair.server.close();
  }, 10_000);
});

describe("e2e/self12 peer auth: unsupported record epochs", () => {
  test("records of an unsupported epoch (2) and a ChangeCipherSpec of epoch 1 are dropped without ending the connection", async () => {
    // Arrange: 接続済みのペアと、DTLS 1.2 では使わない epoch 2 のレコード（各 content type）
    const pair = createDtlsPair();
    const seen = observeDtlsPair(pair);
    await connectDtlsPair(pair);
    const epoch2 = (type: number, fragment: Buffer) =>
      createPlaintext({ ...(pair.server as any).dtls, epoch: 2 })(
        [{ type, fragment }],
        500,
      )[0].serialize();
    const ccsEpoch1 = createPlaintext({
      ...(pair.client as any).dtls,
      epoch: 1,
    })(
      [{ type: ContentType.changeCipherSpec, fragment: Buffer.from([1]) }],
      600,
    )[0].serialize();

    // Act: epoch 2 のアプリデータ・alert・handshake・CCS と、epoch 1 を名乗る CCS を届け、
    // その後に正規のアプリデータを送る
    for (const [type, fragment] of [
      [ContentType.applicationData, Buffer.alloc(40, 1)],
      [ContentType.alert, Buffer.from([2, AlertDesc.HandshakeFailure])],
      [ContentType.handshake, Buffer.alloc(30, 0)],
      [ContentType.changeCipherSpec, Buffer.from([1])],
    ] as const) {
      pair.clientTransport.onData(
        epoch2(type, fragment),
        pair.serverTransport.address,
      );
    }
    pair.serverTransport.onData(ccsEpoch1, pair.clientTransport.address);
    await pair.server.send(Buffer.from("still connected"));
    await waitUntil(() => seen.clientData.length > 0, 2000);

    // Assert: どれも黙って捨てられ（エラー・切断なし、読み込み epoch も変わらない）、
    // 正規のアプリデータだけが届く
    expect(seen.clientErrors).toEqual([]);
    expect(seen.serverErrors).toEqual([]);
    expect(pair.client.connected && pair.server.connected).toBe(true);
    expect(seen.clientData.map((d) => d.toString())).toEqual([
      "still connected",
    ]);
    expect((pair.server as any).dtls.remoteEpoch).toBe(1);
  });
});

describe("e2e/self12 peer auth: missing message before the ClientKeyExchange", () => {
  test("a client message before the ClientKeyExchange that never arrives fails with handshake_failure (extended master secret)", async () => {
    // Arrange: EMS ありでクライアント認証を求める server と、Certificate を毎回落とす経路
    const pair = createDtlsPair({
      server: { certificateRequest: true, extendedMasterSecret: true },
      client: { extendedMasterSecret: true },
    });
    pair.clientTransport.impair = (data) => {
      const kept = parsePacket(data).filter(
        (p) =>
          !(
            p.recordLayerHeader.contentType === ContentType.handshake &&
            p.recordLayerHeader.epoch === 0 &&
            p.fragment[0] === HandshakeType.certificate_11
          ),
      );
      return kept.length > 0
        ? [Buffer.concat(kept.map((p) => p.serialize()))]
        : [];
    };
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始し、server のエラーを待つ
    void pair.client.connect().catch(() => {});
    await waitUntil(() => seen.serverErrors.length > 0, 12_000);

    // Assert: server は無通知で止まらず、handshake_failure の fatal alert で終了し、
    // client はその alert を受けて失敗する
    expect(localAlert(seen.serverErrors)?.description).toBe(
      AlertDesc.HandshakeFailure,
    );
    await waitUntil(() => seen.clientErrors.length > 0, 2000);
    const remote = seen.clientErrors[0] as DtlsAlertError;
    expect(remote.source).toBe("remote");
    expect(remote.description).toBe(AlertDesc.HandshakeFailure);
    expect(seen.clientConnected || seen.serverConnected).toBe(false);
  }, 20_000);
});
