import { expect, test } from "vitest";

import type { Address, Transport } from "../../../common/src";
import { DtlsClient, DtlsServer } from "../../src";
import { HashAlgorithm, SignatureAlgorithm } from "../../src/cipher/const";
import { certPem, keyPem } from "../fixture";

const signatureHash = {
  hash: HashAlgorithm.sha256_4,
  signature: SignatureAlgorithm.rsa_1,
};

/** 受信のたびに同じ配列へ送信元を書き込んで渡し、呼び出しの直後に別の値で上書きする transport。 */
class ReusedTupleTransport implements Transport {
  readonly type = "udp";
  readonly address = ["127.0.0.1", 1] as unknown as Transport["address"];
  closed = false;
  onData: (data: Buffer, addr: Address) => void = () => {};
  readonly sent: (Address | undefined)[] = [];
  private readonly tuple: [string, number] = ["", 0];
  private readonly own: [string, number];
  peer?: ReusedTupleTransport;

  constructor(own: [string, number]) {
    this.own = own;
  }

  send = async (data: Buffer, addr?: Address) => {
    this.sent.push(addr && [addr[0], addr[1]]);
    const copy = Buffer.from(data);
    setImmediate(() => this.peer?.receive(copy, this.own));
  };

  private receive(data: Buffer, from: [string, number]) {
    [this.tuple[0], this.tuple[1]] = from;
    this.onData(data, this.tuple);
    [this.tuple[0], this.tuple[1]] = ["192.0.2.99", 9];
  }

  close = async () => {
    this.closed = true;
  };
}

test("the handshake keeps the source address of each message although the transport reuses the address tuple", async () => {
  // Arrange: 送信元の配列を使い回す transport でつないだ DTLS 1.2 の client と server
  const clientTransport = new ReusedTupleTransport(["127.0.0.1", 1111]);
  const serverTransport = new ReusedTupleTransport(["127.0.0.1", 2222]);
  clientTransport.peer = serverTransport;
  serverTransport.peer = clientTransport;
  const common = {
    cert: certPem,
    key: keyPem,
    signatureHash,
    peerIdentityMode: "datagram-address" as const,
  };
  const server = new DtlsServer({ ...common, transport: serverTransport });
  const client = new DtlsClient({ ...common, transport: clientTransport });
  // ハンドシェイク処理へ渡された送信元。非同期の処理は、呼び出しの後もこれを参照する。
  const keptPeers: (Address | undefined)[] = [];
  const internals = server as unknown as {
    onHandleHandshakes: (...args: unknown[]) => Promise<void>;
  };
  const handle = internals.onHandleHandshakes;
  internals.onHandleHandshakes = (...args) => {
    keptPeers.push(args[1] as Address | undefined);
    return handle(...args);
  };
  try {
    const connected = Promise.all([
      server.onConnect.asPromise(),
      client.onConnect.asPromise(),
    ]);

    // Act: ハンドシェイクする
    await client.connect();
    await connected;

    // Assert: 保持された送信元は、配列が上書きされた後も client のまま
    expect(keptPeers.length).toBeGreaterThan(1);
    for (const peer of keptPeers) {
      expect(peer).toEqual(["127.0.0.1", 1111]);
    }

    // Assert: 接続でき、server の送信先はどれも client の本当の送信元
    expect(serverTransport.sent.length).toBeGreaterThan(0);
    for (const addr of serverTransport.sent) {
      expect(addr).toEqual(["127.0.0.1", 1111]);
    }
  } finally {
    client.close();
    server.close();
  }
}, 10_000);
