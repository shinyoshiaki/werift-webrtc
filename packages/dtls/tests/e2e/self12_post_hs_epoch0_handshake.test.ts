import { describe, expect, test } from "vitest";
import { DtlsAlertError, DtlsVersion } from "../../src";
import { HandshakeType } from "../../src/handshake/const";
import { DtlsRandom } from "../../src/handshake/random";
import { AlertDesc, ContentType } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { parsePacket } from "../../src/record/receive";
import { serializePlaintextRecord } from "../../src/record/v1_3/record";
import type { Options } from "../../src/socket";
import {
  certPem,
  connectUdpDtlsPair,
  dtls12AddressPin,
  ecdsaP256CertPem,
  peerOf,
} from "../fixture";
import {
  carriesClientHelloOnly,
  certificateOptions,
  connectDtlsPair,
  connectObservedDtlsPair,
  createClientHelloHandshake,
  createDtlsPair,
  createHandshakeRecord,
  createRestartingDtlsClient,
  deliverWithRxGeneration,
  expectOldAssociationWorks,
  mismatchedKeyPem,
  observeDtlsPair,
  sentHandshakeTypes,
  splitClientHelloDatagram,
  waitUntil,
} from "../utils";

/**
 * A connected DTLS 1.2 server and an epoch-0 ClientHello on the same
 * transport (a peer restart, RFC 6347 §4.2.8).
 *
 * Invariants: a ClientHello without a valid cookie is answered with a
 * stateless HelloVerifyRequest only; a successor handshake runs apart from
 * the connected association, which keeps working until the successor passed
 * every check of a first handshake; then the association switches once
 * (onPeerRestart) and the old keys are gone. A successor that fails or stalls
 * is dropped without any event of the connected association.
 */

function epoch0ClientHelloLike(): Buffer {
  const body = Buffer.alloc(48, 0xcd);
  const hs = Buffer.alloc(12 + body.length);
  hs[0] = HandshakeType.client_hello_1;
  hs.writeUIntBE(body.length, 1, 3);
  hs.writeUInt16BE(0, 4);
  hs.writeUIntBE(0, 6, 3);
  hs.writeUIntBE(body.length, 9, 3);
  body.copy(hs, 12);
  return serializePlaintextRecord(ContentType.handshake, 0, 7, hs);
}

/** A well-formed DTLS 1.2 ClientHello record (epoch 0) with `cookie`. */
const clientHelloRecord = (cookie = Buffer.alloc(0)) =>
  createHandshakeRecord(
    createClientHelloHandshake({ random: new DtlsRandom(), cookie }),
    { sequenceNumber: 3 },
  );

/** WebRTC-like: the transport authenticates the single peer (ICE). */
const ice = {
  peerIdentityMode: "authenticated-single-peer",
} as const satisfies Partial<Options>;

/** Server options with a verifier that records each certificate it was asked about. */
const verifyingServer = (
  accept: (certificate: Buffer) => boolean = () => true,
) => {
  const verified: Buffer[] = [];
  const server: Partial<Options> = {
    ...ice,
    certificateRequest: true,
    verifyRemoteCertificate: (certificate) => {
      verified.push(certificate);
      return accept(certificate);
    },
  };
  return { server, verified };
};

/** Snapshot of the connected association's state a stray ClientHello must not change. */
const associationState = (server: any) => ({
  dtls: server.dtls,
  cipher: server.cipher,
  epoch: server.dtls.epoch,
  recordSequence: server.dtls.recordSequenceNumber,
  remoteEpoch: server.dtls.remoteEpoch,
  remoteCertificate: server.remoteCertificate,
  keyingMaterial: server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60),
  connected: server.connected,
  terminated: server.terminated,
});

const der = (pem: string) =>
  Buffer.from(
    pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""),
    "base64",
  );

const closeAll = (...sockets: { close: () => Promise<void> }[]) =>
  Promise.all(sockets.map((s) => s.close().catch(() => {})));

