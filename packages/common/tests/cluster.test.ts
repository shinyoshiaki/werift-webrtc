import * as dgram from "node:dgram";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { startCluster } from "./cluster/harness";
import type { UdpWorkerOperations } from "./cluster/udpWorker";
import { findLoopbackUdpPortRange, LOOPBACK } from "./utils";

// node:cluster の worker では、exclusive でない dgram の bind が primary に依頼され、
// 同じハンドルが worker 間で共有される (Issue #1020)。
type UdpCluster = Awaited<ReturnType<typeof startUdpCluster>>;

const startUdpCluster = (count: number) =>
  startCluster<UdpWorkerOperations>(
    join(__dirname, "cluster/udpWorker.ts"),
    count,
  );

const hasIpv6Loopback = Object.values(networkInterfaces()).some((infos) =>
  infos?.some(({ address }) => address === "::1"),
);
const families = [
  { type: "udp4", available: true },
  { type: "udp6", available: hasIpv6Loopback },
] as const;

/** loopback の `port` に、`messages` を 1 件ずつ送る。 */
async function sendTo(
  type: dgram.SocketType,
  port: number,
  messages: string[],
) {
  const socket = dgram.createSocket(type);
  try {
    for (const message of messages) {
      await new Promise<void>((resolve, reject) =>
        socket.send(message, port, LOOPBACK[type], (error) =>
          error ? reject(error) : resolve(),
        ),
      );
    }
  } finally {
    socket.close();
  }
}

/** 各 worker の 1 本の transport に 10 件ずつ送り、宛先の worker だけに届くことを確かめる。 */
async function expectOwnDatagrams(
  { workers }: UdpCluster,
  type: dgram.SocketType,
  ports: number[],
) {
  const sent = ports.map((_, worker) =>
    Array.from({ length: 10 }, (_, i) => `worker ${worker} datagram ${i}`),
  );
  for (const [i, port] of ports.entries()) await sendTo(type, port, sent[i]);
  await vi.waitFor(
    async () =>
      expect(
        await Promise.all(workers.map((call, i) => call("received", ports[i]))),
      ).toEqual(sent),
    { timeout: 3_000 },
  );
}

describe("UdpTransport in node:cluster workers", { timeout: 60_000 }, () => {
  let cluster: UdpCluster;
  beforeEach(async () => {
    cluster = await startUdpCluster(2);
  }, 60_000);
  afterEach(() => cluster?.stop());

  for (const { type, available } of families) {
    test.skipIf(!available)(
      `ephemeral transports of two workers get their own ports and datagrams (${type})`,
      async () => {
        // Act: 2 worker がポート指定なしで 1 本ずつ開く。
        const [[a], [b]] = await Promise.all(
          cluster.workers.map((call) => call("open", type)),
        );

        // Assert: 別のポートになり、それぞれ宛てのデータグラムがすべて届く。
        expect(a).not.toBe(b);
        await expectOwnDatagrams(cluster, type, [a, b]);
      },
    );

    test.skipIf(!available)(
      `transports of two workers sharing a portRange get their own ports and datagrams (${type})`,
      async () => {
        // Arrange: 両方の worker が使う範囲。
        const portRange = await findLoopbackUdpPortRange(4, type);

        // Act: 2 worker が同じ範囲で 1 本ずつ開く。
        const [[a], [b]] = await Promise.all(
          cluster.workers.map((call) => call("open", type, { portRange })),
        );

        // Assert: 範囲の先頭から別のポートになり、それぞれ宛てのデータグラムがすべて届く。
        expect([a, b].sort((x, y) => x - y)).toEqual([
          portRange[0],
          portRange[0] + 1,
        ]);
        await expectOwnDatagrams(cluster, type, [a, b]);
      },
    );
  }

  test("workers opening transports at the same time share a range of exactly as many ports", async () => {
    // Arrange: 2 worker × 3 本でちょうど使い切る範囲。
    const portRange = await findLoopbackUdpPortRange(6);
    const all = Array.from({ length: 6 }, (_, i) => portRange[0] + i);

    for (let round = 0; round < 50; round++) {
      // Act: 両方の worker が同時に 3 本ずつ開く。
      const ports = await Promise.all(
        cluster.workers.map((call) => call("open", "udp4", { portRange }, 3)),
      );

      // Assert: 失敗も重複もなく、全ポートが 1 つずつ使われる。
      expect(ports.flat().sort((a, b) => a - b)).toEqual(all);
      await Promise.all(cluster.workers.map((call) => call("closeAll")));
    }
  });

  test("an explicit port is used by one worker at a time", async () => {
    // Arrange: worker 0 が明示したポートを使っている。
    const [port] = await findLoopbackUdpPortRange(1);
    const [first, second] = cluster.workers;
    await first("open", "udp4", { port });

    // Act / Assert: worker 1 が同じポートを開くと EADDRINUSE で reject する。
    await expect(second("open", "udp4", { port })).rejects.toMatchObject({
      code: "EADDRINUSE",
    });

    // Act: worker 0 が close してから、worker 1 が開き直す。
    await first("closeAll");
    const reopened = await second("open", "udp4", { port });

    // Assert: 同じポートを使える。
    expect(reopened).toEqual([port]);
  });

  test("one worker opens several ephemeral transports on one address without a crash", async () => {
    // Act: 1 つの worker が同じアドレスに 4 本開く (以前は ERR_INTERNAL_ASSERTION で落ちた)。
    const ports = await cluster.workers[0]("open", "udp4", {}, 4);

    // Assert: すべて別のポートになり、worker は動き続けている。
    expect(new Set(ports).size).toBe(4);
    await cluster.workers[0]("closeAll");
  });

  test("findPort skips a port another worker uses", async () => {
    // Arrange: worker 0 が範囲の先頭を使っている。
    const [min, max] = await findLoopbackUdpPortRange(2);
    await cluster.workers[0]("open", "udp4", { port: min });

    // Act: worker 1 が空きポートを探す。
    const port = await cluster.workers[1]("findPort", min, max);

    // Assert: 使用中のポートは空きとして返らない。
    expect(port).toBe(max);
  });
});
