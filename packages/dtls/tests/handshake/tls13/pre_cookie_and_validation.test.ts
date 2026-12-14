import { randomBytes } from "crypto";
import { describe, expect, test } from "vitest";
import { UdpTransport } from "../../../../common/src";
import { DtlsClient, DtlsServer, DtlsVersion } from "../../../src";
import { CipherSuite, NamedCurveAlgorithm } from "../../../src/cipher/const";
import { generateKeyPair } from "../../../src/cipher/namedCurve";
import { SessionType } from "../../../src/cipher/suites/abstract";
import { Dtls13Connection } from "../../../src/engine/v1_3/connection";
import {
  ADDRESS_COOKIE_LENGTH,
  CookieExtension,
  clientHelloImmutableFieldsHash,
  clientHelloMessageHash,
  mintAddressCookie,
  verifyAddressCookie,
} from "../../../src/handshake/extensions/cookie";
import { EllipticCurves } from "../../../src/handshake/extensions/ellipticCurves";
import { KeyShare } from "../../../src/handshake/extensions/keyShare";
import {
  SignatureAlgorithms,
  SignatureScheme13,
} from "../../../src/handshake/extensions/signatureAlgorithms";
import { SupportedVersions } from "../../../src/handshake/extensions/supportedVersions";
import { ClientHello } from "../../../src/handshake/message/client/hello";
import { CertificateVerify13 } from "../../../src/handshake/message/tls13/certificateVerify";
import { DtlsRandom } from "../../../src/handshake/random";
import { ContentType } from "../../../src/record/const";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { serializePlaintextRecord } from "../../../src/record/v1_3/record";
import { DTLS_1_3_VERSION, WireVersion } from "../../../src/version";
import {
  build13ClientHelloRecord,
  certPem,
  ecdsaP256CertPem,
  ecdsaP256KeyPem,
  keyPem,
} from "../../fixture";
import { connectDtlsPair, createDtlsPair } from "../../utils";

