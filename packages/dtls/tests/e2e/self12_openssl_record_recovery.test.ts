import { describe, expect, test } from "vitest";
import { type Address, UdpTransport } from "../../../common/src";
import { DtlsVersion } from "../../src";
import { DtlsClient } from "../../src/client";
import { HandshakeType } from "../../src/handshake/const";
import { ContentType } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { parsePacket } from "../../src/record/receive";
import { DtlsServer } from "../../src/server";
import {
  certPem,
  keyPem,
  rsaSignatureHash,
  spawnOpensslDtls12Client,
  spawnOpensslDtls12Server,
} from "../fixture";
import {
  certificateOptions,
  largeCertificateOptions,
  sentRecordNumbers,
  wireInvariantViolations,
} from "../utils";

/**
 * DTLS 1.2 against OpenSSL, which discards a record whose epoch / sequence
 * number it already received (anti-replay window, RFC 6347 §4.1.2.6), and
 * whose last flight has no retransmission timer of its own:
 *
 * - a Finished that overtakes its ChangeCipherSpec (both in one OpenSSL
 *   datagram, split and reordered on the path) is processed once the CCS
 *   arrives;
 * - when OpenSSL's Flight6 (or only its CCS) is lost, werift's retransmitted
 *   flight carries new record sequence numbers, so OpenSSL answers it;
 * - a certificate werift splits into several records gets one sequence
 *   number per record.
 */

/**
 * How the datagram carrying the peer's ChangeCipherSpec (with its Finished)
 * reaches werift the first time: `finished-first` splits it and delivers the
 * Finished before the CCS, `lose-ccs` delivers only the Finished, `lose`
 * drops it.
 */
type Flight6Impairment = "none" | "finished-first" | "lose-ccs" | "lose";

/** Split a datagram into its records. */
const records = (data: Buffer) => parsePacket(data).map((p) => p.serialize());

/**
 * Shared Arrange: apply `impairment` to the first received datagram that
 * carries a ChangeCipherSpec, and record every datagram werift sends.
 * Call after the werift socket was created (it installs `transport.onData`).
 */
const impairPeerFlight6 = (
  transport: UdpTransport,
  impairment: Flight6Impairment,
) => {
  const sent: Buffer[] = [];
  const send = transport.send.bind(transport);
  transport.send = async (data: Buffer, addr?: Address) => {
    sent.push(Buffer.from(data));
    return send(data, addr);
  };
  const deliver = transport.onData;
  let impaired = impairment === "none";
  transport.onData = (data: Buffer, addr: Address) => {
    const parts = records(data);
    const isCcs = (r: Buffer) => r[0] === ContentType.changeCipherSpec;
    if (impaired || !parts.some(isCcs)) return deliver(data, addr);
    impaired = true;
    if (impairment === "lose") return;
    for (const r of parts.filter((r) => !isCcs(r))) deliver(r, addr);
    if (impairment === "finished-first") {
      setTimeout(() => {
        for (const r of parts.filter(isCcs)) deliver(r, addr);
      }, 20);
    }
  };
  return {
    sent,
    /** Number of ChangeCipherSpec records werift sent. */
    ccsSent: () =>
      sent.flatMap(records).filter((r) => r[0] === ContentType.changeCipherSpec)
        .length,
  };
};

