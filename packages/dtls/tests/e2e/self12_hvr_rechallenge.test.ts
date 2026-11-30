import { spawn } from "child_process";
import { expect, test } from "vitest";
import { UdpTransport } from "../../../common/src";
import { DtlsClient, DtlsServer } from "../../src";
import { HashAlgorithm, SignatureAlgorithm } from "../../src/cipher/const";
import { SessionType } from "../../src/cipher/suites/abstract";
import { DtlsContext } from "../../src/context/dtls";
import { TransportContext } from "../../src/context/transport";
import { Flight3 } from "../../src/flight/client/flight3";
import { flight2 } from "../../src/flight/server/flight2";
import { HandshakeType } from "../../src/handshake/const";
import { SupportedVersions } from "../../src/handshake/extensions/supportedVersions";
import { ServerHelloVerifyRequest } from "../../src/handshake/message/server/helloVerifyRequest";
import { DtlsRandom } from "../../src/handshake/random";
import { AlertDesc, ContentType } from "../../src/record/const";
import { parsePacket } from "../../src/record/receive";
import { DTLS_1_3_VERSION, DtlsVersion } from "../../src/version";
import { certPem, keyPem } from "../fixture";
import {
  arrangeFlight3Client,
  createClientHelloHandshake,
  createDtlsPair,
  createHandshakeRecord,
  createTestDtls12ClientHello,
  observeDtlsPair,
  sentRecordNumbers,
  waitUntil,
} from "../utils";

const sig = {
  hash: HashAlgorithm.sha256_4,
  signature: SignatureAlgorithm.rsa_1,
};

/**
 * P2: Flight3 must accept a second HVR (re-challenge) while flight === 3
 * instead of throwing and fatally tearing down the association.
 */
test("unit/flight3: second HVR re-challenge updates cookie without throw", async () => {
  // Arrange: minimal Flight3 with lastFlight ClientHello
  const { transport, sent, dtls, hello, udp } = await arrangeFlight3Client();
  const flight3 = new Flight3(udp, dtls);

  const hvr1 = new ServerHelloVerifyRequest(
    { major: 254, minor: 253 },
    Buffer.alloc(20, 0xaa),
  );
  const hvr2 = new ServerHelloVerifyRequest(
    { major: 254, minor: 253 },
    Buffer.alloc(20, 0xbb),
  );

  // Act: first HVR
  await flight3.exec(hvr1);
  expect(hello.cookie.equals(Buffer.alloc(20, 0xaa))).toBe(true);
  const afterFirst = sent.length;
  expect(afterFirst).toBeGreaterThan(0);

  // Simulate still waiting for ServerHello (flight 3) when re-HVR arrives
  dtls.flight = 3;
  await flight3.exec(hvr2); // must not throw
  expect(hello.cookie.equals(Buffer.alloc(20, 0xbb))).toBe(true);
  expect(sent.length).toBeGreaterThan(afterFirst);

  // After flight advanced past 3, HVR is ignored
  dtls.flight = 5;
  const n = sent.length;
  await flight3.exec(hvr1);
  expect(sent.length).toBe(n);

  await transport.close().catch(() => {});
});

/**
 * P2 E2E: invalid cookie → server re-HVR → client Flight3 re-challenge → complete.
 * Simulate by rotating server cookieSecret after first HVR so CH2 fails verify.
 */