describe("P1: pre-cookie multi-source must not wipe legitimate CH1", () => {
  test("A→valid CH, B→missing signature_algorithms CH, A still completes cookie path", async () => {
    // Arrange: B's CH is parseable enough to reach validation after A got HRR;
    // previously abandonUnauthenticatedHelloAttempt wiped A's CH1 before B failed.
    const serverTransport = await UdpTransport.init("udp4");
    const clientTransport = await UdpTransport.init("udp4");
    clientTransport.rinfo = serverTransport.address;

    const server = new DtlsServer({
      transport: serverTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "dtls-cookie",
    });
    const client = new DtlsClient({
      transport: clientTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "dtls-cookie",
    });

    function buildChMissingSigAlgs(): Buffer {
      const group = NamedCurveAlgorithm.x25519_29;
      const kp = generateKeyPair(group);
      const curves = EllipticCurves.createEmpty();
      curves.data = [group] as any;
      const ch = new ClientHello(
        WireVersion.DTLS_1_2,
        new DtlsRandom(),
        Buffer.alloc(0),
        Buffer.alloc(0),
        [CipherSuite.TLS_AES_128_GCM_SHA256_0x1301],
        [0],
        [
          SupportedVersions.forClient([DTLS_1_3_VERSION]).clientExtension,
          curves.extension,
          KeyShare.forClient([{ group, keyExchange: kp.publicKey }])
            .clientExtension,
          // deliberately omit signature_algorithms
        ],
      );
      ch.messageSeq = 0;
      const frag = ch.toFragment();
      frag.message_seq = 0;
      return serializePlaintextRecord(
        ContentType.handshake,
        0,
        0,
        frag.serialize(),
      );
    }

    // Act / Assert: B が CH1 を消しても A の cookie 経路は完走する
    await new Promise<void>(async (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("B incomplete CH wiped A state timeout")),
        20_000,
      );
      client.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      server.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(new Error(`server must not fail from B: ${e.message}`));
      });
      client.onConnect.subscribe(() => {
        clearTimeout(timer);
        client.close();
        server.close();
        resolve();
      });
      void client.connect();
      await new Promise((r) => setTimeout(r, 40));
      serverTransport.onData?.(buildChMissingSigAlgs(), [
        "198.51.100.50",
        5555,
      ] as any);
    });
  }, 25_000);

  test("invalid cookie alert goes to B not A; A completes after HRR", async () => {
    // Arrange: HRR を捕捉した直後に B の invalid cookie を inject（setTimeout race なし）
    const serverTransport = await UdpTransport.init("udp4");
    const clientTransport = await UdpTransport.init("udp4");
    clientTransport.rinfo = serverTransport.address;

    type SendRec = { buf: Buffer; addr?: [string, number] };
    const serverSends: SendRec[] = [];
    const origSend = serverTransport.send.bind(serverTransport);
    let hrrSeen = false;
    let resolveHrr: (() => void) | undefined;
    const hrrPromise = new Promise<void>((r) => {
      resolveHrr = r;
    });

    serverTransport.send = async (buf: Buffer, addr?: any) => {
      const dest = Array.isArray(addr)
        ? ([addr[0], addr[1]] as [string, number])
        : addr?.address != null
          ? ([addr.address, addr.port] as [string, number])
          : undefined;
      serverSends.push({ buf: Buffer.from(buf), addr: dest });
      // Detect epoch-0 HRR (handshake ServerHello with HRR random) loosely:
      // first server flight before connect is HRR under dtls-cookie.
      if (!hrrSeen && dest) {
        hrrSeen = true;
        resolveHrr?.();
      }
      return origSend(buf, addr);
    };

    const server = new DtlsServer({
      transport: serverTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "dtls-cookie",
    });
    const client = new DtlsClient({
      transport: clientTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "dtls-cookie",
    });

    const bAddr: [string, number] = ["203.0.113.77", 9999];

    function buildChWithBogusCookie(): Buffer {
      const group = NamedCurveAlgorithm.x25519_29;
      const kp = generateKeyPair(group);
      const curves = EllipticCurves.createEmpty();
      curves.data = [group] as any;
      // v2 cookie length = 104
      const badCookie = Buffer.alloc(104, 0xee);
      const ch = new ClientHello(
        WireVersion.DTLS_1_2,
        new DtlsRandom(),
        Buffer.alloc(0),
        Buffer.alloc(0),
        [CipherSuite.TLS_AES_128_GCM_SHA256_0x1301],
        [0],
        [
          SupportedVersions.forClient([DTLS_1_3_VERSION]).clientExtension,
          curves.extension,
          KeyShare.forClient([{ group, keyExchange: kp.publicKey }])
            .clientExtension,
          SignatureAlgorithms.create().extension,
          new CookieExtension(badCookie).extension,
        ],
      );
      ch.messageSeq = 1;
      const frag = ch.toFragment();
      frag.message_seq = 1;
      return serializePlaintextRecord(
        ContentType.handshake,
        0,
        1,
        frag.serialize(),
      );
    }

    function isFatalAlert(buf: Buffer): boolean {
      // DTLSPlaintext alert: type=21, length>=2, body[0]=2 (fatal)
      if (buf.length < 15 || buf[0] !== 21) return false;
      const len = buf.readUInt16BE(11);
      if (buf.length < 13 + len || len < 2) return false;
      return buf[13] === 2; // fatal level
    }

    // Act / Assert
    await new Promise<void>(async (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("invalid cookie isolation timeout")),
        20_000,
      );
      client.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      server.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(new Error(`server must not fail from bad cookie: ${e.message}`));
      });
      client.onConnect.subscribe(() => {
        try {
          // B 宛に fatal alert が1つ以上
          const alertsToB = serverSends.filter(
            (s) =>
              isFatalAlert(s.buf) &&
              s.addr?.[0] === bAddr[0] &&
              s.addr?.[1] === bAddr[1],
          );
          expect(alertsToB.length).toBeGreaterThanOrEqual(1);
          // A (client real address) には fatal alert が行かない
          const clientAddr = clientTransport.address;
          const alertsToA = serverSends.filter(
            (s) =>
              isFatalAlert(s.buf) &&
              s.addr?.[0] === clientAddr.address &&
              s.addr?.[1] === clientAddr.port,
          );
          expect(alertsToA.length).toBe(0);
          clearTimeout(timer);
          client.close();
          server.close();
          resolve();
        } catch (e) {
          clearTimeout(timer);
          reject(e);
        }
      });

      void client.connect();
      // Wait until server has sent HRR toward A (pendingFlightReplyTo = A)
      await Promise.race([
        hrrPromise,
        new Promise((_, r) =>
          setTimeout(() => r(new Error("HRR not seen")), 10_000),
        ),
      ]);
      // Inject B immediately after HRR while A is still unpinned
      serverTransport.onData?.(buildChWithBogusCookie(), bAddr as any);
    });
  }, 25_000);

  test("A→valid CH, B→parseable malformed CH, A completes handshake", async () => {
    // Arrange: dtls-cookie server; B sends compression=[0,1] CH while A is mid-HRR
    const serverTransport = await UdpTransport.init("udp4");
    const clientTransport = await UdpTransport.init("udp4");
    clientTransport.rinfo = serverTransport.address;

    const server = new DtlsServer({
      transport: serverTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "dtls-cookie",
    });
    const client = new DtlsClient({
      transport: clientTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "dtls-cookie",
    });

    // Act / Assert: B の不正 CH 後も A が cookie 経路で完走する
    await new Promise<void>(async (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("pre-cookie DoS regression timeout")),
        20_000,
      );
      client.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      server.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(
          new Error(`server must not fail from unvalidated B: ${e.message}`),
        );
      });
      client.onConnect.subscribe(() => {
        clearTimeout(timer);
        client.close();
        server.close();
        resolve();
      });

      // Start A
      void client.connect();
      // Shortly after, inject B's parseable-but-illegal CH (bad compression)
      await new Promise((r) => setTimeout(r, 30));
      const bad = build13ClientHelloRecord({ compression: [0, 1] });
      serverTransport.onData?.(bad, ["203.0.113.99", 4444] as any);
      await new Promise((r) => setTimeout(r, 20));
    });
  }, 25_000);
});

