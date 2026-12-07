import { describe, expect, test, vi } from "vitest";
import { EARLY_APP_DATA_UNLIMITED } from "../../src";
import { HashAlgorithm, SignatureAlgorithm } from "../../src/cipher/const";
import { HandshakeType } from "../../src/handshake/const";
import { ServerCertificateRequest } from "../../src/handshake/message/server/certificateRequest";
import { AlertDesc, ContentType } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { DtlsPlaintext } from "../../src/record/message/plaintext";
import { parsePacket } from "../../src/record/receive";
import {
  createDtlsPair,
  createHandshakeRecord,
  isChangeCipherSpecDatagram,
  isFlight6Datagram,
  localAlert,
  observeDtlsPair,
  sendEachRecordAlone,
  sentRecords,
  waitUntil,
} from "../utils";

/**
 * DTLS 1.2 peer authentication (ticket defects C, D, E): both Finished messages are verified, a
 * Finished is only accepted in an AEAD-protected epoch>0 record, and
 * application data is not delivered before the peer is authenticated.
 */

/** Make `peer` send a Finished whose verify_data is wrong. */
const corruptOwnFinished = (peer: { cipher: unknown }) => {
  const cipher = peer.cipher as { verifyData: (b: Buffer) => Buffer };
  const verifyData = cipher.verifyData.bind(cipher);
  cipher.verifyData = (buf) => {
    const data = Buffer.from(verifyData(buf));
    data[0] ^= 0xff;
    return data;
  };
};

/** A plaintext ChangeCipherSpec record (body 01) claiming `epoch`. */
const strayChangeCipherSpecRecord = (epoch: number) =>
  new DtlsPlaintext(
    {
      contentType: ContentType.changeCipherSpec,
      protocolVersion: { major: 255 - 1, minor: 255 - 2 },
      epoch,
      sequenceNumber: 800,
      contentLen: 1,
    },
    Buffer.from([1]),
  ).serialize();

/**
 * Hold the server's Flight6 (ChangeCipherSpec + Finished) on the way to the
 * client while its application data still passes, so data overtakes the
 * Finished; `release()` delivers the held datagrams.
 */
const holdServerFlight6 = (pair: ReturnType<typeof createDtlsPair>) => {
  let held: Buffer[] | undefined = [];
  pair.serverTransport.impair = (data) => {
    const appData = parsePacket(data).some(
      (p) => p.recordLayerHeader.contentType === ContentType.applicationData,
    );
    if (held && !appData && isFlight6Datagram(data)) {
      held.push(data);
      return [];
    }
    return [data];
  };
  return {
    release() {
      const datagrams = held ?? [];
      held = undefined;
      for (const d of datagrams)
        pair.clientTransport.onData(d, pair.serverTransport.address);
    },
  };
};

/** A plaintext (epoch 0) Finished with `message_seq` and garbage verify_data. */
const forgedFinishedRecord = (messageSeq: number) =>
  createHandshakeRecord(
    new FragmentedHandshake(
      HandshakeType.finished_20,
      12,
      messageSeq,
      0,
      12,
      Buffer.alloc(12, 0x5a),
    ),
    { sequenceNumber: 900 },
  );