test("e2e/self12: client handles second HVR after invalid-cookie re-challenge", async () => {
  // Arrange
  const serverTransport = await UdpTransport.init("udp4");
  const clientTransport = await UdpTransport.init("udp4");
  clientTransport.rinfo = serverTransport.address;

  const server = new DtlsServer({
    transport: serverTransport,
    cert: certPem,
    key: keyPem,
    signatureHash: sig,
  });
  const client = new DtlsClient({
    transport: clientTransport,
    cert: certPem,
    key: keyPem,
    signatureHash: sig,
  });

  let hvrCount = 0;
  const origServerSend = serverTransport.send.bind(serverTransport);
  serverTransport.send = async (buf: Buffer, addr?: any) => {
    // HVR is flight 2 and not clientHelloCommitted
    if (
      !(server as any).dtls.clientHelloCommitted &&
      buf[0] === ContentType.handshake &&
      buf.length > 13 &&
      buf[13] === 3 // hello_verify_request
    ) {
      hvrCount += 1;
      // After first HVR is on the wire, rotate cookie secret so first CH2 fails
      if (hvrCount === 1) {
        const secret = (server as any).dtls.cookieSecret as Buffer;
        secret.fill(0x5a);
      }
    }
    return origServerSend(buf, addr);
  };

  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(
      () =>
        reject(new Error(`re-HVR handshake timeout (hvrCount=${hvrCount})`)),
      25_000,
    );
    client.onConnect.subscribe(() => {
      try {
        // Assert: server issued at least 2 HVRs (first + re-challenge)
        expect(hvrCount).toBeGreaterThanOrEqual(2);
        expect(client.connected).toBe(true);
        clearTimeout(t);
        resolve();
      } catch (e) {
        clearTimeout(t);
        reject(e);
      }
    });
    client.onError.subscribe((e) => {
      clearTimeout(t);
      reject(e);
    });
    server.onError.subscribe((e) => {
      clearTimeout(t);
      reject(e);
    });
    void client.connect();
  });

  client.close();
  server.close();
  await clientTransport.close().catch(() => {});
  await serverTransport.close().catch(() => {});
}, 30_000);

type WireHs = {
  epoch: number;
  recordSeq: number;
  type: number;
  messageSeq: number;
};

/**
 * DTLS 1.2 handshake fragments: epoch + record sequence + message_seq.
 * Read-only on the wire buffer — must never throw or mutate TX bytes.
 */
function handshakeSeqsFromDatagram(buf: Buffer): WireHs[] {
  const out: WireHs[] = [];
  try {
    let start = 0;
    while (buf.length > start + 13) {
      const contentType = buf[start];
      const epoch = buf.readUInt16BE(start + 3);
      const recordSeq = buf.readUIntBE(start + 5, 6);
      const fragLen = buf.readUInt16BE(start + 11);
      const recEnd = start + 13 + fragLen;
      if (buf.length < recEnd) break;
      if (contentType === ContentType.handshake && fragLen >= 12) {
        let off = start + 13;
        while (off + 12 <= recEnd) {
          const type = buf[off];
          const messageSeq = buf.readUInt16BE(off + 4);
          const fragmentLength = buf.readUIntBE(off + 9, 3);
          out.push({ epoch, recordSeq, type, messageSeq });
          const next = off + 12 + fragmentLength;
          if (next <= off) break;
          off = next;
        }
      }
      start = recEnd;
    }
  } catch {
    // Observation only — never block the datagram.
  }
  return out;
}

function firstOfType(rows: WireHs[], type: number): WireHs | undefined {
  return rows.find((r) => r.type === type);
}

function firstNOfType(rows: WireHs[], type: number, n: number): WireHs[] {
  return rows.filter((r) => r.type === type).slice(0, n);
}

/** Same (epoch, recordSeq) must not appear twice among distinct records. */
function assertUniqueEpochRecordSeq(rows: WireHs[]) {
  const seen = new Set<string>();
  for (const r of rows) {
    const key = `${r.epoch}:${r.recordSeq}`;
    expect(seen.has(key), `duplicate epoch/record_seq ${key}`).toBe(false);
    seen.add(key);
  }
}

/**
 * P2 unit: re-HVR は ClientHello の message_seq に合わせ、record_seq は巻き戻さない。
 */