describe("P2: authenticated wrong-order handshake is fatal", () => {
  test("server epoch-2 EncryptedExtensions reaches state machine (unexpected_message)", async () => {
    // Arrange: complete HS then inject wrong type via engine dispatch path
    // (full AEAD path is covered by isAllowedHandshake change + state machine)
    const serverTransport = await UdpTransport.init("udp4");
    const clientTransport = await UdpTransport.init("udp4");
    clientTransport.rinfo = serverTransport.address;
    const server = new DtlsServer({
      transport: serverTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "none",
    });
    const client = new DtlsClient({
      transport: clientTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "none",
    });

    await new Promise<void>(async (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("setup timeout")),
        12_000,
      );
      client.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      server.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      client.onConnect.subscribe(async () => {
        try {
          const eng = (server as any).engine13;
          // Act: epoch 2 EE on server (wrong role) via processHandshakeBytes
          // Use nextReceiveSeq so it is not treated as a retransmit/dup.
          const seq = eng.nextReceiveSeq ?? 0;
          const body = Buffer.from([0x00, 0x00]); // empty extensions
          const hdr = Buffer.alloc(12);
          hdr.writeUInt8(8, 0); // encrypted_extensions
          hdr.writeUIntBE(body.length, 1, 3);
          hdr.writeUInt16BE(seq, 4);
          hdr.writeUIntBE(0, 6, 3);
          hdr.writeUIntBE(body.length, 9, 3);
          // Assert: state machine が unexpected_message で fail
          await expect(
            eng.processHandshakeBytes(Buffer.concat([hdr, body]), 2),
          ).rejects.toThrow(/unexpected_message/i);
          clearTimeout(timer);
          client.close();
          server.close();
          resolve();
        } catch (e) {
          clearTimeout(timer);
          reject(e);
        }
      });
      await client.connect();
    });
  }, 15_000);
});

describe("P2: invalid key_share is illegal_parameter (not timeout)", () => {
  test("all-zero X25519 ClientHello key_share fails promptly after cookie", async () => {
    // Arrange
    const serverTransport = await UdpTransport.init("udp4");
    const server = new DtlsServer({
      transport: serverTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "none", // prompt failure after CH accepted
    });

    const zero = Buffer.alloc(32, 0);
    const probe = build13ClientHelloRecord({ keyExchange: zero });

    // Act / Assert: all-zero は illegal_parameter で即 fail
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("all-zero key_share should fail promptly")),
        5_000,
      );
      server.onError.subscribe((e) => {
        clearTimeout(timer);
        try {
          expect(e.message).toMatch(
            /illegal_parameter|all-zero|key_share|ECDH/i,
          );
          server.close();
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      serverTransport.onData?.(probe, ["127.0.0.1", 9] as any);
    });
  }, 8_000);
});