describe("e2e/self12 peer auth: Finished verification", () => {
  test.each([true, false])(
    "client Finished verify_data mismatch → server decrypt_error, not connected (extendedMasterSecret=%s)",
    async (extendedMasterSecret) => {
      // Arrange: client が誤った verify_data の Finished を送る
      const pair = createDtlsPair({
        client: { extendedMasterSecret },
        server: { extendedMasterSecret },
      });
      corruptOwnFinished(pair.client as any);
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect();
      await waitUntil(() => seen.serverErrors.length > 0);

      // Assert: server は decrypt_error で失敗し、Flight6 を送らず接続しない
      expect(localAlert(seen.serverErrors)?.description).toBe(
        AlertDesc.DecryptError,
      );
      expect(pair.server.connected).toBe(false);
      expect(seen.serverConnected).toBe(false);
      expect(pair.serverTransport.sent.some(isFlight6Datagram)).toBe(false);
      // Assert: client も接続しない
      await waitUntil(() => seen.clientErrors.length > 0);
      expect(seen.clientConnected).toBe(false);
    },
  );

  test.each([true, false])(
    "server Finished verify_data mismatch → client decrypt_error, not connected (extendedMasterSecret=%s)",
    async (extendedMasterSecret) => {
      // Arrange: server が誤った verify_data の Finished を送る
      const pair = createDtlsPair({
        client: { extendedMasterSecret },
        server: { extendedMasterSecret },
      });
      corruptOwnFinished(pair.server as any);
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect();
      await waitUntil(() => seen.clientErrors.length > 0);

      // Assert: client は decrypt_error で 1 回だけ失敗し、接続しない
      expect(localAlert(seen.clientErrors)?.description).toBe(
        AlertDesc.DecryptError,
      );
      expect(pair.client.connected).toBe(false);
      expect(seen.clientConnected).toBe(false);
    },
  );

  test("a plaintext (epoch 0) Finished does not complete the client handshake", async () => {
    // Arrange: server の本物の Flight6 を落とし、平文の偽 Finished を注入する
    const pair = createDtlsPair();
    pair.serverTransport.impair = (data) =>
      isFlight6Datagram(data) ? [forgedFinishedRecord(5)] : [data];
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始し、server の接続（Flight6 送信）まで待つ
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected);
    await waitUntil(() => seen.clientConnected, 1500);

    // Assert: 偽 Finished では client は接続しない
    expect(seen.serverConnected).toBe(true);
    expect(seen.clientConnected).toBe(false);
    expect(pair.client.connected).toBe(false);
  });

  test("a plaintext (epoch 0) Finished does not complete the server handshake", async () => {
    // Arrange: client の本物の Finished（epoch 1）を落とし、平文の偽 Finished に差し替える
    const pair = createDtlsPair();
    pair.clientTransport.impair = (data) =>
      parsePacket(data).some((p) => p.recordLayerHeader.epoch > 0)
        ? [forgedFinishedRecord(5)]
        : [data];
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始し、しばらく待つ
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected, 1500);

    // Assert: 偽 Finished では server は接続せず、Flight6 も送らない
    expect(seen.serverConnected).toBe(false);
    expect(pair.server.connected).toBe(false);
    expect(pair.serverTransport.sent.some(isFlight6Datagram)).toBe(false);
  });

  test("stripping ChangeCipherSpec in both directions keeps both sides unconnected", async () => {
    // Arrange: 両方向の ChangeCipherSpec レコードを中間者が取り除く（暗号化 Finished は通す）
    const pair = createDtlsPair();
    for (const t of [pair.clientTransport, pair.serverTransport]) {
      t.impair = (data) =>
        parsePacket(data).some(
          (p) =>
            p.recordLayerHeader.contentType === ContentType.changeCipherSpec,
        )
          ? []
          : [data];
    }
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始し、Flight5 の再送を含めてしばらく待つ
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected || seen.clientConnected, 2500);

    // Assert: CCS のない Finished は受理されず、どちらも接続しない
    expect(seen.serverConnected).toBe(false);
    expect(seen.clientConnected).toBe(false);
    expect(pair.serverTransport.sent.some(isFlight6Datagram)).toBe(false);
  });

  test("a Finished that overtakes its ChangeCipherSpec is processed once the CCS arrives, without a retransmission", async () => {
    // Arrange: 両方向で最初の Finished（epoch 1）を対応する CCS より先に届ける
    const pair = createDtlsPair();
    // 各 record を別の datagram で送る相手（CCS と Finished を分けて送る実装）を模す
    sendEachRecordAlone(pair.clientTransport);
    sendEachRecordAlone(pair.serverTransport);
    for (const t of [pair.clientTransport, pair.serverTransport]) {
      let held: Buffer | undefined;
      let reordered = false;
      t.impair = (data) => {
        if (reordered) return [data];
        const records = parsePacket(data);
        if (
          records.some(
            (p) =>
              p.recordLayerHeader.contentType === ContentType.changeCipherSpec,
          )
        ) {
          held = data;
          return [];
        }
        if (held && records.some((p) => p.recordLayerHeader.epoch > 0)) {
          reordered = true;
          return [data, held];
        }
        return [data];
      };
    }
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected && seen.clientConnected, 8000);

    // Assert: CCS 前の Finished は CCS の到着まで保留されて処理され、
    // フライトの再送なしに（CCS はどちらも 1 回だけ送られて）両側が接続する
    expect(seen.serverConnected).toBe(true);
    expect(seen.clientConnected).toBe(true);
    expect(seen.serverErrors).toEqual([]);
    expect(seen.clientErrors).toEqual([]);
    for (const t of [pair.clientTransport, pair.serverTransport]) {
      expect(
        sentRecords(t.sent).filter(
          (r) => r.contentType === ContentType.changeCipherSpec,
        ),
      ).toHaveLength(1);
    }
  }, 15_000);

  test("a Finished split into fragments that all overtake the CCS is reassembled after the CCS, without a retransmission", async () => {
    // Arrange: 両側の Finished（12 byte）を 6 byte ずつの 2 断片で送らせ、
    // 両方向で CCS を Finished の全断片より後に届ける
    const chunk = FragmentedHandshake.prototype.chunk;
    const spy = vi
      .spyOn(FragmentedHandshake.prototype, "chunk")
      .mockImplementation(function (
        this: FragmentedHandshake,
        maxFragmentLength?: number,
      ) {
        return chunk.call(
          this,
          this.msg_type === HandshakeType.finished_20 ? 6 : maxFragmentLength,
        );
      });
    try {
      const pair = createDtlsPair();
      // 各 record を別の datagram で送る相手（CCS と Finished を分けて送る実装）を模す
      sendEachRecordAlone(pair.clientTransport);
      sendEachRecordAlone(pair.serverTransport);
      const finishedFragments = { client: 0, server: 0 };
      for (const [side, t] of [
        ["client", pair.clientTransport],
        ["server", pair.serverTransport],
      ] as const) {
        let held: Buffer | undefined;
        let released = false;
        let epoch1Records = 0;
        t.impair = (data) => {
          if (released) return [data];
          const records = parsePacket(data);
          if (
            records.some(
              (p) =>
                p.recordLayerHeader.contentType ===
                ContentType.changeCipherSpec,
            )
          ) {
            held = data;
            return [];
          }
          const finished = records.filter(
            (p) =>
              p.recordLayerHeader.contentType === ContentType.handshake &&
              p.recordLayerHeader.epoch > 0,
          ).length;
          if (held && finished > 0) {
            epoch1Records += finished;
            finishedFragments[side] = epoch1Records;
            if (epoch1Records >= 2) {
              released = true;
              return [data, held];
            }
          }
          return [data];
        };
      }
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect();
      await waitUntil(() => seen.serverConnected && seen.clientConnected, 8000);

      // Assert: 両側の Finished は 2 断片で CCS より先に届き、CCS の到着後に
      // 1 つの Finished に組み立てられて検証され、再送なしで（CCS は各側 1 回）接続する
      expect(finishedFragments).toEqual({ client: 2, server: 2 });
      expect(seen.serverConnected).toBe(true);
      expect(seen.clientConnected).toBe(true);
      expect(seen.serverErrors).toEqual([]);
      expect(seen.clientErrors).toEqual([]);
      for (const t of [pair.clientTransport, pair.serverTransport]) {
        expect(
          sentRecords(t.sent).filter(
            (r) => r.contentType === ContentType.changeCipherSpec,
          ),
        ).toHaveLength(1);
      }
    } finally {
      spy.mockRestore();
    }
  }, 15_000);

  test("renegotiation() drops held application data and its retention timer within one RX generation", async () => {
    // Arrange: server の Flight6 を保留し、Finished より先にアプリデータを client に保留させる
    const pair = createDtlsPair();
    const flight6 = holdServerFlight6(pair);
    const seen = observeDtlsPair(pair);
    const client = pair.client as any;
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected);
    await pair.server.send(Buffer.from("held-before-renegotiation"));
    await waitUntil(() => client.legacy12EarlyAppData.length > 0, 1000);
    const before = {
      records: client.legacy12EarlyAppData.length,
      timer: !!client.legacy12EarlyAppDataTimer,
    };

    // Act: 同じ RX 世代のままハンドシェイクを初期化する
    pair.client.renegotiation();

    // Assert: 保留データの件数・バイト数・保持タイマーが初期化される
    expect(before).toEqual({ records: 1, timer: true });
    expect(client.legacy12EarlyAppData).toEqual([]);
    expect(client.legacy12EarlyAppDataBytes).toBe(0);
    expect(client.legacy12EarlyAppDataTimer).toBeUndefined();
    expect(client.legacy12EarlyFinished).toBeUndefined();
    flight6.release();
    await pair.client.close();
    await pair.server.close();
  });

  test("a plaintext (epoch 0) Finished injected before the real one does not block the handshake", async () => {
    // Arrange: client の Flight5 の前に平文の偽 Finished（同じ message_seq）を server へ注入する
    const pair = createDtlsPair();
    let injected = false;
    pair.clientTransport.impair = (data) => {
      if (!injected && isFlight6Datagram(data)) {
        injected = true;
        return [forgedFinishedRecord(5), data];
      }
      return [data];
    };
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected);

    // Assert: 偽 Finished は捨てられ、本物の Finished で両側が接続する
    expect(injected).toBe(true);
    expect(seen.serverConnected).toBe(true);
    expect(seen.clientConnected).toBe(true);
    expect(seen.serverErrors).toEqual([]);
    expect(seen.clientErrors).toEqual([]);
  });

  test.each([
    ["client", 5],
    ["server", 5],
    ["client", 0xffff],
    ["server", 0xffff],
  ] as const)(
    "a ChangeCipherSpec of another epoch toward the %s (epoch %s) does not block the handshake",
    async (target, epoch) => {
      // Arrange: 正規の CCS の前後に、別 epoch を名乗る平文 CCS（本文 01）を注入する
      const pair = createDtlsPair();
      const sender =
        target === "client" ? pair.serverTransport : pair.clientTransport;
      sender.impair = (data) =>
        parsePacket(data).some(
          (p) =>
            p.recordLayerHeader.contentType === ContentType.changeCipherSpec,
        )
          ? [
              strayChangeCipherSpecRecord(epoch),
              data,
              strayChangeCipherSpecRecord(epoch),
            ]
          : [data];
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect();
      await waitUntil(() => seen.serverConnected && seen.clientConnected, 8000);

      // Assert: 別 epoch の CCS は期待 epoch を変えず、正規の Finished で両側が接続する
      expect(seen.serverConnected).toBe(true);
      expect(seen.clientConnected).toBe(true);
      expect(seen.serverErrors).toEqual([]);
      expect(seen.clientErrors).toEqual([]);
    },
    15_000,
  );

  test("application data that overtakes the server Finished is delivered after onConnect", async () => {
    // Arrange: server の Flight6 を client へ届く前に保留する
    const pair = createDtlsPair();
    const flight6 = holdServerFlight6(pair);
    const seen = observeDtlsPair(pair);
    const order: string[] = [];
    pair.client.onConnect.subscribe(() => order.push("connect"));
    pair.client.onData.subscribe((d) => order.push(d.toString()));

    // Act: server の接続後に送ったデータを Finished より先に届け、その後 Flight6 を届ける
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected);
    await pair.server.send(Buffer.from("early"));
    await new Promise((r) => setTimeout(r, 100));
    const dataBeforeConnect = seen.clientData.length;
    flight6.release();
    await waitUntil(() => seen.clientConnected && seen.clientData.length > 0);
    await pair.server.send(Buffer.from("after"));
    await waitUntil(() => seen.clientData.length > 1);

    // Assert: Finished 検証前は onData に渡らず、接続後に到着順で届く
    expect(dataBeforeConnect).toBe(0);
    expect(order).toEqual(["connect", "early", "after"]);
  });

  test("the hold before the server Finished is bounded by maxEarlyAppDataRecords / maxEarlyAppDataBytes", async () => {
    // Arrange: client の保留上限を 2 件 / 8 byte にし、server の Flight6 を保留する
    const pair = createDtlsPair({
      client: { maxEarlyAppDataRecords: 2, maxEarlyAppDataBytes: 8 },
    });
    const flight6 = holdServerFlight6(pair);
    const seen = observeDtlsPair(pair);

    // Act: Finished より先に 4 件届け（3 件目は byte 上限、4 件目は件数上限を超える）、Flight6 を届ける
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected);
    for (const m of ["aaa", "bbb", "ccccc", "d"]) {
      await pair.server.send(Buffer.from(m));
    }
    await new Promise((r) => setTimeout(r, 100));
    flight6.release();
    await waitUntil(() => seen.clientConnected && seen.clientData.length > 0);
    await new Promise((r) => setTimeout(r, 50));

    // Assert: 上限内の 2 件（6 byte）だけが接続後に届き、超過分は破棄される
    expect(seen.clientData.map((d) => d.toString())).toEqual(["aaa", "bbb"]);
  });

  test("data held longer than the 2 s retention is dropped, also with unlimited caps", async () => {
    // Arrange: 上限なしの client で server の Flight6 を保留する
    const pair = createDtlsPair({
      client: {
        maxEarlyAppDataRecords: EARLY_APP_DATA_UNLIMITED,
        maxEarlyAppDataBytes: EARLY_APP_DATA_UNLIMITED,
      },
    });
    const flight6 = holdServerFlight6(pair);
    const seen = observeDtlsPair(pair);
    const client = pair.client as any;

    // Act: Finished より先にデータを届けて 2 秒を超えて待ち、その直前にもう 1 件届けてから Flight6 を届ける
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected);
    await pair.server.send(Buffer.from("stale"));
    await new Promise((r) => setTimeout(r, 100));
    const heldBefore = client.legacy12EarlyAppData.length;
    await new Promise((r) => setTimeout(r, 2100));
    const heldAfterRetention = client.legacy12EarlyAppData.length;
    await pair.server.send(Buffer.from("fresh"));
    await new Promise((r) => setTimeout(r, 100));
    flight6.release();
    await waitUntil(() => seen.clientConnected && seen.clientData.length > 0);
    await new Promise((r) => setTimeout(r, 50));

    // Assert: 2 秒を超えた保留はタイマーで破棄され（新しい入力がなくても解放）、
    // 期限内のデータだけが接続後に届く
    expect(heldBefore).toBe(1);
    expect(heldAfterRetention).toBe(0);
    expect(seen.clientData.map((d) => d.toString())).toEqual(["fresh"]);
  }, 15_000);

  test("application data that overtakes a wrong server Finished is never delivered", async () => {
    // Arrange: server が誤った Finished を送り、その Flight6 を保留する
    const pair = createDtlsPair();
    corruptOwnFinished(pair.server as any);
    const flight6 = holdServerFlight6(pair);
    const seen = observeDtlsPair(pair);

    // Act: データを Finished より先に届け、その後で誤った Finished を届ける
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected);
    await pair.server.send(Buffer.from("must-not-arrive"));
    await new Promise((r) => setTimeout(r, 100));
    flight6.release();
    await waitUntil(() => seen.clientErrors.length > 0);
    await new Promise((r) => setTimeout(r, 100));

    // Assert: client は decrypt_error で失敗し、保留したデータは破棄される
    expect(localAlert(seen.clientErrors)?.description).toBe(
      AlertDesc.DecryptError,
    );
    expect(seen.clientData).toEqual([]);
    expect(seen.clientConnected).toBe(false);
  });
});