test("unit/flight2: HVR echoes the message_seq and the record sequence number of the ClientHello", async () => {
  // Arrange
  const transport = await UdpTransport.init("udp4");
  const sent: Buffer[] = [];
  transport.send = async (buf: Buffer) => {
    sent.push(Buffer.from(buf));
  };
  const dtls = new DtlsContext({ transport } as any, SessionType.SERVER);
  const udp = new TransportContext(transport);
  const hello = createTestDtls12ClientHello();

  // Act: CH（message_seq 0、レコード 7）→ HVR、続けて CH（message_seq 1、レコード 9）→ 再 HVR、
  // その後 server が自分のレコードを 1 つ送る
  flight2(udp, dtls)(hello, ["127.0.0.1", 9], 0, undefined, 7);
  flight2(udp, dtls)(hello, ["127.0.0.1", 9], 1, undefined, 9);
  const next = dtls.nextRecordSequenceNumber(0);

  // Assert: HVR は 1 レコードで、ClientHello の message_seq とレコード番号を返し
  //（RFC 6347 §4.2.1 / errata 5186）、cookie 前なので server の採番（レコード番号・
  // handshake の message_seq）は変えない
  expect(sent.length).toBe(2);
  const hvr0 = handshakeSeqsFromDatagram(sent[0]);
  const hvr1 = handshakeSeqsFromDatagram(sent[1]);
  expect(hvr0).toHaveLength(1);
  expect(hvr1).toHaveLength(1);
  expect(hvr0[0].type).toBe(HandshakeType.hello_verify_request_3);
  expect(hvr1[0].type).toBe(HandshakeType.hello_verify_request_3);
  expect(hvr0[0].messageSeq).toBe(0);
  expect(hvr1[0].messageSeq).toBe(1);
  expect(hvr0[0].epoch).toBe(0);
  expect(hvr0[0].recordSeq).toBe(7);
  expect(hvr1[0].recordSeq).toBe(9);
  // 未使用の epoch 0 の最初の番号 0（ClientHello の番号を引き継がない）
  expect(next).toBe(0);
  expect(dtls.sequenceNumber).toBe(0);

  await transport.close().catch(() => {});
});

/**
 * P2 E2E: cookie re-challenge の wire 上 handshake / record sequence。
 * CH1=0 → HVR1 msg=0 → CH2=1 → HVR2 msg=1 rec>HVR1 → CH3=1（cookie 付き ClientHello は
 * 再チャレンジでも message_seq 1 のまま。OpenSSL の DTLSv1_listen() に合わせる）→ SH msg=1 rec>HVR2
 */
test("e2e/self12: re-HVR wire message_seq and record_seq progress", async () => {
  // Arrange
  const serverTransport = await UdpTransport.init("udp4");
  const clientTransport = await UdpTransport.init("udp4");
  clientTransport.rinfo = serverTransport.address;

  const server = new DtlsServer({
    transport: serverTransport,
    cert: certPem,
    key: keyPem,
    signatureHash: sig,
  });
  const client = new DtlsClient({
    transport: clientTransport,
    cert: certPem,
    key: keyPem,
    signatureHash: sig,
  });

  const clientHs: WireHs[] = [];
  const serverHs: WireHs[] = [];
  let hvrCount = 0;

  const origClientSend = clientTransport.send.bind(clientTransport);
  clientTransport.send = async (buf: Buffer, addr?: any) => {
    clientHs.push(...handshakeSeqsFromDatagram(buf));
    return origClientSend(buf, addr);
  };

  const origServerSend = serverTransport.send.bind(serverTransport);
  serverTransport.send = async (buf: Buffer, addr?: any) => {
    for (const hs of handshakeSeqsFromDatagram(buf)) {
      serverHs.push(hs);
      if (hs.type === HandshakeType.hello_verify_request_3) {
        hvrCount += 1;
        // 最初の HVR 送信直後に cookie secret を回し、CH2 を invalid にする
        if (hvrCount === 1) {
          const secret = (server as any).dtls.cookieSecret as Buffer;
          secret.fill(0x5a);
        }
      }
    }
    return origServerSend(buf, addr);
  };

  // Act: re-challenge 付きフルハンドシェイク
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(
      () =>
        reject(
          new Error(`re-HVR seq handshake timeout (hvrCount=${hvrCount})`),
        ),
      25_000,
    );
    client.onConnect.subscribe(() => {
      clearTimeout(t);
      resolve();
    });
    client.onError.subscribe((e) => {
      clearTimeout(t);
      reject(e);
    });
    server.onError.subscribe((e) => {
      clearTimeout(t);
      reject(e);
    });
    void client.connect();
  });

  // Assert: handshake message_seq と record sequence の両方
  const chs = firstNOfType(clientHs, HandshakeType.client_hello_1, 3);
  const hvrs = firstNOfType(serverHs, HandshakeType.hello_verify_request_3, 2);
  const sh = firstOfType(serverHs, HandshakeType.server_hello_2);
  const cert = firstOfType(serverHs, HandshakeType.certificate_11);
  expect(hvrCount).toBeGreaterThanOrEqual(2);
  expect(chs.map((c) => c.messageSeq)).toEqual([0, 1, 1]);
  expect(hvrs[0].messageSeq).toBe(0);
  expect(hvrs[1].messageSeq).toBe(1);
  expect(sh?.messageSeq).toBe(1);
  expect(cert?.messageSeq).toBe(2);
  expect(hvrs[0].epoch).toBe(0);
  expect(hvrs[1].epoch).toBe(0);
  expect(sh?.epoch).toBe(0);
  expect(hvrs[1].recordSeq).toBeGreaterThan(hvrs[0].recordSeq);
  expect(sh!.recordSeq).toBeGreaterThan(hvrs[1].recordSeq);
  // 最初の Flight4 再送より前（HVR1/HVR2 + 初回 SH..）で record_seq 重複なし
  const firstSh = serverHs.findIndex(
    (r) => r.type === HandshakeType.server_hello_2,
  );
  const secondSh = serverHs.findIndex(
    (r, i) => r.type === HandshakeType.server_hello_2 && i > firstSh,
  );
  assertUniqueEpochRecordSeq(
    secondSh === -1 ? serverHs : serverHs.slice(0, secondSh),
  );
  expect(client.connected).toBe(true);
  expect(server.connected).toBe(true);

  client.close();
  server.close();
  await clientTransport.close().catch(() => {});
  await serverTransport.close().catch(() => {});
}, 30_000);