describe("P2: CertificateRequest scheme mismatch declines with empty Certificate", () => {
  test("RSA client + ECDSA-only CertificateRequest → empty cert then server certificate_required", async () => {
    // Arrange: server mutual-auth but only advertises ECDSA in CR via patch
    const serverTransport = await UdpTransport.init("udp4");
    const clientTransport = await UdpTransport.init("udp4");
    clientTransport.rinfo = serverTransport.address;

    const server = new DtlsServer({
      transport: serverTransport,
      cert: ecdsaP256CertPem,
      key: ecdsaP256KeyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "none",
      certificateRequest: true,
    });
    // RSA client cert
    const client = new DtlsClient({
      transport: clientTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "none",
    });

    // CR の signature_algorithms を ECDSA のみに制限（RSA client は empty Certificate）
    const eng = (server as any).engine13;
    eng.localOfferedSignatureSchemes = [
      SignatureScheme13.ecdsa_secp256r1_sha256,
    ];

    // Act / Assert: client declines (empty cert); server policy rejects
    await new Promise<void>(async (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("scheme mismatch decline timeout")),
        12_000,
      );
      let done = false;
      const finish = (e: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        expect(
          /certificate_required|Certificate|mutual auth|fatal alert/i.test(
            e.message,
          ),
        ).toBe(true);
        client.close();
        server.close();
        resolve();
      };
      server.onError.subscribe(finish);
      client.onError.subscribe(finish);
      try {
        await client.connect();
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }, 15_000);
});

describe("P1: pre-cookie HRR is non-retransmitting; unresponsive source does not fail server", () => {
  test("HRR to silent peer then legitimate client still connects", async () => {
    // Arrange: 応答しない送信元へ cookie HRR を送った後でも正規クライアントが接続できる
    const serverTransport = await UdpTransport.init("udp4");
    const clientTransport = await UdpTransport.init("udp4");
    clientTransport.rinfo = serverTransport.address;

    const server = new DtlsServer({
      transport: serverTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "dtls-cookie",
    });
    const client = new DtlsClient({
      transport: clientTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "dtls-cookie",
    });

    // Act: 無応答 source が CH を送り HRR を受ける（再送しない / fail しない）
    const silentCh = build13ClientHelloRecord();
    serverTransport.onData?.(silentCh, ["198.51.100.9", 4444] as any);
    await new Promise((r) => setTimeout(r, 50));
    const eng = (server as any).engine13;
    // Assert: pre-cookie HRR は pending retransmit を占有しない
    expect(eng.getPendingFlightSize?.() ?? eng.pendingFlight?.length ?? 0).toBe(
      0,
    );

    // Act / Assert: 正規クライアントが接続完了する
    await new Promise<void>(async (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("legit client after silent HRR timeout")),
        20_000,
      );
      client.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      server.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      client.onConnect.subscribe(() => {
        clearTimeout(timer);
        client.close();
        server.close();
        resolve();
      });
      await client.connect();
    });
  }, 25_000);
});

describe("P1: peer close_notify lifecycle", () => {
  test("peer close() fires local onClose and clears connected", async () => {
    // Arrange: 双方向接続後に server が close
    const serverTransport = await UdpTransport.init("udp4");
    const clientTransport = await UdpTransport.init("udp4");
    clientTransport.rinfo = serverTransport.address;
    const server = new DtlsServer({
      transport: serverTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "none",
    });
    const client = new DtlsClient({
      transport: clientTransport,
      cert: certPem,
      key: keyPem,
      protocolVersions: [DtlsVersion.V1_3],
      addressValidation: "none",
    });

    // Act / Assert: 双方 connected 後に server close → client onClose
    await new Promise<void>(async (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("close_notify lifecycle timeout")),
        15_000,
      );
      client.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      server.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      client.onClose.subscribe(() => {
        try {
          // Assert: 公開状態がローカル close と一致
          expect(client.connected).toBe(false);
          const eng = (client as any).engine13;
          expect(eng.connected).toBe(false);
          expect(eng.closed || eng.isClosed?.()).toBe(true);
          clearTimeout(timer);
          client.close();
          resolve();
        } catch (e) {
          clearTimeout(timer);
          reject(e);
        }
      });
      // 双方の markConnected を待ってから close（client 先行 race を避ける）
      await Promise.all([
        new Promise<void>((r) => client.onConnect.once(r)),
        new Promise<void>((r) => server.onConnect.once(r)),
        client.connect(),
      ]);
      // Act: サーバが close_notify を送って終了
      server.close();
    });
  }, 20_000);
});

