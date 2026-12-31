import { join } from "node:path";
import type { QueryPacket } from "multicast-dns";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { startCluster } from "../../../common/tests/cluster/harness";
import { createMulticastDns } from "../../src/dns/lookup";
import type { IceWorkerOperations } from "./clusterWorker";

// node:cluster の worker では、exclusive でない dgram の bind が worker 間で共有され、
// 1 worker 内の 2 本目は ERR_INTERNAL_ASSERTION で worker を落とす (Issue #1020)。

const startIceCluster = (count: number) =>
  startCluster<IceWorkerOperations>(join(__dirname, "clusterWorker.ts"), count);

/** このテストの `.local` 名すべてに 192.0.2.1 と答える mDNS responder。 */
async function startMdnsResponder() {
  const suffix = `-werift-${process.pid}.local`;
  const responder = createMulticastDns();
  responder.on("query", ({ questions }: QueryPacket) => {
    for (const { name, type } of questions) {
      if (type !== "A" || !name.endsWith(suffix)) continue;
      responder.respond([{ name, type: "A", ttl: 1, data: "192.0.2.1" }]);
    }
  });
  await new Promise((resolve) => responder.once("networkInterface", resolve));
  return {
    /** `count` 個の、他と重ならない名前。 */
    names: (label: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${label}-${i}${suffix}`),
    address: "192.0.2.1",
    stop: () => new Promise<void>((resolve) => responder.destroy(resolve)),
  };
}

describe("ICE in node:cluster workers", { timeout: 60_000 }, () => {
  let cluster: Awaited<ReturnType<typeof startIceCluster>>;
  beforeEach(async () => {
    cluster = await startIceCluster(2);
  }, 60_000);
  afterEach(() => cluster?.stop());

  test("one worker gathers two connections without a crash", async () => {
    // Act: 1 つの worker で Connection を 2 つ同時に gather する。
    const [a, b] = await cluster.workers[0]("gather", 2);

    // Assert: どちらも host candidate を得て、worker は落ちない。
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBe(a.length);
  });

  test("two workers with two mDNS lookups each resolve their own .local names", async () => {
    // Arrange: worker ごと、lookup ごとに別の名前を 5 個ずつ用意する。
    const responder = await startMdnsResponder();
    const groups = ["a", "b"].map((worker) =>
      ["0", "1"].map((lookup) => responder.names(`${worker}${lookup}`, 5)),
    );

    try {
      // Act: 2 worker が 2 つずつ MdnsLookup を開き、全部が開いてから同時に解決する。
      await Promise.all(cluster.workers.map((call) => call("openLookups", 2)));
      const resolved = await Promise.all(
        cluster.workers.map((call, i) => call("resolve", groups[i])),
      );

      // Assert: worker は落ちず、応答の取りこぼしもない。
      expect(resolved.flat(2)).toEqual(Array(20).fill(responder.address));
    } finally {
      await responder.stop();
    }
  });

  test("two workers with one mDNS lookup each miss no response", async () => {
    // Arrange: worker ごとに 10 個の名前を用意する。
    const responder = await startMdnsResponder();
    const groups = ["c", "d"].map((worker) => [responder.names(worker, 10)]);

    try {
      // Act: 2 worker が 1 つずつ MdnsLookup を開き、全部が開いてから同時に解決する。
      await Promise.all(cluster.workers.map((call) => call("openLookups", 1)));
      const resolved = await Promise.all(
        cluster.workers.map((call, i) => call("resolve", groups[i])),
      );

      // Assert: 応答が別の worker に渡らず、すべて解決する。
      expect(resolved.flat(2)).toEqual(Array(20).fill(responder.address));
    } finally {
      await responder.stop();
    }
  });
});