/**
 * P2: replay window を持つ OpenSSL DTLS 1.2 client でも re-HVR 後に接続できる。
 * HVR2 が HVR1 と同じ record_seq だと OpenSSL が replay discard して timeout する。
 */
test("e2e/openssl: re-HVR after cookie rotation completes DTLS 1.2", async () => {
  // Arrange
  const serverTransport = await UdpTransport.init("udp4");
  const server = new DtlsServer({
    transport: serverTransport,
    cert: certPem,
    key: keyPem,
    signatureHash: sig,
  });

  const serverHs: WireHs[] = [];
  let hvrCount = 0;
  const origServerSend = serverTransport.send.bind(serverTransport);
  serverTransport.send = async (buf: Buffer, addr?: any) => {
    for (const hs of handshakeSeqsFromDatagram(buf)) {
      serverHs.push(hs);
      if (hs.type === HandshakeType.hello_verify_request_3) {
        hvrCount += 1;
        if (hvrCount === 1) {
          const secret = (server as any).dtls.cookieSecret as Buffer;
          secret.fill(0x5a);
        }
      }
    }
    return origServerSend(buf, addr);
  };

  const openssl = spawn("openssl", [
    "s_client",
    "-dtls1_2",
    "-connect",
    `127.0.0.1:${serverTransport.port}`,
  ]);
  openssl.stdout?.setEncoding("ascii");

  // Act: OpenSSL client が re-HVR を受けて接続し、app data を受信する
  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        reject(
          new Error(
            `openssl re-HVR timeout (hvrCount=${hvrCount} hvrs=${serverHs
              .filter((h) => h.type === HandshakeType.hello_verify_request_3)
              .map((h) => `msg=${h.messageSeq}/rec=${h.recordSeq}`)
              .join(",")})`,
          ),
        );
      }, 15_000);
      server.onConnect.subscribe(() => {
        void server.send(Buffer.from("re-hvr-openssl"));
      });
      server.onError.subscribe((e) => {
        clearTimeout(t);
        reject(e);
      });
      openssl.stdout?.on("data", (data: string) => {
        if (data.includes("re-hvr-openssl")) {
          clearTimeout(t);
          resolve();
        }
      });
      openssl.on("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
    });

    // Assert: 2 回の HVR があり record_seq は増加、handshake 完了
    const hvrs = firstNOfType(
      serverHs,
      HandshakeType.hello_verify_request_3,
      2,
    );
    const sh = firstOfType(serverHs, HandshakeType.server_hello_2);
    expect(hvrCount).toBeGreaterThanOrEqual(2);
    expect(hvrs[0].messageSeq).toBe(0);
    expect(hvrs[1].messageSeq).toBe(1);
    expect(hvrs[1].recordSeq).toBeGreaterThan(hvrs[0].recordSeq);
    expect(sh).toBeTruthy();
    expect(sh!.recordSeq).toBeGreaterThan(hvrs[1].recordSeq);
    expect(server.connected).toBe(true);
  } finally {
    openssl.kill("SIGTERM");
    try {
      server.close();
    } catch {
      /* */
    }
    await serverTransport.close().catch(() => {});
  }
}, 20_000);