describe("e2e/self12 peer auth: server Finished transcript is fixed at Flight5", () => {
  test("a server message cached after Flight5 does not fail the genuine server Finished", async () => {
    // Arrange: server の Flight6 を 1 回だけ保留する。保留中に、server が送っていない
    // CertificateRequest を client の server flight（cache[4]）に入れる。平文の
    // handshake は client の書き込み epoch が進んだ後はレコード層で捨てられるため、
    // 別経路で混入した場合（多層防御）を cache への直接投入で再現する
    const pair = createDtlsPair();
    const seen = observeDtlsPair(pair);
    const request = new ServerCertificateRequest(
      [1, 64],
      [{ hash: HashAlgorithm.sha256_4, signature: SignatureAlgorithm.rsa_1 }],
      [],
    );
    request.messageSeq = 3;
    let held: Buffer[] | undefined = [];
    pair.serverTransport.impair = (data) => {
      if (!held || !isFlight6Datagram(data)) return [data];
      held.push(data);
      return [];
    };

    // Act: Flight6 を保留している間に CertificateRequest を cache[4] に追加し、その後 Flight6 を届ける
    void pair.client.connect().catch(() => {});
    await waitUntil(() => (held?.length ?? 0) > 0);
    const clientDtls = (pair.client as any).dtls;
    clientDtls.bufferHandshakeCache([request.toFragment()], false, 4);
    expect(
      clientDtls.handshakeCache[4].data.map(
        (h: { msg_type: number }) => h.msg_type,
      ),
    ).toContain(HandshakeType.certificate_request_13);
    const release = held ?? [];
    held = undefined;
    for (const d of release) {
      pair.clientTransport.onData(d, pair.serverTransport.address);
    }
    await waitUntil(
      () =>
        (seen.clientConnected && seen.serverConnected) ||
        seen.clientErrors.length + seen.serverErrors.length > 0,
    );

    // Assert: 後から入ったメッセージは server Finished の transcript を変えず、両側がエラーなく接続する
    expect(seen.clientErrors).toEqual([]);
    expect(seen.serverErrors).toEqual([]);
    expect(seen.clientConnected).toBe(true);
    expect(seen.serverConnected).toBe(true);
  });
});