describe("e2e/self12: peer restart (epoch-0 ClientHello after connect)", () => {
  test("a peer that restarts its DTLS 1.2 association with the same certificate is switched to the new keys", async () => {
    // Arrange: ICE 相当の接続済みペアと、同じアドレス・同じ証明書で張り直すクライアントを用意する
    const { server: serverOptions, verified } = verifyingServer();
    const { pair, seen, events } = await connectObservedDtlsPair({
      client: ice,
      server: serverOptions,
    });
    const restarting = createRestartingDtlsClient(pair, ice);
    const oldKeys = pair.server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60);

    // Act: 新しいクライアントで最初からハンドシェイクする
    void restarting.client.connect();
    await waitUntil(
      () => events.peerRestarts > 0 && restarting.seen.connected,
      8000,
    );

    // Assert: 乗り換えは 1 回だけ通知され、onConnect は再発火せず、検証器は後継で 1 回だけ呼ばれる
    expect(events).toEqual({
      peerRestarts: 1,
      serverConnects: 0,
      serverCloses: 0,
    });
    expect(verified).toHaveLength(2);
    expect(seen.serverErrors).toEqual([]);
    expect(pair.server.terminated).toBe(false);

    // Assert: 鍵は新しい association のもので、新しいクライアントと一致する
    const newKeys = pair.server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60);
    expect(newKeys.equals(oldKeys)).toBe(false);
    expect(newKeys).toEqual(
      restarting.client.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60),
    );

    // Act: 新しい鍵で双方向に送り、古いクライアントからも送る
    await pair.client.send(Buffer.from("old-keys"));
    await restarting.client.send(Buffer.from("from-new-client"));
    await pair.server.send(Buffer.from("from-server"));
    await waitUntil(
      () => seen.serverData.length > 0 && restarting.seen.data.length > 0,
      2000,
    );
    await new Promise((r) => setTimeout(r, 50));

    // Assert: 新しい association だけが通じ、古い鍵のレコードは捨てられる
    expect(seen.serverData.map(String)).toEqual(["from-new-client"]);
    expect(restarting.seen.data.map(String)).toEqual(["from-server"]);
    expect(seen.clientData).toEqual([]);

    await closeAll(restarting.client, pair.client, pair.server);
  }, 20_000);

  test("a peer that restarts with another certificate the verifier accepts is switched, and remoteCertificate is the new one", async () => {
    // Arrange: 接続済みペアと、ECDSA の別証明書で張り直すクライアント
    const { server: serverOptions, verified } = verifyingServer();
    const { pair, seen, events } = await connectObservedDtlsPair({
      client: ice,
      server: serverOptions,
    });
    expect(pair.server.remoteCertificate).toEqual(der(certPem));
    const restarting = createRestartingDtlsClient(pair, {
      ...ice,
      ...certificateOptions("ec"),
    });

    // Act: 張り直しを完了させる
    void restarting.client.connect();
    await waitUntil(() => events.peerRestarts > 0, 8000);

    // Assert: 新しい証明書が検証され、remoteCertificate が新しいものになる
    expect(events.peerRestarts).toBe(1);
    expect(verified.map((c) => c.equals(der(ecdsaP256CertPem)))).toEqual([
      false,
      true,
    ]);
    expect(pair.server.remoteCertificate).toEqual(der(ecdsaP256CertPem));
    expect(seen.serverErrors).toEqual([]);

    await closeAll(restarting.client, pair.client, pair.server);
  }, 20_000);

  test("a restart with a certificate the verifier rejects is dropped; the connected association keeps working", async () => {
    // Arrange: 最初の証明書だけを受け入れる検証器で接続する
    const { server: serverOptions } = verifyingServer((c) =>
      c.equals(der(certPem)),
    );
    const { pair, seen, events } = await connectObservedDtlsPair({
      client: ice,
      server: serverOptions,
    });
    const before = associationState(pair.server);
    const restarting = createRestartingDtlsClient(pair, {
      ...ice,
      ...certificateOptions("ec"),
    });

    // Act: 別証明書での張り直しを試みる
    void restarting.client.connect();
    await waitUntil(() => restarting.seen.errors.length > 0, 8000);

    // Assert: 後継は bad_certificate で終わるが、接続中の association は何も変わらない
    const error = restarting.seen.errors[0];
    expect(error).toBeInstanceOf(DtlsAlertError);
    expect((error as DtlsAlertError).description).toBe(
      AlertDesc.BadCertificate,
    );
    expect(events).toEqual({
      peerRestarts: 0,
      serverConnects: 0,
      serverCloses: 0,
    });
    expect(seen.serverErrors).toEqual([]);
    expect(associationState(pair.server)).toEqual(before);
    expect((pair.server as any).peerRestart).toBeUndefined();
    expect(await expectOldAssociationWorks(pair, seen, "kept")).toEqual({
      server: ["kept-from-client"],
      client: ["kept-from-server"],
    });

    await closeAll(restarting.client, pair.client, pair.server);
  }, 20_000);

  test("a restart whose CertificateVerify does not match the certificate is dropped without onError", async () => {
    // Arrange: 証明書と合わない秘密鍵で張り直すクライアント（certificateRequest あり）
    const { server: serverOptions } = verifyingServer();
    const { pair, seen, events } = await connectObservedDtlsPair({
      client: ice,
      server: serverOptions,
    });
    const before = associationState(pair.server);
    const restarting = createRestartingDtlsClient(pair, {
      ...ice,
      key: mismatchedKeyPem("rsa"),
    });

    // Act: 張り直しを試みる
    void restarting.client.connect();
    await waitUntil(() => restarting.seen.errors.length > 0, 8000);
    await new Promise((r) => setTimeout(r, 50));

    // Assert: 後継だけが decrypt_error で終わり、接続中の association は保たれる
    expect(
      restarting.seen.errors.some(
        (e) =>
          e instanceof DtlsAlertError &&
          e.description === AlertDesc.DecryptError,
      ),
    ).toBe(true);
    expect(events.peerRestarts).toBe(0);
    expect(seen.serverErrors).toEqual([]);
    expect(associationState(pair.server)).toEqual(before);
    expect(await expectOldAssociationWorks(pair, seen, "kept")).toEqual({
      server: ["kept-from-client"],
      client: ["kept-from-server"],
    });

    await closeAll(restarting.client, pair.client, pair.server);
  }, 20_000);

  test("the connected association keeps working while a successor stalls, and the stalled successor is dropped at peerRestartTimeoutMs", async () => {
    // Arrange: 後継のタイムアウトを短くし、張り直すクライアントの ClientHello 以外を落とす
    const { pair, seen, events } = await connectObservedDtlsPair({
      client: ice,
      server: { ...ice, peerRestartTimeoutMs: 500 },
    });
    const restarting = createRestartingDtlsClient(pair, ice);
    restarting.transport.impair = (data) =>
      carriesClientHelloOnly(data) ? [data] : [];

    // Act: 張り直しを始め、後継ができるまで待つ
    void restarting.client.connect();
    await waitUntil(() => !!(pair.server as any).peerRestart, 4000);
    const successor = (pair.server as any).peerRestart.socket;

    // Assert: 後継のハンドシェイク中も古い association で送受信できる
    expect(await expectOldAssociationWorks(pair, seen, "during")).toEqual({
      server: ["during-from-client"],
      client: ["during-from-server"],
    });
    const before = associationState(pair.server);

    // Act: タイムアウトまで待つ
    await waitUntil(() => !(pair.server as any).peerRestart, 3000);

    // Assert: 後継は捨てられ、接続中の association には何のイベントも出ない
    expect(successor.terminated).toBe(true);
    expect(events).toEqual({
      peerRestarts: 0,
      serverConnects: 0,
      serverCloses: 0,
    });
    expect(seen.serverErrors).toEqual([]);
    expect(associationState(pair.server)).toEqual(before);
    expect(await expectOldAssociationWorks(pair, seen, "after")).toEqual({
      server: ["after-from-client"],
      client: ["after-from-server"],
    });

    await closeAll(restarting.client, pair.client, pair.server);
  }, 20_000);

  test("a ClientHello without a cookie after connect is answered with a HelloVerifyRequest only", async () => {
    // Arrange: ICE 相当で接続し、状態と送信数を控える
    const { pair, seen, events } = await connectObservedDtlsPair({
      client: ice,
      server: ice,
    });
    const before = associationState(pair.server);
    const sentBefore = pair.serverTransport.sent.length;

    // Act: cookie のない ClientHello を注入する（同期処理）
    (pair.server as any).udpOnMessage(clientHelloRecord(), undefined);

    // Assert: HelloVerifyRequest を 1 つ返すだけで、状態も記録番号も変わらず後継も作らない
    expect(
      sentHandshakeTypes(pair.serverTransport.sent.slice(sentBefore)),
    ).toEqual([HandshakeType.hello_verify_request_3]);
    expect(associationState(pair.server)).toEqual(before);
    expect((pair.server as any).peerRestart).toBeUndefined();
    expect(events.peerRestarts).toBe(0);
    expect(await expectOldAssociationWorks(pair, seen, "kept")).toEqual({
      server: ["kept-from-client"],
      client: ["kept-from-server"],
    });

    await closeAll(pair.client, pair.server);
  }, 20_000);

  test("a ClientHello with a forged cookie on an ICE path gets a new HelloVerifyRequest and starts no successor", async () => {
    // Arrange: ICE 相当（cookie はアドレスに結び付かない）で接続する
    const { pair } = await connectObservedDtlsPair({
      client: ice,
      server: ice,
    });
    const before = associationState(pair.server);
    const sentBefore = pair.serverTransport.sent.length;

    // Act: 偽造した 32 バイトの cookie を持つ ClientHello を注入する
    (pair.server as any).udpOnMessage(
      clientHelloRecord(Buffer.alloc(32, 7)),
      undefined,
    );

    // Assert: 再チャレンジの HelloVerifyRequest だけで、後継はできない
    expect(
      sentHandshakeTypes(pair.serverTransport.sent.slice(sentBefore)),
    ).toEqual([HandshakeType.hello_verify_request_3]);
    expect((pair.server as any).peerRestart).toBeUndefined();
    expect(associationState(pair.server)).toEqual(before);

    await closeAll(pair.client, pair.server);
  }, 20_000);

  test("an unpinned server ignores a ClientHello from another address than its peer", async () => {
    // Arrange: アドレス pin なし（DTLS 1.2 の既定）で接続する
    const { pair } = await connectObservedDtlsPair();
    const before = associationState(pair.server);
    const sentBefore = pair.serverTransport.sent.length;

    // Act: 別アドレスから ClientHello を注入する
    (pair.server as any).udpOnMessage(clientHelloRecord(), [
      "127.0.0.1",
      39998,
    ]);

    // Assert: 応答も状態の変化もない
    expect(pair.serverTransport.sent.length).toBe(sentBefore);
    expect((pair.server as any).peerRestart).toBeUndefined();
    expect(associationState(pair.server)).toEqual(before);

    await closeAll(pair.client, pair.server);
  }, 20_000);

  test("a successor of an old carrier generation is dropped when the generation changes", async () => {
    // Arrange: 受信に世代を付けるペアを接続し、張り直すクライアントの ClientHello 以外を落とす
    let generation = 1;
    const pair = createDtlsPair({ client: ice, server: ice });
    pair.server.setExpectedRxGeneration(() => generation);
    deliverWithRxGeneration(pair.serverTransport, () => generation);
    const seen = observeDtlsPair(pair);
    await connectDtlsPair(pair);
    let peerRestarts = 0;
    pair.server.onPeerRestart.subscribe(() => peerRestarts++);
    const restarting = createRestartingDtlsClient(pair, ice);
    restarting.transport.impair = (data) =>
      carriesClientHelloOnly(data) ? [data] : [];
    void restarting.client.connect();
    await waitUntil(() => !!(pair.server as any).peerRestart, 4000);
    const successor = (pair.server as any).peerRestart.socket;

    // Act: 世代を切り替え、新しい世代でデータを受ける
    generation = 2;
    const kept = await expectOldAssociationWorks(pair, seen, "next");

    // Assert: 古い世代の後継は捨てられ、乗り換えは起きず、association は使える
    expect(successor.terminated).toBe(true);
    expect((pair.server as any).peerRestart?.socket).not.toBe(successor);
    expect(peerRestarts).toBe(0);
    expect(seen.serverErrors).toEqual([]);
    expect(kept).toEqual({
      server: ["next-from-client"],
      client: ["next-from-server"],
    });

    await closeAll(restarting.client, pair.client, pair.server);
  }, 20_000);

  test("acceptPeerRestart: false ignores a peer restart", async () => {
    // Arrange: 張り直しを無効にしたサーバーで接続する
    const { pair, seen, events } = await connectObservedDtlsPair({
      client: ice,
      server: { ...ice, acceptPeerRestart: false },
    });
    const before = associationState(pair.server);
    const sentBefore = pair.serverTransport.sent.length;

    // Act: cookie のない ClientHello を注入する
    (pair.server as any).udpOnMessage(clientHelloRecord(), undefined);

    // Assert: v0.29.2 と同じく何も返さず、状態も変わらない
    expect(pair.serverTransport.sent.length).toBe(sentBefore);
    expect(associationState(pair.server)).toEqual(before);
    expect(events.peerRestarts).toBe(0);
    expect(await expectOldAssociationWorks(pair, seen, "kept")).toEqual({
      server: ["kept-from-client"],
      client: ["kept-from-server"],
    });

    await closeAll(pair.client, pair.server);
  }, 20_000);

  test("a ClientHello after the server closed is ignored", async () => {
    // Arrange: 接続後にサーバーを閉じる
    const { pair } = await connectObservedDtlsPair({
      client: ice,
      server: ice,
    });
    await pair.server.close();
    const sentBefore = pair.serverTransport.sent.length;

    // Act: cookie のない ClientHello を注入する
    (pair.server as any).udpOnMessage(clientHelloRecord(), undefined);

    // Assert: 何も送らず、後継も作らない
    expect(pair.serverTransport.sent.length).toBe(sentBefore);
    expect((pair.server as any).peerRestart).toBeUndefined();

    await closeAll(pair.client);
  }, 20_000);

  test("a DTLS 1.3 association does not accept a DTLS 1.2 ClientHello as a peer restart", async () => {
    // Arrange: DTLS 1.3 で接続する
    const pair = createDtlsPair({
      client: { ...ice, protocolVersions: [DtlsVersion.V1_3] },
      server: { ...ice, protocolVersions: [DtlsVersion.V1_3] },
    });
    await connectDtlsPair(pair);
    let peerRestarts = 0;
    pair.server.onPeerRestart.subscribe(() => peerRestarts++);
    const errors: Error[] = [];
    pair.server.onError.subscribe((e) => errors.push(e));

    // Act: DTLS 1.2 の ClientHello を注入する
    (pair.server as any).udpOnMessage(clientHelloRecord(), undefined);
    await new Promise((r) => setTimeout(r, 50));

    // Assert: 乗り換えも後継もなく、接続は保たれる
    expect(peerRestarts).toBe(0);
    expect((pair.server as any).peerRestart).toBeUndefined();
    expect(pair.server.isDtls13).toBe(true);
    expect(pair.server.terminated).toBe(false);
    expect(errors).toEqual([]);

    await closeAll(pair.client, pair.server);
  }, 20_000);

  test.each([
    ["in order", [0, 1, 2]],
    ["reordered", [2, 0, 1]],
    ["with duplicates", [1, 1, 0, 2, 2, 0]],
  ])(
    "a peer that sends its ClientHello fragmented (%s) still restarts",
    async (_name, order) => {
      // Arrange: 接続済みペアと、ClientHello を 3 分割して送る張り直しクライアントを用意する
      const { server: serverOptions } = verifyingServer();
      const { pair, seen, events } = await connectObservedDtlsPair({
        client: ice,
        server: serverOptions,
      });
      const restarting = createRestartingDtlsClient(pair, ice);
      restarting.transport.impair = (data) =>
        carriesClientHelloOnly(data)
          ? splitClientHelloDatagram(data, 3, order)
          : [data];

      // Act: 張り直す
      void restarting.client.connect();
      await waitUntil(() => events.peerRestarts > 0, 8000);

      // Assert: 分割された ClientHello でも HelloVerifyRequest・cookie 付き再送を経て乗り換わり、onConnect は再発火しない
      expect(events).toEqual({
        peerRestarts: 1,
        serverConnects: 0,
        serverCloses: 0,
      });
      expect(restarting.seen.connected).toBe(true);
      expect(seen.serverErrors).toEqual([]);

      await closeAll(restarting.client, pair.client, pair.server);
    },
    20_000,
  );

  test("a fragmented ClientHello without a cookie is answered with one HelloVerifyRequest and changes nothing", async () => {
    // Arrange: 接続済みペアの状態と送信数を控える
    const { pair, seen, events } = await connectObservedDtlsPair({
      client: ice,
      server: ice,
    });
    const before = associationState(pair.server);
    const sentBefore = pair.serverTransport.sent.length;
    const fragments = splitClientHelloDatagram(
      clientHelloRecord(),
      2,
      [1, 0, 0],
    );

    // Act: 逆順・重複で分割した cookie なし ClientHello を注入する（同期処理）
    for (const fragment of fragments) {
      (pair.server as any).udpOnMessage(fragment, undefined);
    }

    // Assert: 揃った時点で HelloVerifyRequest を 1 つだけ返し、状態は変わらず後継もできない
    expect(
      sentHandshakeTypes(pair.serverTransport.sent.slice(sentBefore)),
    ).toEqual([HandshakeType.hello_verify_request_3]);
    expect(associationState(pair.server)).toEqual(before);
    expect((pair.server as any).peerRestart).toBeUndefined();
    expect(events.peerRestarts).toBe(0);
    expect(await expectOldAssociationWorks(pair, seen, "kept")).toEqual({
      server: ["kept-from-client"],
      client: ["kept-from-server"],
    });

    await closeAll(pair.client, pair.server);
  }, 20_000);

  test("an incomplete, oversized or contradicting ClientHello fragment is buffered within bounds and answered with nothing", async () => {
    // Arrange: 接続済みペアと送信数を控える
    const { pair } = await connectObservedDtlsPair({
      client: ice,
      server: ice,
    });
    const sentBefore = pair.serverTransport.sent.length;
    const [first] = splitClientHelloDatagram(clientHelloRecord(), 2, [0]);
    const oversized = createHandshakeRecord(
      new FragmentedHandshake(
        HandshakeType.client_hello_1,
        1 << 20,
        0,
        0,
        4,
        Buffer.alloc(4),
      ),
    );

    // Act: 片方だけの断片と、巨大な長さを宣言する断片を注入する
    (pair.server as any).udpOnMessage(first, undefined);
    (pair.server as any).udpOnMessage(oversized, undefined);

    // Assert: 返信はなく、後継もできない（保持量は 1 メッセージ分に限られる）
    expect(pair.serverTransport.sent.length).toBe(sentBefore);
    expect((pair.server as any).peerRestart).toBeUndefined();
    expect((pair.server as any).peerRestartReassembly.data.length).toBeLessThan(
      8192,
    );

    // Act: 期限切れ後に残りの断片だけが届く
    (pair.server as any).peerRestartReassembly.expiresAt = Date.now() - 1;
    const [, second] = splitClientHelloDatagram(clientHelloRecord(), 2);
    (pair.server as any).udpOnMessage(second, undefined);

    // Assert: 期限切れの断片は捨てられ、HelloVerifyRequest は出ない
    expect(pair.serverTransport.sent.length).toBe(sentBefore);

    await closeAll(pair.client, pair.server);
  }, 20_000);

  test("a successor whose Finished is corrupted is dropped at the timeout without any event; the old association keeps working", async () => {
    // Arrange: 張り直すクライアントの暗号化レコード（Finished）の末尾 1 バイトを壊す
    const { pair, seen, events } = await connectObservedDtlsPair({
      client: ice,
      server: { ...ice, peerRestartTimeoutMs: 500 },
    });
    const before = associationState(pair.server);
    const restarting = createRestartingDtlsClient(pair, ice);
    restarting.transport.impair = (data) => {
      const records = parsePacket(data);
      if (!records.some((r) => r.recordLayerHeader.epoch > 0)) return [data];
      const broken = Buffer.from(data);
      broken[broken.length - 1] ^= 0xff;
      return [broken];
    };

    // Act: 張り直しを始め、後継が捨てられるまで待つ
    void restarting.client.connect();
    await waitUntil(() => !!(pair.server as any).peerRestart, 4000);
    await waitUntil(() => !(pair.server as any).peerRestart, 3000);

    // Assert: 乗り換えもイベントもなく、古い association は双方向に使える
    expect(events).toEqual({
      peerRestarts: 0,
      serverConnects: 0,
      serverCloses: 0,
    });
    expect(seen.serverErrors).toEqual([]);
    expect(associationState(pair.server)).toEqual(before);
    expect(await expectOldAssociationWorks(pair, seen, "kept")).toEqual({
      server: ["kept-from-client"],
      client: ["kept-from-server"],
    });

    await closeAll(restarting.client, pair.client, pair.server);
  }, 20_000);

  test("a delayed copy of the ClientHello of the connected association (first or adopted) starts no successor", async () => {
    // Arrange: 最初のハンドシェイクの送信を記録しながら接続し、張り直しを完了させる
    const pair = createDtlsPair({ client: ice, server: ice });
    const seen = observeDtlsPair(pair);
    await connectDtlsPair(pair);
    let peerRestarts = 0;
    pair.server.onPeerRestart.subscribe(() => peerRestarts++);
    const firstHellos = pair.clientTransport.sent.filter(
      carriesClientHelloOnly,
    );
    const restarting = createRestartingDtlsClient(pair, ice);
    void restarting.client.connect();
    await waitUntil(() => peerRestarts > 0 && restarting.seen.connected, 8000);
    const restartHellos = restarting.transport.sent.filter(
      carriesClientHelloOnly,
    );
    const before = associationState(pair.server);
    const sentBefore = pair.serverTransport.sent.length;

    // Act: 張り直しで採用した ClientHello（cookie 付き）と最初の association の ClientHello の複製を、cookie の有効期限内に遅れて注入する
    for (const hello of [...restartHellos, ...firstHellos]) {
      (pair.server as any).udpOnMessage(hello, undefined);
    }

    // Assert: 後継は起動せず、何も送らず、接続中の association も変わらない
    expect(restartHellos.length).toBeGreaterThan(1);
    expect(firstHellos.length).toBeGreaterThan(1);
    expect((pair.server as any).peerRestart).toBeUndefined();
    expect(pair.serverTransport.sent.length).toBe(sentBefore);
    expect(associationState(pair.server)).toEqual(before);
    expect(peerRestarts).toBe(1);
    expect(seen.serverErrors).toEqual([]);

    await closeAll(restarting.client, pair.client, pair.server);
  }, 20_000);

  test("a whole ClientHello of another message_seq leaves the fragmented ClientHello in progress", async () => {
    // Arrange: message_seq 1 の ClientHello を 2 分割し、message_seq 0 の丸ごとの ClientHello を用意する
    const { pair, events } = await connectObservedDtlsPair({
      client: ice,
      server: ice,
    });
    const fragmented = createClientHelloHandshake({ random: new DtlsRandom() });
    fragmented.message_seq = 1;
    const [first, second] = fragmented
      .chunk(Math.ceil(fragmented.fragment.length / 2))
      .map((fragment, i) =>
        createHandshakeRecord(fragment, { sequenceNumber: 10 + i }),
      );
    const sentBefore = pair.serverTransport.sent.length;

    // Act: 断片 1 → 別の丸ごとの ClientHello → 断片 2 の順に注入する（同期処理）
    (pair.server as any).udpOnMessage(first, undefined);
    (pair.server as any).udpOnMessage(clientHelloRecord(), undefined);
    (pair.server as any).udpOnMessage(second, undefined);

    // Assert: 丸ごとの ClientHello と、揃った分割 ClientHello の両方に HelloVerifyRequest を返す
    expect(
      sentHandshakeTypes(pair.serverTransport.sent.slice(sentBefore)),
    ).toEqual([
      HandshakeType.hello_verify_request_3,
      HandshakeType.hello_verify_request_3,
    ]);
    expect((pair.server as any).peerRestartReassembly).toBeUndefined();
    expect(events.peerRestarts).toBe(0);

    await closeAll(pair.client, pair.server);
  }, 20_000);

  test("the successor's transport reads and writes the carrier state of the connected association's transport", async () => {
    // Arrange: ClientHello だけを通して後継を作らせる
    const { pair } = await connectObservedDtlsPair({
      client: ice,
      server: ice,
    });
    const restarting = createRestartingDtlsClient(pair, ice);
    restarting.transport.impair = (data) =>
      carriesClientHelloOnly(data) ? [data] : [];
    void restarting.client.connect();
    await waitUntil(() => !!(pair.server as any).peerRestart, 4000);
    const successorSocket = (pair.server as any).peerRestart.socket.transport
      .socket;
    const parentSocket = pair.serverTransport as any;

    // Act: 親の peerAuthenticated を後から変え、後継側から rinfo を書き込む
    parentSocket.peerAuthenticated = true;
    const rinfo = { address: "127.0.0.1", port: 4242 };
    successorSocket.rinfo = rinfo;

    // Assert: 後継は親の現在値を読み、rinfo の書き込みは例外なく親に届く
    expect(successorSocket.peerAuthenticated).toBe(true);
    expect(parentSocket.rinfo).toBe(rinfo);
    expect(successorSocket.rinfo).toBe(rinfo);

    await closeAll(restarting.client, pair.client, pair.server);
  }, 20_000);

  test("a fatal alert from the successor's side drops only the successor", async () => {
    // Arrange: ClientHello だけを通して後継を作らせる
    const { pair, seen, events } = await connectObservedDtlsPair({
      client: ice,
      server: ice,
    });
    const restarting = createRestartingDtlsClient(pair, ice);
    restarting.transport.impair = (data) =>
      carriesClientHelloOnly(data) ? [data] : [];
    void restarting.client.connect();
    await waitUntil(() => !!(pair.server as any).peerRestart, 4000);
    const successor = (pair.server as any).peerRestart.socket;
    const before = associationState(pair.server);

    // Act: epoch 0 の fatal alert（handshake_failure）を注入する
    (pair.server as any).udpOnMessage(
      serializePlaintextRecord(
        ContentType.alert,
        0,
        9,
        Buffer.from([2, AlertDesc.HandshakeFailure]),
      ),
      undefined,
    );
    await waitUntil(() => !(pair.server as any).peerRestart, 2000);

    // Assert: 後継だけが捨てられ、古い association は onError / onClose なしで使える
    expect(successor.terminated).toBe(true);
    expect(events).toEqual({
      peerRestarts: 0,
      serverConnects: 0,
      serverCloses: 0,
    });
    expect(seen.serverErrors).toEqual([]);
    expect(associationState(pair.server)).toEqual(before);
    expect(await expectOldAssociationWorks(pair, seen, "kept")).toEqual({
      server: ["kept-from-client"],
      client: ["kept-from-server"],
    });

    await closeAll(restarting.client, pair.client, pair.server);
  }, 20_000);
});