/**
 * 高遅延・複製のある経路: cookie 付き ClientHello（message_seq 1）を送った後に届く
 * 初回 ClientHello への HelloVerifyRequest（message_seq 0）は古い応答であり、
 * 使用中の cookie と同じ HelloVerifyRequest は複製なので、どちらも再チャレンジとして
 * 扱わない。message_seq を echo する server の再チャレンジ（最新の message_seq）と、
 * message_seq 0 のまま現在の ClientHello のレコード番号を返す server（OpenSSL の
 * DTLSv1_listen()、RFC 6347 §4.2.1）の再チャレンジは処理する。
 */
test("unit/flight3: HVRs for an older ClientHello or with the cookie in use are ignored; re-challenges are followed", async () => {
  // Arrange: message_seq 0 の ClientHello を送信済みの client 状態
  const { transport, sent, dtls, hello, udp, hvr } = await arrangeFlight3Client(
    {
      sentClientHello: true,
    },
  );
  /** ServerHello 待ち（flight 3）で HelloVerifyRequest を処理させる */
  const receive = async (
    fill: number,
    messageSeq: number,
    recordSequence?: number,
  ) => {
    await new Flight3(udp, dtls).exec(hvr(fill), messageSeq, recordSequence);
    dtls.flight = 3;
  };
  /** cookie・message_seq・送信数・再送世代が変わっていないことを確かめる */
  const expectUnchanged = (fill: number, messageSeq: number) => {
    const before = { sent: sent.length, generation: dtls.hvrGeneration };
    return () => {
      expect(hello.cookie.equals(Buffer.alloc(20, fill))).toBe(true);
      expect(hello.messageSeq).toBe(messageSeq);
      expect(sent.length).toBe(before.sent);
      expect(dtls.hvrGeneration).toBe(before.generation);
    };
  };

  // Act: 初回 ClientHello への HelloVerifyRequest（message_seq 0）を処理する
  await receive(0xa1, 0);
  // Assert: cookie 付き ClientHello を message_seq 1 で送る
  expect(hello.cookie.equals(Buffer.alloc(20, 0xa1))).toBe(true);
  expect(hello.messageSeq).toBe(1);

  // Act: 初回 ClientHello の別コピーへの HelloVerifyRequest（message_seq 0、別 cookie）が届く
  let check = expectUnchanged(0xa1, 1);
  await receive(0xa2, 0);
  // Assert: 古い応答なので何も変えず、何も送らない
  check();

  // Act: 使用中の cookie と同じ HelloVerifyRequest（経路上の複製）が届く
  check = expectUnchanged(0xa1, 1);
  await receive(0xa1, 1);
  // Assert: 複製なので何も変えず、何も送らない
  check();

  // Act: 初回 ClientHello のコピーのレコード番号を返す古い応答（message_seq 0、別 cookie）が届く
  const firstRecord = dtls.cookieClientHelloFirstRecordSequence as number;
  check = expectUnchanged(0xa1, 1);
  await receive(0xa3, 0, firstRecord - 1);
  // Assert: cookie 付き ClientHello より前のレコードへの応答なので何も変えない
  check();

  // Act: message_seq を echo する server の再チャレンジ（message_seq 1、新しい cookie）が届く
  let afterIgnored = sent.length;
  await receive(0xb1, 1);
  // Assert: 新しい cookie で ClientHello を出し直す（message_seq は 1 のまま）
  expect(hello.cookie.equals(Buffer.alloc(20, 0xb1))).toBe(true);
  expect(hello.messageSeq).toBe(1);
  expect(sent.length).toBeGreaterThan(afterIgnored);

  // Act: OpenSSL の DTLSv1_listen() の再チャレンジ（message_seq 0 のまま、
  // 現在の cookie 付き ClientHello のレコード番号を返す、新しい cookie）が届く
  afterIgnored = sent.length;
  const currentRecord = dtls.cookieClientHelloFirstRecordSequence as number;
  await receive(0xc1, 0, currentRecord);
  // Assert: 再チャレンジとして新しい cookie で ClientHello を出し直す（message_seq は 1 のまま）
  expect(hello.cookie.equals(Buffer.alloc(20, 0xc1))).toBe(true);
  expect(hello.messageSeq).toBe(1);
  expect(sent.length).toBeGreaterThan(afterIgnored);

  await transport.close().catch(() => {});
});