describe("e2e/self12 peer auth: clearEarlyDataBuffer() and a held Finished", () => {
  test("clearEarlyDataBuffer() drops held application data but keeps a Finished held until its CCS", async () => {
    // Arrange: server の CCS を含む datagram を保留し、Finished だけを client に先着させる
    const pair = createDtlsPair();
    // 各 record を別の datagram で送る相手（CCS と Finished を分けて送る実装）を模す
    sendEachRecordAlone(pair.clientTransport);
    sendEachRecordAlone(pair.serverTransport);
    const seen = observeDtlsPair(pair);
    let heldCcs: Buffer[] | undefined = [];
    pair.serverTransport.impair = (data) => {
      if (heldCcs && isChangeCipherSpecDatagram(data)) {
        heldCcs.push(data);
        return [];
      }
      return [data];
    };
    const client = pair.client as any;

    // Act: Finished が保留されるまで待ち、保留中に clearEarlyDataBuffer() を呼ぶ
    void pair.client.connect().catch(() => {});
    await waitUntil(() => !!client.legacy12EarlyFinished, 3000);
    const before = { ...pair.client.earlyDataStats };
    pair.client.clearEarlyDataBuffer();

    // Assert: 保留した Finished と保持タイマーは残る（アプリデータの保留はない）
    expect(client.legacy12EarlyFinished).toBeDefined();
    expect(client.legacy12EarlyFinishedTimer).toBeDefined();
    expect(pair.client.earlyDataStats).toEqual(before);

    // Act: 保留していた CCS を届ける
    const release = heldCcs ?? [];
    heldCcs = undefined;
    for (const d of release) {
      pair.clientTransport.onData(d, pair.serverTransport.address);
    }
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 3000);

    // Assert: 保留した Finished で接続し、client は Flight5 を再送しない
    expect(seen.clientErrors).toEqual([]);
    expect(seen.serverErrors).toEqual([]);
    expect(seen.clientConnected).toBe(true);
    expect(
      pair.clientTransport.sent.filter(isChangeCipherSpecDatagram),
    ).toHaveLength(1);
  });
});