describe("P2/P3: strict cookie and CertificateVerify codecs", () => {
  test("CookieExtension rejects empty and trailing bytes", () => {
    // Arrange / Act / Assert: 空 cookie と trailing を拒否
    expect(() => CookieExtension.fromData(Buffer.from([0x00, 0x00]))).toThrow(
      /empty/i,
    );
    const good = CookieExtension.fromData(
      Buffer.from([0x00, 0x02, 0xaa, 0xbb]),
    );
    expect(good.cookie.equals(Buffer.from([0xaa, 0xbb]))).toBe(true);
    expect(() =>
      CookieExtension.fromData(Buffer.from([0x00, 0x02, 0xaa, 0xbb, 0xff])),
    ).toThrow(/length mismatch/i);
  });

  test("stateless address cookie embeds hashes, group, expiry; binds peer", async () => {
    // Arrange: 実 ClientHello body で immutable hash を検証
    const secret = randomBytes(16);
    const group = NamedCurveAlgorithm.x25519_29;
    const kp = generateKeyPair(group);
    const curves = EllipticCurves.createEmpty();
    curves.data = [group] as any;
    const ch = new ClientHello(
      WireVersion.DTLS_1_2,
      new DtlsRandom(),
      Buffer.alloc(0),
      Buffer.alloc(0),
      [CipherSuite.TLS_AES_128_GCM_SHA256_0x1301],
      [0],
      [
        SupportedVersions.forClient([DTLS_1_3_VERSION]).clientExtension,
        curves.extension,
        KeyShare.forClient([{ group, keyExchange: kp.publicKey }])
          .clientExtension,
        SignatureAlgorithms.create().extension,
      ],
    );
    const ch1 = ch.serialize();
    const peer = "203.0.113.10:40000";
    const now = Math.floor(Date.now() / 1000);
    // Act
    const cookie = mintAddressCookie(secret, peer, ch1, {
      selectedGroup: 29,
      nowSec: now,
    });
    expect(cookie.length).toBe(ADDRESS_COOKIE_LENGTH);
    const ok = verifyAddressCookie(secret, cookie, peer, { nowSec: now });
    // Assert
    expect(ok).toBeTruthy();
    expect(ok!.ch1MessageHash.equals(clientHelloMessageHash(ch1))).toBe(true);
    expect(
      ok!.ch1ImmutableHash.equals(
        clientHelloImmutableFieldsHash(ch1, { hrrSelectedGroup: 29 }),
      ),
    ).toBe(true);
    expect(ok!.selectedGroup).toBe(29);
    expect(
      verifyAddressCookie(secret, cookie, "198.51.100.1:1"),
    ).toBeUndefined();
    // expiry
    expect(
      verifyAddressCookie(secret, cookie, peer, {
        nowSec: now + 120,
        maxAgeSec: 60,
      }),
    ).toBeUndefined();
  });

  test("CertificateVerify13 rejects trailing bytes", () => {
    // Arrange
    const body = Buffer.alloc(6);
    body.writeUInt16BE(0x0804, 0);
    body.writeUInt16BE(1, 2);
    body[4] = 0x01;
    body[5] = 0xff; // trailing
    // Act / Assert
    expect(() => CertificateVerify13.deSerialize(body)).toThrow(
      /length mismatch/i,
    );
  });
});