test("a pre-cookie ClientHello with the largest record number does not move the server's counters", async () => {
  // Arrange: 正規の client と接続する server に、別の送信元から cookie なしの
  // ClientHello（レコード番号 2^48 − 1）を先に届ける。その HelloVerifyRequest は client へ届けない
  const pair = createDtlsPair();
  const seen = observeDtlsPair(pair);
  const largest = 2 ** 48 - 1;
  pair.serverTransport.impair = (data) =>
    parsePacket(data).some(
      (p) => p.recordLayerHeader.sequenceNumber === largest,
    )
      ? []
      : [data];
  const spoofed = createHandshakeRecord(
    createClientHelloHandshake({ random: new DtlsRandom() }),
    { sequenceNumber: largest },
  );

  // Act: 偽の ClientHello を受けた後に、正規の client が接続する
  pair.serverTransport.onData(spoofed, { address: "10.0.0.9", port: 9 } as any);
  void pair.client.connect().catch(() => {});
  await waitUntil(() => seen.clientConnected && seen.serverConnected, 5000);

  // Assert: 偽の ClientHello は server の採番を動かさず、正規の client と接続する
  // （server の HelloVerifyRequest 以外のレコード番号は 2^48 − 1 に届かない）
  expect(seen.serverErrors).toEqual([]);
  expect(seen.clientConnected && seen.serverConnected).toBe(true);
  const own = sentRecordNumbers(pair.serverTransport.sent).filter(
    (n) => !n.endsWith(`:${largest}`),
  );
  expect(own.length).toBeGreaterThan(0);
});

/**
 * 独自に採番する server（変更前の werift など）: HelloVerifyRequest のレコード番号は
 * client の ClientHello の番号ではない。小さい番号でも、新しい cookie で現在の
 * message_seq を返す再チャレンジには従い、message_seq 0 の古い応答は捨てる。
 */
test("unit/flight3: a re-challenge from a server that numbers its records independently is followed", async () => {
  // Arrange: message_seq 0 の ClientHello を送信済みの client 状態
  const { transport, sent, dtls, hello, udp, hvr } = await arrangeFlight3Client(
    { sentClientHello: true },
  );
  const receive = async (fill: number, messageSeq: number, record: number) => {
    await new Flight3(udp, dtls).exec(hvr(fill), messageSeq, record);
    dtls.flight = 3;
  };

  // Act: 最初の HelloVerifyRequest（server 独自の番号 7）を処理する
  await receive(0xa1, 0, 7);
  // Assert: cookie 付き ClientHello を送り、そのレコード番号は server の番号と無関係
  expect(hello.cookie.equals(Buffer.alloc(20, 0xa1))).toBe(true);
  expect(dtls.clientHelloRecordSequences.has(7)).toBe(false);

  // Act: 古い応答（message_seq 0、別 cookie、client の ClientHello にない番号 5）が届く
  const before = sent.length;
  await receive(0xa2, 0, 5);
  // Assert: 古い応答として捨て、何も送らない
  expect(hello.cookie.equals(Buffer.alloc(20, 0xa1))).toBe(true);
  expect(sent.length).toBe(before);

  // Act: 再チャレンジ（message_seq 1、新しい cookie、client の ClientHello にない server 独自の番号 3）が届く
  await receive(0xb1, 1, 3);
  // Assert: echo でない番号なので message_seq と cookie で判定し、再チャレンジとして新しい cookie で送り直す
  expect(dtls.clientHelloRecordSequences.has(3)).toBe(false);
  expect(hello.cookie.equals(Buffer.alloc(20, 0xb1))).toBe(true);
  expect(sent.length).toBeGreaterThan(before);

  await transport.close().catch(() => {});
});

