import { describe, expect, test } from "vitest";
import { DtlsVersion } from "../../src";
import {
  carriesCookieHello,
  clientHellosOf,
  createDtlsPair,
  emulateStrictMessageSeqServer,
  forgeAfterClientSends,
  helloVerifyRequestRecord,
  isCookieHelloNotSeq1,
  loseServerFlightsExceptHvrFor,
  observeDtlsPair,
  sentHelloShapeSequence,
  sentHelloShapes,
  waitUntil,
} from "../utils";

/** An unpinned (datagram-address) dual-stack client [1.3, 1.2] and a werift DTLS 1.2 server. */
const createUnpinnedDualPair = () =>
  createDtlsPair({
    client: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
  });

/** `message_seq:cookie hex` of every cookie ClientHello the client sent, in send order. */
const sentCookieHellos = (sent: Buffer[]) =>
  sent
    .flatMap(clientHellosOf)
    .filter((h) => h.cookieLength > 0)
    .map((h) => ({ messageSeq: h.messageSeq, cookie: h.cookie }));

/** Whether a message_seq 0 cookie ClientHello was sent after the first message_seq 1 one. */
const fellBackToSeq0 = (sent: Buffer[]) => {
  const shapes = sentHelloShapeSequence(sent);
  const promotedAt = shapes.indexOf("1:true");
  return promotedAt >= 0 && shapes.slice(promotedAt).includes("0:true");
};