/**
 * 接続後の epoch-0 handshake で ClientHello として読めないものは drop —
 * connected/keys を壊さない（1.3 と対称）。
 */
test("e2e/self12: post-handshake epoch-0 malformed ClientHello changes nothing", async () => {
  // Arrange: address pin 付きの pure DTLS 1.2 で接続し、pin と onError を控える
  const { client, server, clientTransport, serverTransport } =
    await connectUdpDtlsPair({
      shared: { ...dtls12AddressPin, protocolVersions: [DtlsVersion.V1_2] },
    });
  expect(server.connected).toBe(true);
  expect((server as any).dtls.epoch).toBeGreaterThan(0);
  const pinBefore = [...(server as any).transport.pinnedPeer] as [
    string,
    number,
  ];
  const before = associationState(server);

  const errors: Error[] = [];
  server.onError.subscribe((e) => errors.push(e));

  // Act: pin 済み peer から epoch-0 の ClientHello 風レコードを server に注入する
  (server as any).udpOnMessage(
    epoch0ClientHelloLike(),
    peerOf(clientTransport),
  );

  // Assert: 接続 / 鍵 / pin は変わらず、後継もエラーも出ず送信できる（同期処理なので待機不要）
  expect(associationState(server)).toEqual(before);
  expect((server as any).associationTornDown).toBe(false);
  expect((server as any).peerRestart).toBeUndefined();
  expect((server as any).transport.pinnedPeer[0]).toBe(pinBefore[0]);
  expect((server as any).transport.pinnedPeer[1]).toBe(pinBefore[1]);
  expect(errors.length).toBe(0);
  await server.send(Buffer.from("still-connected"));

  client.close();
  server.close();
  await clientTransport.close().catch(() => {});
  await serverTransport.close().catch(() => {});
}, 20_000);

