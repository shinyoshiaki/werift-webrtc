import * as dgram from "node:dgram";
import * as diagnosticsChannel from "node:diagnostics_channel";
import * as net from "node:net";
import { binaryData, FifoQueue } from "../src";
import { UdpTransport, type UdpTransportOptions } from "../src/transport";

export const LOOPBACK = { udp4: "127.0.0.1", udp6: "::1" } as const;

/** loopback に bind 済みの UdpTransport を生成する。 */
export function createLoopbackUdpTransport(
  options: Omit<UdpTransportOptions, "interfaceAddresses"> = {},
  type: dgram.SocketType = "udp4",
) {
  return UdpTransport.init(type, { ...options, interfaceAddresses: LOOPBACK });
}

/** 127.0.0.1 のポートを占有する dgram socket を生成する。 */
export async function occupyUdpPort() {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) =>
    socket.bind({ port: 0, address: "127.0.0.1" }, resolve),
  );
  return {
    socket,
    port: socket.address().port,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

/** loopback で連続して空いている `count` 個の UDP ポートの範囲を探す。 */
export async function findLoopbackUdpPortRange(
  count: number,
  type: dgram.SocketType = "udp4",
): Promise<[number, number]> {
  for (let attempt = 0; attempt < 100; attempt++) {
    // ephemeral port より下から選び、他の socket に取られにくくする。
    const min = 12000 + Math.floor(Math.random() * 18000);
    const opened = await Promise.allSettled(
      Array.from({ length: count }, (_, i) =>
        createLoopbackUdpTransport({ port: min + i }, type),
      ),
    );
    for (const result of opened) {
      if (result.status === "fulfilled") await result.value.close();
    }
    if (opened.every(({ status }) => status === "fulfilled")) {
      return [min, min + count - 1];
    }
  }
  throw new Error(`no free range of ${count} UDP ports`);
}

/**
 * Bun が ICMP port unreachable を受けたときに socket の error として出す
 * `recvmsg ECONNREFUSED` 相当のエラーを生成する。
 */
export function createRecvmsgConnRefusedError() {
  return Object.assign(new Error("recvmsg ECONNREFUSED"), {
    code: "ECONNREFUSED",
    errno: -111,
    syscall: "recvmsg",
  });
}

/** UdpTransport の受信データを最初の 1 件だけ待つ Promise を返す。 */
export function waitForUdpData(transport: UdpTransport) {
  return new Promise<Buffer>((resolve) => {
    transport.onData = (data) => resolve(data);
  });
}

export async function createHangingStreamServer() {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;

  return {
    address: [address.address, address.port] as [string, number],
    sockets,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

/**
 * binaryData の encode / decode テスト用に、werift (dtls) で使う型を
 * 一通り含むスキーマとサンプル値を生成する。
 */
export function createBinaryDataFixture() {
  const {
    uint8,
    uint16be,
    uint24be,
    uint32be,
    uint48be,
    buffer,
    array,
    string,
  } = binaryData.types;

  const spec = {
    u8: uint8,
    u16: uint16be,
    u24: uint24be,
    u32: uint32be,
    u48: uint48be,
    version: { major: uint8, minor: uint8 },
    fixed: buffer(4),
    prefixed: buffer(uint16be),
    len: uint8,
    dynamic: buffer((ctx) => ctx.current.len),
    list: array({ type: uint16be, data: buffer(uint16be) }, uint16be, "bytes"),
    nums: array(uint16be, uint8, "bytes"),
    certs: array(buffer(uint24be), uint24be, "bytes"),
    names: array(string(uint16be), uint16be, "bytes"),
  };

  const value: binaryData.Decoded<typeof spec> = {
    u8: 0xfe,
    u16: 0xbeef,
    u24: 0xabcdef,
    u32: 0xdeadbeef,
    u48: 0x123456789abc,
    version: { major: 254, minor: 253 },
    fixed: Buffer.from([1, 2, 3, 4]),
    prefixed: Buffer.from([5, 6, 7]),
    len: 2,
    dynamic: Buffer.from([8, 9]),
    list: [
      { type: 10, data: Buffer.from([0xaa]) },
      { type: 65281, data: Buffer.alloc(0) },
    ],
    nums: [29, 23, 24],
    certs: [Buffer.from([0x30, 0x82]), Buffer.from([0x01])],
    names: ["CN=a", ""],
  };

  /** 移植前の @shinyoshiaki/binary-data@0.6.1 で value を encode した結果 */
  const legacyEncoded = Buffer.from(
    "febeefabcdefdeadbeef123456789abcfefd0102030400030506070208090009000a0001aaff01000006001d0017001800000900000230820000010100080004434e3d610000",
    "hex",
  );

  return { spec, value, legacyEncoded };
}

/** 0..count-1 を順に積んだ FifoQueue を生成する。 */
export function createFilledQueue(count: number) {
  return new FifoQueue<number>([...Array(count).keys()]);
}

/**
 * CRC の既知ベクトル。"123456789" は CRC カタログ (reveng) の check 値。
 * 長い入力は slice-by-16 の経路 (16 バイト以上) を通すための 0..255 の列で、
 * 期待値は Node.js の zlib.crc32 / 移植前の実装で求めた値。
 */
export function createCrcVectors() {
  const bytes = Buffer.from([...Array(256).keys()]);
  return {
    check: "123456789",
    crc32Check: 0xcbf43926,
    crc32cCheck: 0xe3069283,
    bytes,
    // 移植前の実装 (new Array(256) のテーブル) で求めた値
    crc32cBytes: 0x9c44184b,
    // 非 ASCII を含む文字列 (2 / 3 / 4 バイトの UTF-8 経路)
    unicode: "é€😀",
  };
}

/**
 * OS のバッファサイズは環境で変わる (Linux は 2 倍で返し、上限で切り詰める) ため、
 * 素の dgram socket に同じ値を設定して実効値の期待値を得る。未指定は OS の既定値。
 */
export async function plainUdpBufferSizes(
  requested: { recv?: number; send?: number } = {},
  type: dgram.SocketType = "udp4",
) {
  const socket = dgram.createSocket(type);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, () => resolve());
    });
    if (requested.recv !== undefined) socket.setRecvBufferSize(requested.recv);
    if (requested.send !== undefined) socket.setSendBufferSize(requested.send);
    return udpBufferSizesOf(socket);
  } finally {
    socket.close();
  }
}