/**
 * dual-stack client の cookie 付き ClientHello（Flight1 が送る、message_seq 0）では、
 * message_seq 0 は最初の ClientHello への応答すべてと同じ値で、再チャレンジの印にならない。
 * client が送ったことのないレコード番号（独自に採番する server）の message_seq 0 の
 * HelloVerifyRequest は、cookie が新しくても古い応答として捨てる。
 */
test("unit/flight3: on the dual-stack cookie path, an HVR with message_seq 0 and a number this client never sent is ignored", async () => {
  // Arrange: 最初の ClientHello をレコード 0 で送り、cookie A の ClientHello を
  // レコード 0x10000 から送った dual-stack client の状態
  const firstRecord = 0x10000;
  const { transport, sent, dtls, hello, udp, hvr } = await arrangeFlight3Client(
    {
      dualStackCookieClientHello: {
        cookieFill: 0xa1,
        firstClientHelloRecords: [0],
        firstRecord,
      },
    },
  );
  const receive = (fill: number, messageSeq: number, record: number) =>
    new Flight3(udp, dtls).exec(hvr(fill), messageSeq, record);
  const before = { sent: sent.length, generation: dtls.hvrGeneration };

  // Act: 独自採番の server が最初の ClientHello の再送に返した遅れた応答
  // （message_seq 0、別の cookie、client の ClientHello にない番号 1 と 2）が届く
  await receive(0xa2, 0, 1);
  await receive(0xa3, 0, 2);
  // Act: 最初の ClientHello を echo する遅れた応答（番号 0）が届く
  await receive(0xa4, 0, 0);

  // Assert: どれも古い応答として捨て、cookie・送信数・再送世代を変えない
  expect(hello.cookie.equals(Buffer.alloc(20, 0xa1))).toBe(true);
  expect(sent.length).toBe(before.sent);
  expect(dtls.hvrGeneration).toBe(before.generation);

  // Act: cookie 付き ClientHello のレコード番号を echo する再チャレンジ（message_seq 0）が届く
  await receive(0xb1, 0, firstRecord);
  // Assert: echo する server の再チャレンジには従い、新しい cookie・同じ message_seq で送り直す
  expect(hello.cookie.equals(Buffer.alloc(20, 0xb1))).toBe(true);
  expect(hello.messageSeq).toBe(0);
  expect(sent.length).toBeGreaterThan(before.sent);

  await transport.close().catch(() => {});
});

/**
 * 独自に採番する server の番号が偶然 client の ClientHello のレコード番号と同じで、
 * 使用中の cookie の HelloVerifyRequest を繰り返した場合: echo とみなして従うが、
 * 送り直す ClientHello は cookie も message_seq も同じ（再送と同じ内容）。
 */
test("unit/flight3: a repeated HVR whose record number collides with a ClientHello record resends the same ClientHello", async () => {
  // Arrange: cookie 付き ClientHello を送信済みの client 状態
  const { transport, sent, dtls, hello, udp, hvr } = await arrangeFlight3Client(
    { sentClientHello: true },
  );
  await new Flight3(udp, dtls).exec(hvr(0xa1), 0, 1);
  dtls.flight = 3;
  const current = dtls.cookieClientHelloFirstRecordSequence as number;
  const before = { sent: sent.length, messageSeq: hello.messageSeq };

  // Act: 使用中の cookie の HelloVerifyRequest が、現在の ClientHello と同じレコード番号で届く
  await new Flight3(udp, dtls).exec(hvr(0xa1), 0, current);

  // Assert: ClientHello を送り直すが、cookie と message_seq は変わらない（再送と同じ内容）
  expect(sent.length).toBeGreaterThan(before.sent);
  expect(hello.cookie.equals(Buffer.alloc(20, 0xa1))).toBe(true);
  expect(hello.messageSeq).toBe(before.messageSeq);

  await transport.close().catch(() => {});
});