/**
 * P1: dual committed12 でも post-handshake epoch-0 HS は state 不変。
 */
test("e2e/self12: dual committed12 post-handshake epoch-0 HS is noop", async () => {
  // Arrange: dual client × 1.2 server で接続し、committed12 になっていることを確かめる
  const { client, server, clientTransport, serverTransport } =
    await connectUdpDtlsPair({
      shared: { ...dtls12AddressPin, protocolVersions: [DtlsVersion.V1_2] },
      client: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
    });
  expect((client as any).dualAssociationPhase).toBe("committed12");
  expect(server.connected).toBe(true);
  expect(client.connected).toBe(true);

  // Act: 両側に相手 peer から epoch-0 の ClientHello 風レコードを注入する
  (server as any).udpOnMessage(
    epoch0ClientHelloLike(),
    peerOf(clientTransport),
  );
  (client as any).udpOnMessage(
    epoch0ClientHelloLike(),
    peerOf(serverTransport),
  );

  // Assert: 両側とも接続と committed12 を保ち、tear down せず送信できる
  expect(server.connected).toBe(true);
  expect(client.connected).toBe(true);
  expect((client as any).dualAssociationPhase).toBe("committed12");
  expect((server as any).associationTornDown).toBe(false);
  expect((client as any).associationTornDown).toBe(false);
  await client.send(Buffer.from("ok"));

  client.close();
  server.close();
  await clientTransport.close().catch(() => {});
  await serverTransport.close().catch(() => {});
}, 20_000);

/**
 * spoof peer の epoch-0 HS は pin gate で drop（既存 spoof と揃え）。
 */
test("e2e/self12: spoof peer epoch-0 handshake is dropped", async () => {
  // Arrange: address pin 付きの pure DTLS 1.2 で接続する
  const { client, server, clientTransport, serverTransport } =
    await connectUdpDtlsPair({
      shared: { ...dtls12AddressPin, protocolVersions: [DtlsVersion.V1_2] },
    });
  expect(server.connected).toBe(true);
  const sentBefore = (server as any).transport.socket.sent?.length;

  // Act: pin と違う spoof peer から、本物の形の ClientHello を注入する
  (server as any).udpOnMessage(clientHelloRecord(), ["127.0.0.1", 39998]);
  // Assert: pin gate で drop され、後継も作らず接続を保ったまま送信できる
  expect(server.connected).toBe(true);
  expect((server as any).associationTornDown).toBe(false);
  expect((server as any).peerRestart).toBeUndefined();
  expect((server as any).transport.socket.sent?.length).toBe(sentBefore);
  await server.send(Buffer.from("ok"));

  client.close();
  server.close();
  await clientTransport.close().catch(() => {});
  await serverTransport.close().catch(() => {});
}, 20_000);