/** Resolve once `marker` appears on `stdout`, reject after `timeoutMs`. */
const waitForOutput = (
  stdout: NodeJS.ReadableStream,
  marker: string,
  timeoutMs: number,
) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no "${marker}" within ${timeoutMs} ms`)),
      timeoutMs,
    );
    stdout.on("data", (data: string) => {
      if (data.includes(marker)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });

describe("e2e/self12 vs OpenSSL: werift client, OpenSSL server Flight6", () => {
  test.each([
    ["none", 1],
    ["finished-first", 1],
    ["lose-ccs", 2],
    ["lose", 2],
  ] as const)(
    "Flight6 impairment %s → connected (werift sent CCS %i time(s))",
    async (impairment, expectedCcs) => {
      // Arrange: OpenSSL s_server と werift client。OpenSSL の Flight6 の最初の
      // datagram に順序逆転・CCS 欠落・全損のいずれかを起こす
      const server = await spawnOpensslDtls12Server();
      const transport = await UdpTransport.init("udp4");
      transport.rinfo = { address: "127.0.0.1", port: server.port };
      const client = new DtlsClient({
        transport,
        cert: certPem,
        key: keyPem,
        signatureHash: rsaSignatureHash,
      });
      const wire = impairPeerFlight6(transport, impairment);
      const errors: Error[] = [];
      client.onError.subscribe((e) => errors.push(e));
      client.onConnect.subscribe(() => {
        void client.send(Buffer.from("werift_to_openssl"));
      });

      try {
        // Act: 接続してアプリデータを OpenSSL に送る
        const received = waitForOutput(
          server.stdout,
          "werift_to_openssl",
          8_000,
        );
        void client.connect().catch((e) => errors.push(e));
        await received;

        // Assert: どの場合も接続してデータが届く。順序逆転は再送なしで
        // 処理され（CCS は 1 回）、欠落は 1 回の再送で回復する。werift が
        // 送った record の epoch / sequence number はすべて異なる
        expect(errors).toEqual([]);
        expect(client.connected).toBe(true);
        expect(wire.ccsSent()).toBe(expectedCcs);
        const numbers = sentRecordNumbers(wire.sent);
        expect(new Set(numbers).size).toBe(numbers.length);
      } finally {
        client.close();
        server.close();
        await transport.close();
      }
    },
    15_000,
  );

  test("a large client certificate split into several records → connected with client authentication", async () => {
    // Arrange: クライアント証明書を要求する OpenSSL s_server と、大きな証明書の werift client
    const server = await spawnOpensslDtls12Server(["-verify", "1"]);
    const transport = await UdpTransport.init("udp4");
    transport.rinfo = { address: "127.0.0.1", port: server.port };
    const client = new DtlsClient({ ...largeCertificateOptions(), transport });
    const wire = impairPeerFlight6(transport, "none");
    const errors: Error[] = [];
    client.onError.subscribe((e) => errors.push(e));
    client.onConnect.subscribe(() => {
      void client.send(Buffer.from("large_client_cert"));
    });

    try {
      // Act: 接続してアプリデータを OpenSSL に送る
      const received = waitForOutput(server.stdout, "large_client_cert", 8_000);
      void client.connect().catch((e) => errors.push(e));
      await received;

      // Assert: 証明書は複数 record に分かれ、各 record が別の sequence number を持って接続する
      expect(errors).toEqual([]);
      const numbers = sentRecordNumbers(wire.sent);
      expect(new Set(numbers).size).toBe(numbers.length);
    } finally {
      client.close();
      server.close();
      await transport.close();
    }
  }, 15_000);
});

describe("e2e/self12 vs OpenSSL: werift server, OpenSSL client Flight5", () => {
  test.each([
    ["none", "the fixture certificate", {}],
    ["finished-first", "the fixture certificate", {}],
    ["none", "a large certificate", largeCertificateOptions()],
  ] as const)(
    "client Flight5 impairment %s, server with %s → connected without a resent Flight6",
    async (impairment, _certificate, serverOptions) => {
      // Arrange: werift server と OpenSSL s_client。client の Flight5 の CCS と
      // Finished を含む datagram を分割して Finished を先に届ける場合を含む
      const transport = await UdpTransport.init("udp4");
      const server = new DtlsServer({
        transport,
        cert: certPem,
        key: keyPem,
        signatureHash: rsaSignatureHash,
        ...serverOptions,
      });
      const wire = impairPeerFlight6(transport, impairment);
      const errors: Error[] = [];
      server.onError.subscribe((e) => errors.push(e));
      server.onConnect.subscribe(() => {
        void server.send(Buffer.from("werift_server_to_openssl"));
      });
      const client = spawnOpensslDtls12Client(transport.port);

      try {
        // Act: OpenSSL client の接続を待ち、werift server からアプリデータを送る
        await waitForOutput(client.stdout, "werift_server_to_openssl", 8_000);

        // Assert: 接続してデータが届き、Flight6 の CCS は 1 回だけ送られる。
        // werift が送った record の epoch / sequence number はすべて異なる
        expect(errors).toEqual([]);
        expect(server.connected).toBe(true);
        expect(wire.ccsSent()).toBe(1);
        const numbers = sentRecordNumbers(wire.sent);
        expect(new Set(numbers).size).toBe(numbers.length);
      } finally {
        client.close();
        server.close();
        await transport.close();
      }
    },
    15_000,
  );
});

describe("e2e/self12 vs OpenSSL: mtu matrix with a large certificate and client authentication", () => {
  test.each([
    [61, "client"],
    [1200, "client"],
    [61, "server"],
    [1200, "server"],
  ] as const)(
    "mtu=%s, werift %s → connected, every datagram within mtu and every record number unique",
    async (mtu, role) => {
      // Arrange: OpenSSL を相手に、werift 側は大きな証明書・指定 mtu・クライアント認証あり
      const transport = await UdpTransport.init("udp4");
      const errors: Error[] = [];
      const marker = `mtu_${mtu}_${role}`;
      let close: () => void;
      let output: NodeJS.ReadableStream;
      let socket: DtlsClient | DtlsServer;
      if (role === "client") {
        const server = await spawnOpensslDtls12Server(["-verify", "1"]);
        transport.rinfo = { address: "127.0.0.1", port: server.port };
        socket = new DtlsClient({
          ...largeCertificateOptions(),
          transport,
          mtu,
        });
        close = server.close;
        output = server.stdout;
      } else {
        socket = new DtlsServer({
          ...largeCertificateOptions(),
          transport,
          mtu,
          certificateRequest: true,
        });
        const client = spawnOpensslDtls12Client(transport.port, [
          "-cert",
          "./assets/cert.pem",
          "-key",
          "./assets/key.pem",
        ]);
        close = client.close;
        output = client.stdout;
      }
      const wire = impairPeerFlight6(transport, "none");
      socket.onError.subscribe((e) => errors.push(e));
      socket.onConnect.subscribe(() => {
        void socket.send(Buffer.from(marker));
      });

      try {
        // Act: 接続して werift からアプリデータを OpenSSL へ送る
        const received = waitForOutput(output, marker, 10_000);
        if (socket instanceof DtlsClient) {
          void socket.connect().catch((e) => errors.push(e));
        }
        await received;

        // Assert: 接続し、werift が送った datagram はすべて mtu 以下で、レコード番号は一意
        expect(errors).toEqual([]);
        expect(
          wireInvariantViolations(
            wire.sent.filter((d) =>
              parsePacket(d).every(
                (p) =>
                  p.recordLayerHeader.contentType !==
                  ContentType.applicationData,
              ),
            ),
            mtu,
          ),
        ).toEqual([]);
        const numbers = sentRecordNumbers(wire.sent);
        expect(new Set(numbers).size).toBe(numbers.length);
      } finally {
        close();
        socket.close();
        await transport.close();
      }
    },
    20_000,
  );
});

describe("e2e/self12 vs OpenSSL -listen: stateless cookie exchange (DTLSv1_listen)", () => {
  /** 共通 Arrange: `s_server -listen` と、送信を記録できる werift client */
  const arrangeListeningServer = async (
    mtu?: number,
    protocolVersions?: DtlsVersion[],
  ) => {
    const server = await spawnOpensslDtls12Server(["-listen"]);
    const transport = await UdpTransport.init("udp4");
    transport.rinfo = { address: "127.0.0.1", port: server.port };
    const sent: Buffer[] = [];
    const clientHelloSentAt: number[] = [];
    const helloVerifyRequestAt: { at: number; helloesSent: number }[] = [];
    const isHandshake = (data: Buffer, type: number) =>
      parsePacket(data).some(
        (p) =>
          p.recordLayerHeader.contentType === ContentType.handshake &&
          p.recordLayerHeader.epoch === 0 &&
          p.fragment[0] === type,
      );
    const send = transport.send.bind(transport);
    let rewrite: ((data: Buffer) => Buffer) | undefined;
    transport.send = (data: Buffer, ...rest: any[]) => {
      const out = rewrite ? rewrite(data) : data;
      sent.push(out);
      if (isHandshake(out, HandshakeType.client_hello_1)) {
        clientHelloSentAt.push(Date.now());
      }
      return (send as any)(out, ...rest);
    };
    const client = new DtlsClient({
      ...certificateOptions("rsa"),
      transport,
      mtu,
      ...(protocolVersions ? { protocolVersions } : {}),
    });
    const deliver = transport.onData;
    transport.onData = ((data: Buffer, ...rest: any[]) => {
      if (isHandshake(data, HandshakeType.hello_verify_request_3)) {
        helloVerifyRequestAt.push({
          at: Date.now(),
          helloesSent: clientHelloSentAt.length,
        });
      }
      return (deliver as any)(data, ...rest);
    }) as typeof transport.onData;
    const errors: Error[] = [];
    client.onError.subscribe((e) => errors.push(e));
    return {
      server,
      client,
      errors,
      sent,
      setRewrite: (f: (data: Buffer) => Buffer) => {
        rewrite = f;
      },
      /** Time from the second HelloVerifyRequest to the next ClientHello sent. */
      rechallengeAnsweredInMs: () => {
        const hvr = helloVerifyRequestAt[1];
        const next = hvr && clientHelloSentAt[hvr.helloesSent];
        return hvr === undefined || next === undefined
          ? Number.POSITIVE_INFINITY
          : next - hvr.at;
      },
      close: async () => {
        server.close();
        await client.close().catch(() => {});
      },
    };
  };

  /** Handshake message_seq of every plaintext ClientHello record werift sent. */
  const clientHelloMessageSeqs = (datagrams: Buffer[]) =>
    datagrams.flatMap((d) =>
      parsePacket(d)
        .filter(
          (p) =>
            p.recordLayerHeader.contentType === ContentType.handshake &&
            p.recordLayerHeader.epoch === 0 &&
            p.fragment[0] === HandshakeType.client_hello_1,
        )
        .map((p) => p.fragment.readUInt16BE(4)),
    );

  test.each([61, 1200])(
    "werift client with mtu %s connects to an OpenSSL server that listens with cookies (DTLSv1_listen)",
    async (mtu) => {
      // Arrange: cookie 付き ClientHello を 1 レコードで受け取る必要がある OpenSSL の待受
      const peer = await arrangeListeningServer(mtu);
      const marker = `listen_mtu_${mtu}`;
      peer.client.onConnect.subscribe(() => {
        void peer.client.send(Buffer.from(marker));
      });

      try {
        // Act: 接続して werift からアプリデータを送る
        const received = waitForOutput(peer.server.stdout, marker, 10_000);
        void peer.client.connect().catch((e) => peer.errors.push(e));
        await received;

        // Assert: エラーなく接続し、ClientHello はどれも 1 レコード（分割なし）
        expect(peer.errors).toEqual([]);
        expect(peer.client.connected).toBe(true);
        for (const d of peer.sent) {
          for (const p of parsePacket(d)) {
            if (
              p.recordLayerHeader.contentType !== ContentType.handshake ||
              p.recordLayerHeader.epoch !== 0 ||
              p.fragment[0] !== HandshakeType.client_hello_1
            )
              continue;
            const f = FragmentedHandshake.deSerialize(p.fragment);
            expect(f.fragment_length).toBe(f.length);
          }
        }
      } finally {
        await peer.close();
      }
    },
    15_000,
  );

  test("a dual-stack [1.3, 1.2] werift client on raw UDP connects to an OpenSSL server that listens with cookies (DTLSv1_listen), answering its HelloVerifyRequest with message_seq 1", async () => {
    // Arrange: 素の UDP（既定の datagram-address）の dual-stack client と、
    // cookie の後は message_seq 1 から続ける OpenSSL の待受（DTLSv1_listen）
    const peer = await arrangeListeningServer(undefined, [
      DtlsVersion.V1_3,
      DtlsVersion.V1_2,
    ]);
    const marker = "listen_dual_stack";
    peer.client.onConnect.subscribe(() => {
      void peer.client.send(Buffer.from(marker));
    });

    try {
      // Act: 接続して werift からアプリデータを送る
      const received = waitForOutput(peer.server.stdout, marker, 10_000);
      void peer.client.connect().catch((e) => peer.errors.push(e));
      await received;

      // Assert: DTLS 1.2 でエラーなく接続し、cookie 付き ClientHello は message_seq 1
      expect(peer.errors).toEqual([]);
      expect(peer.client.connected).toBe(true);
      expect(peer.client.isDtls13).toBe(false);
      expect(new Set(clientHelloMessageSeqs(peer.sent))).toEqual(
        new Set([0, 1]),
      );
    } finally {
      await peer.close();
    }
  }, 15_000);

  test("an OpenSSL DTLSv1_listen re-challenge (message_seq 0, the same deterministic cookie) is followed at once", async () => {
    // Arrange: 最初の cookie 付き ClientHello の cookie を経路上で 1 byte 壊し、
    // OpenSSL に再チャレンジ（message_seq 0 の HelloVerifyRequest）を送らせる
    const peer = await arrangeListeningServer();
    let corrupted = false;
    peer.setRewrite((data) => {
      const [p] = parsePacket(data);
      if (
        corrupted ||
        !p ||
        p.recordLayerHeader.contentType !== ContentType.handshake ||
        p.fragment[0] !== HandshakeType.client_hello_1
      ) {
        return data;
      }
      // body: version(2) random(32) session_id<1> cookie<1>
      const body = 13 + 12;
      const sessionIdLength = data[body + 34];
      const cookieLengthAt = body + 35 + sessionIdLength;
      if (data[cookieLengthAt] === 0) return data;
      corrupted = true;
      const copy = Buffer.from(data);
      copy[cookieLengthAt + 1] ^= 0xff;
      return copy;
    });
    const marker = "listen_rechallenge";
    peer.client.onConnect.subscribe(() => {
      void peer.client.send(Buffer.from(marker));
    });

    try {
      // Act: 接続して werift からアプリデータを送る
      const received = waitForOutput(peer.server.stdout, marker, 10_000);
      void peer.client.connect().catch((e) => peer.errors.push(e));
      await received;

      // Assert: 壊した cookie は拒否されて再チャレンジ（現在の ClientHello のレコード番号を
      // 返す、cookie は同じ）が届き、client はすぐに ClientHello を message_seq 2 で
      // 送り直して接続する（再チャレンジを捨てて再送タイマーに頼らない）
      expect(corrupted).toBe(true);
      expect(peer.errors).toEqual([]);
      expect(clientHelloMessageSeqs(peer.sent)).not.toContain(2);
      expect(peer.rechallengeAnsweredInMs()).toBeLessThan(250);
    } finally {
      await peer.close();
    }
  }, 15_000);
});