describe("dual-stack client cookie ClientHello message_seq (RFC 6347 §4.2.2)", () => {
  test("over an authenticated single-peer path a dual-stack client answers a DTLS 1.2 HelloVerifyRequest with a cookie ClientHello of message_seq 1", async () => {
    // Arrange: ICE のように経路が認証済みの dual-stack client [1.3, 1.2] と
    // DTLS 1.2 の cookie server。server は Pion のように message_seq 1 以外の
    // cookie 付き ClientHello を受け付けない
    const pair = createDtlsPair({
      client: {
        protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
        peerIdentityMode: "authenticated-single-peer",
      },
    });
    pair.clientTransport.impair = (data) =>
      isCookieHelloNotSeq1(data) ? [] : [data];
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 10_000);

    // Assert: 最初の ClientHello は message_seq 0 で cookie なし、
    // HelloVerifyRequest に答える ClientHello は message_seq 1 で cookie 付きで、接続する
    expect(sentHelloShapes(pair.clientTransport.sent)).toEqual([
      "0:false",
      "1:true",
    ]);
    expect(seen.clientConnected && seen.serverConnected).toBe(true);
  }, 20_000);

  test("on an unpinned UDP path the cookie ClientHello keeps message_seq 0, so a DTLS 1.3 server still answering CH-A takes it as a CH-A duplicate", async () => {
    // Arrange: 素の UDP（datagram-address）の dual-stack client と DTLS 1.2 の cookie server
    const pair = createDtlsPair({
      client: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
    });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 10_000);

    // Assert: HelloVerifyRequest が偽物で、相手が CH-A に答える DTLS 1.3 server の
    // 場合に備え、cookie 付き ClientHello も message_seq 0 のまま。werift の
    // DTLS 1.2 server はこれを受け付けて接続する
    expect(sentHelloShapes(pair.clientTransport.sent)).toEqual([
      "0:false",
      "0:true",
    ]);
    expect(seen.clientConnected && seen.serverConnected).toBe(true);
  }, 20_000);

  test.each([
    { name: "drops it", answerCookieHelloWithHvr: false },
    {
      name: "answers it with a HelloVerifyRequest",
      answerCookieHelloWithHvr: true,
    },
  ])(
    "on an unpinned UDP path a dual-stack client promotes the cookie ClientHello to message_seq 1 once for a server that answers only CH-A with non-echoing HelloVerifyRequests (a message_seq 0 cookie ClientHello: $name)",
    async ({ answerCookieHelloWithHvr }) => {
      // Arrange: 素の UDP の dual-stack client と、pion/dtls のように message_seq 1
      // 以外の cookie 付き ClientHello を受け付けず、HelloVerifyRequest のレコード番号を
      // 自分の連番にする DTLS 1.2 server
      const pair = createUnpinnedDualPair();
      const server = emulateStrictMessageSeqServer(pair, {
        answerCookieHelloWithHvr,
      });
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(
        () => seen.clientConnected && seen.serverConnected,
        10_000,
      );

      // Assert: message_seq 0 の cookie 付き ClientHello は受け付けられず、
      // client は 1 回だけ message_seq 1 に上げて DTLS 1.2 で接続する
      expect(sentHelloShapes(pair.clientTransport.sent)).toEqual([
        "0:false",
        "0:true",
        "1:true",
      ]);
      expect(server.cookieHellosIgnored).toBeGreaterThan(0);
      expect(fellBackToSeq0(pair.clientTransport.sent)).toBe(false);
      expect(seen.clientConnected && seen.serverConnected).toBe(true);
      expect(pair.client.isDtls13).toBe(false);
      expect(seen.clientErrors).toEqual([]);
    },
    20_000,
  );

  test("on an unpinned UDP path a dual-stack client still promotes once when CH-A was sent several times before its HelloVerifyRequest arrived", async () => {
    // Arrange: pion/dtls 型の server の最初の 2 つの HelloVerifyRequest を落とし、
    // CH-A を 3 回送らせる（server の連番が CH-A のレコード番号と重なる）
    const pair = createUnpinnedDualPair();
    emulateStrictMessageSeqServer(pair, { dropFirstHvrs: 2 });
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 25_000);

    // Assert: CH-A は 3 回以上送られ、client は 1 回だけ message_seq 1 に上げて接続する
    const shapes = sentHelloShapeSequence(pair.clientTransport.sent);
    expect(
      shapes.slice(0, shapes.indexOf("0:true")).length,
    ).toBeGreaterThanOrEqual(3);
    expect(sentHelloShapes(pair.clientTransport.sent)).toEqual([
      "0:false",
      "0:true",
      "1:true",
    ]);
    expect(fellBackToSeq0(pair.clientTransport.sent)).toBe(false);
    expect(seen.clientConnected && seen.serverConnected).toBe(true);
  }, 30_000);

  test("on an unpinned UDP path a promoted cookie ClientHello stays at message_seq 1 when forged HelloVerifyRequests follow", async () => {
    // Arrange: pion/dtls 型の server。message_seq 1 の cookie 付き ClientHello を
    // 送った直後に、新しい cookie・message_seq 0・未使用のレコード番号の偽
    // HelloVerifyRequest を client へ何度も届ける
    const pair = createUnpinnedDualPair();
    emulateStrictMessageSeqServer(pair);
    const strictImpair = pair.clientTransport.impair!;
    let forgedRecordNumber = 0x9000;
    pair.clientTransport.impair = (data, index) => {
      if (sentHelloShapes([data]).includes("1:true")) {
        for (let i = 0; i < 3; i++) {
          const forged = helloVerifyRequestRecord({
            cookie: Buffer.alloc(16, 0xcd + i),
            recordNumber: forgedRecordNumber++,
          });
          setImmediate(() =>
            pair.clientTransport.onData(forged, pair.serverTransport.address),
          );
        }
      }
      return strictImpair(data, index);
    };
    const seen = observeDtlsPair(pair);

    // Act: ハンドシェイクを開始する
    void pair.client.connect().catch(() => {});
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 10_000);

    // Assert: 偽 HelloVerifyRequest の後も message_seq 0 の cookie 付き
    // ClientHello には戻らず、接続する
    expect(forgedRecordNumber).toBeGreaterThan(0x9000);
    expect(fellBackToSeq0(pair.clientTransport.sent)).toBe(false);
    expect(seen.clientConnected && seen.serverConnected).toBe(true);
  }, 20_000);

  test("on an unpinned UDP path a server that echoes the ClientHello record numbers never gets a message_seq 1 cookie ClientHello", async () => {
    // Arrange: 素の UDP の dual-stack client と werift の DTLS 1.2 server（CH-A の
    // 再送への HelloVerifyRequest はそのレコード番号をエコーする）。message_seq 1
    // 以外の cookie 付き ClientHello は server に届けない
    const pair = createUnpinnedDualPair();
    pair.clientTransport.impair = (data) =>
      isCookieHelloNotSeq1(data) ? [] : [data];
    const seen = observeDtlsPair(pair);

    // Act: CH-A が 2 回再送される（3 s 後、昇格の待ち時間 2 s の後）まで待つ
    void pair.client.connect().catch(() => {});
    await waitUntil(
      () =>
        sentHelloShapeSequence(pair.clientTransport.sent).filter(
          (s) => s === "0:false",
        ).length >= 3,
      10_000,
    );

    // Assert: エコーされた HelloVerifyRequest は CH-A の再送への応答とみなし、
    // message_seq 1 には上げない（この模擬の server とは接続しない）
    expect(sentHelloShapes(pair.clientTransport.sent)).toEqual([
      "0:false",
      "0:true",
    ]);
    expect(
      sentHelloShapeSequence(pair.clientTransport.sent).filter(
        (s) => s === "0:false",
      ).length,
    ).toBeGreaterThanOrEqual(3);
    expect(seen.clientConnected).toBe(false);
    await pair.client.close();
    await pair.server.close();
  }, 20_000);
  test.each([
    {
      name: "message_seq 1, a record number no ClientHello used",
      forged: (i: number) => ({ messageSeq: 1, recordNumber: 0x9100 + i }),
    },
    {
      name: "message_seq 2, a record number no ClientHello used",
      forged: (i: number) => ({ messageSeq: 2, recordNumber: 0x9100 + i }),
    },
    {
      name: "message_seq 0, the record numbers a fixed cookie ClientHello start (0x10000) would use",
      forged: (i: number) => ({ messageSeq: 0, recordNumber: 0x10000 + i }),
    },
  ])(
    "on an unpinned UDP path forged HelloVerifyRequests with another cookie do not replace the cookie the promoted ClientHello carries ($name)",
    async ({ forged }) => {
      // Arrange: pion/dtls 型の server。最初の cookie 付き ClientHello の 300 ms 後に、
      // 別の cookie の偽 HelloVerifyRequest を 3 個 client へ届ける
      const pair = createUnpinnedDualPair();
      const server = emulateStrictMessageSeqServer(pair);
      const forgedCookie = Buffer.alloc(16, 0xee);
      const forger = forgeAfterClientSends(
        pair,
        carriesCookieHello,
        [0, 1, 2].map((i) =>
          helloVerifyRequestRecord({ cookie: forgedCookie, ...forged(i) }),
        ),
        300,
      );
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(
        () => seen.clientConnected && seen.serverConnected,
        10_000,
      );

      // Assert: 偽 HelloVerifyRequest は届いたが、cookie 付き ClientHello は
      // すべて server の cookie を運び、1 回だけ message_seq 1 に上げて接続する
      expect(forger.delivered).toBe(3);
      const hellos = sentCookieHellos(pair.clientTransport.sent);
      expect(hellos.map((h) => h.cookie)).not.toContain(
        forgedCookie.toString("hex"),
      );
      for (const { cookie } of hellos) {
        expect(server.cookies.has(cookie)).toBe(true);
      }
      expect(sentHelloShapes(pair.clientTransport.sent)).toEqual([
        "0:false",
        "0:true",
        "1:true",
      ]);
      expect(seen.clientConnected && seen.serverConnected).toBe(true);
      expect(seen.clientErrors).toEqual([]);
    },
    20_000,
  );

  test.each([
    {
      name: "a forged non-echoing HelloVerifyRequest 100 ms after the first cookie ClientHello",
      parkWithForged: false,
    },
    {
      name: "a forger whose HelloVerifyRequest parked the engine and that keeps sending its cookie",
      parkWithForged: true,
    },
  ])(
    "on an unpinned UDP path a werift DTLS 1.2 server that accepts the message_seq 0 cookie ClientHello still connects when its flight 4 is lost for 2.6 s ($name)",
    async ({ parkWithForged }) => {
      // Arrange: 素の UDP の dual-stack client と werift の DTLS 1.2 server（record
      // number をエコーし、message_seq 0 の cookie 付き ClientHello を受け付ける）。
      // HelloVerifyRequest 以外の server の datagram を最初の 2.6 s 落とす（昇格の
      // 待ち時間 2 s を過ぎても flight 4 が届かない）
      const pair = createUnpinnedDualPair();
      const forgedCookie = Buffer.alloc(16, 0xee);
      const forgedHvr = (recordNumber: number) =>
        helloVerifyRequestRecord({ cookie: forgedCookie, recordNumber });
      if (parkWithForged) {
        // 偽造者の HelloVerifyRequest が CH-A への server の応答より先に届いて
        // park させる（使用中の cookie を偽造者が知っている）
        forgeAfterClientSends(pair, () => true, [forgedHvr(0x7000)]);
      }
      const forger = forgeAfterClientSends(
        pair,
        carriesCookieHello,
        [forgedHvr(0x9000), forgedHvr(0x9001)],
        100,
      );
      const lost = loseServerFlightsExceptHvrFor(pair, 2_600);
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始する
      void pair.client.connect().catch(() => {});
      await waitUntil(
        () => seen.clientConnected && seen.serverConnected,
        15_000,
      );

      // Assert: flight 4 は落ち、エコーしない偽 HelloVerifyRequest も届いたが、
      // 使用中の cookie（server のもの）の証拠ではないので昇格せず、server が
      // 処理した message_seq 0 の ClientHello と同じ transcript で接続する
      expect(lost.lost).toBeGreaterThan(0);
      expect(forger.delivered).toBe(2);
      expect(sentHelloShapes(pair.clientTransport.sent)).not.toContain(
        "1:true",
      );
      expect(seen.clientConnected && seen.serverConnected).toBe(true);
      expect(pair.client.isDtls13).toBe(false);
      expect(seen.clientErrors).toEqual([]);
      expect(seen.serverErrors).toEqual([]);
    },
    25_000,
  );
});