/**
 * 再チャレンジの ClientHello は同じ message_seq で送り直すため、message_seq では
 * 古い cookie 付き ClientHello のコピーへの応答と現在の ClientHello への再チャレンジを
 * 区別できない。レコード番号が古いコピーのものなら、新しい cookie でも捨てる。
 */
test("unit/flight3: a late HVR echoing an older cookie ClientHello copy is ignored although its cookie is new and its message_seq current", async () => {
  // Arrange: cookie A の ClientHello（レコード recA）を送り、再チャレンジ B1（recA を echo）に
  // 従って cookie B1 の ClientHello（レコード recB）を送り直した client 状態
  const { transport, sent, dtls, hello, udp, hvr } = await arrangeFlight3Client(
    { sentClientHello: true },
  );
  const receive = async (fill: number, messageSeq: number, record: number) => {
    await new Flight3(udp, dtls).exec(hvr(fill), messageSeq, record);
    dtls.flight = 3;
  };
  await receive(0xa1, 0, 0);
  const recA = dtls.cookieClientHelloFirstRecordSequence as number;
  await receive(0xb1, 1, recA);
  const recB = dtls.cookieClientHelloFirstRecordSequence as number;
  expect(hello.cookie.equals(Buffer.alloc(20, 0xb1))).toBe(true);
  expect(recB).toBeGreaterThan(recA);
  const before = { sent: sent.length, generation: dtls.hvrGeneration };

  // Act: 古いコピー（recA）への遅延した応答 B2（新しい cookie、message_seq 1）が届く
  await receive(0xb2, 1, recA);

  // Assert: 古い応答として捨て、cookie・送信数・再送世代を変えない
  expect(hello.cookie.equals(Buffer.alloc(20, 0xb1))).toBe(true);
  expect(sent.length).toBe(before.sent);
  expect(dtls.hvrGeneration).toBe(before.generation);
  expect(hello.messageSeq).toBe(1);

  await transport.close().catch(() => {});
});

test("a pre-cookie protocol_version alert echoes the ClientHello record number and keeps the server's counter", async () => {
  // Arrange: DTLS 1.2 専用の server と、DTLS 1.3 だけを提示する cookie なしの ClientHello（レコード 777）
  const pair = createDtlsPair({
    server: { protocolVersions: [DtlsVersion.V1_2] },
  });
  const hello = createClientHelloHandshake({
    random: new DtlsRandom(),
    extraExtensions: [
      SupportedVersions.forClient([DTLS_1_3_VERSION]).clientExtension,
    ],
  });
  const before = (pair.server as any).dtls.peekNextRecordSequenceNumber(0);

  // Act: 別の送信元からその ClientHello を server に届ける
  pair.serverTransport.onData(
    createHandshakeRecord(hello, { sequenceNumber: 777 }),
    { address: "10.0.0.9", port: 9 } as any,
  );
  await waitUntil(() => pair.serverTransport.sent.length > 0, 2000);

  // Assert: protocol_version の alert は ClientHello のレコード番号を返し、
  // server の epoch 0 の採番は変わらない（cookie 前の入力で状態を変えない）
  const [alert] = parsePacket(pair.serverTransport.sent[0]);
  expect(alert.recordLayerHeader.contentType).toBe(ContentType.alert);
  expect(alert.fragment[1]).toBe(AlertDesc.ProtocolVersion);
  expect(alert.recordLayerHeader.sequenceNumber).toBe(777);
  expect((pair.server as any).dtls.peekNextRecordSequenceNumber(0)).toBe(
    before,
  );
});
