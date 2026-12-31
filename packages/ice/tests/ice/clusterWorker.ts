import { serveOperations } from "../../../common/tests/cluster/protocol";
import { MdnsLookup } from "../../src/dns/lookup";
import { Connection } from "../../src/ice";

const lookups: MdnsLookup[] = [];

const operations = {
  /** `count` 個の Connection を同時に gather し、それぞれの UDP host candidate のポートを返す。 */
  async gather(count: number) {
    const connections = Array.from(
      { length: count },
      (_, i) =>
        new Connection(i % 2 === 0, {
          useIpv6: false,
          additionalHostAddresses: ["127.0.0.1"],
        }),
    );
    await Promise.all(connections.map((c) => c.gatherCandidates()));
    const ports = connections.map((c) =>
      c.localCandidates
        .filter(({ type }) => type === "host")
        .map((l) => l.port),
    );
    await Promise.all(connections.map((c) => c.close()));
    return ports;
  },
  /** `count` 個の MdnsLookup を開き、socket の bind が済むまで待つ。 */
  async openLookups(count: number) {
    await Promise.all(
      Array.from({ length: count }, async () => {
        const lookup = new MdnsLookup();
        lookups.push(lookup);
        await new Promise((resolve) =>
          lookup.mdnsInstance.once("ready", resolve),
        );
        // "ready" は 'listening' の直前に出る。
        await new Promise((resolve) => setImmediate(resolve));
      }),
    );
  },
  /** `hostGroups[i]` の名前を i 番目の MdnsLookup で、すべて同時に解決する。 */
  resolve: (hostGroups: string[][]) =>
    Promise.all(
      hostGroups.map((hosts, i) =>
        Promise.all(hosts.map((host) => lookups[i].lookup(host))),
      ),
    ),
};
export type IceWorkerOperations = typeof operations;

serveOperations(operations);