describe("P1: a refused pre-cookie ClientHello keeps the receive state", () => {
  test("a refused duplicate ClientHello1 does not rewind message_seq past a queued ClientHello2", async () => {
    // Arrange: 未関連付けの dtls-cookie server engine。CH1 は処理済み（次は seq 1）で、
    // seq 2 のメッセージが受信箱に待っている
    const { serverTransport } = createDtlsPair();
    const engine = new Dtls13Connection(
      {
        transport: serverTransport,
        cert: certPem,
        key: keyPem,
        addressValidation: "dtls-cookie",
      },
      SessionType.SERVER,
    );
    const ch1 = FragmentedHandshake.deSerialize(
      build13ClientHelloRecord().subarray(13),
    );
    const queued = { handshake: ch1, epoch: 0 };
    engine.nextReceiveSeq = 1;
    engine.handshakeInbox.set(2, queued);
    const refusal = new Error("anti-amplification: budget exhausted");
    engine.dispatchHandshake = async () => {
      throw refusal;
    };

    // Act: 重複した CH1（seq 0）が拒否される
    const result = engine.enqueueHandshake(ch1, 0);

    // Assert: 例外は伝わるが、受信位置（seq 1）と待機中のメッセージは元に戻る
    await expect(result).rejects.toBe(refusal);
    expect(engine.nextReceiveSeq).toBe(1);
    expect([...engine.handshakeInbox.entries()]).toEqual([[2, queued]]);
    engine.close();
  });
});

describe("cookie peer binding when the second ClientHello arrives from another address", () => {
  // ICE (authenticated-single-peer) の nominated pair が CH1 と CH2 の間で変わる場合を、
  // CH1 を送った後に client transport の送信元アドレスを変えて再現する
  const moveSourceAfterFirstDatagram = (
    pair: ReturnType<typeof createDtlsPair>,
  ) => {
    // PairedTransport は送信側の address を受信側の onData に渡すので、client が送るたびに
    // その datagram の送信元（[address, port]）を client の現在の送信元にする
    let source = { address: "127.0.0.1", port: 50_001 };
    const sources: string[] = [];
    const client = pair.clientTransport as unknown as { address: unknown };
    pair.clientTransport.impair = (data) => {
      sources.push(source.address);
      client.address = [source.address, source.port];
      return [data];
    };
    // server の最初の datagram（cookie 付き HRR）を送った時点で client の送信元を変える
    pair.serverTransport.impair = (data, index) => {
      if (index === 0) source = { address: "127.0.0.2", port: 50_002 };
      return [data];
    };
    return sources;
  };

  test("authenticated-single-peer: the cookie verifies when the second ClientHello arrives from another address", async () => {
    // Arrange: ICE と同じ authenticated-single-peer の server（dtls-cookie）
    const pair = createDtlsPair({
      client: { protocolVersions: [DtlsVersion.V1_3] },
      server: {
        protocolVersions: [DtlsVersion.V1_3],
        addressValidation: "dtls-cookie",
        peerIdentityMode: "authenticated-single-peer",
      },
    });
    const sources = moveSourceAfterFirstDatagram(pair);
    try {
      // Act: 接続する（CH2 は別のアドレスから届く）
      await connectDtlsPair(pair);

      // Assert: CH1 と CH2 は別のアドレスから送られ、cookie は送信元アドレスに縛られずハンドシェイクが完了する
      expect(sources[0]).toBe("127.0.0.1");
      expect(sources.at(-1)).toBe("127.0.0.2");
      expect(pair.client.isDtls13).toBe(true);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  });

  test("datagram-address: a cookie minted for another address is refused", async () => {
    // Arrange: 送信元アドレスで相手を識別する server（datagram-address、dtls-cookie）
    const pair = createDtlsPair({
      client: { protocolVersions: [DtlsVersion.V1_3] },
      server: {
        protocolVersions: [DtlsVersion.V1_3],
        addressValidation: "dtls-cookie",
        peerIdentityMode: "datagram-address",
      },
    });
    const sources = moveSourceAfterFirstDatagram(pair);
    let serverConnected = false;
    pair.server.onConnect.subscribe(() => {
      serverConnected = true;
    });
    try {
      // Act: 接続を始め、しばらく待つ
      void pair.client.connect().catch(() => {});
      await new Promise((r) => setTimeout(r, 1_500));

      // Assert: 別アドレスからの CH2 の cookie は検証に失敗し、server は接続しない（従来の動作）
      expect(sources[0]).toBe("127.0.0.1");
      expect(sources.at(-1)).toBe("127.0.0.2");
      expect(serverConnected).toBe(false);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  });
});