/** socket の実効バッファサイズを読む。 */
export function udpBufferSizesOf(socket: dgram.Socket) {
  return {
    recv: socket.getRecvBufferSize(),
    send: socket.getSendBufferSize(),
  };
}

/** UDP バッファサイズとして無効な値 (型を破った JavaScript からの値も含む)。 */
export const INVALID_UDP_BUFFER_SIZES = [
  0,
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  2 ** 31,
  "65536" as unknown as number,
];

/** dispose までにプロセス内で作られた dgram socket を記録する。 */
export function recordCreatedUdpSockets() {
  const sockets: dgram.Socket[] = [];
  const onSocket = (message: unknown) => {
    sockets.push((message as { socket: dgram.Socket }).socket);
  };
  diagnosticsChannel.subscribe("udp.socket", onSocket);
  return {
    sockets,
    dispose: () => {
      diagnosticsChannel.unsubscribe("udp.socket", onSocket);
    },
  };
}

/**
 * init 前の UdpTransport と、その private な init() を返す。
 * 公開 API では init() の完了前の transport に触れられない (探索中の close の検証用)。
 */
export function createUninitializedUdpTransport(options: UdpTransportOptions) {
  const transport: UdpTransport = new (UdpTransport as any)("udp4", options);
  const init = (): Promise<void> => (transport as any).init();
  return { transport, init };
}
