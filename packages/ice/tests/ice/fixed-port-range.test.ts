import { setTimeout } from "node:timers/promises";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type TestContext,
  test,
  vi,
} from "vitest";
import { UdpTransport } from "../../../common/src";
import type { CandidateGatherer } from "../../src/candidateGatherer";
import type { Connection } from "../../src/ice";
import { HostAddressBind } from "../../src/internal/resolveHostAddresses";
import {
  canBindAddress,
  canBindIpv6Loopback,
  createSelectiveStunServer,
  createSilentUdpServer,
  createTestConnection,
  fakeNetworkInterfaces,
  findFreeUdpPortRange,
  freeUdpPorts,
  localReflexiveCandidates,
} from "../utils";
import { recordCandidateErrors } from "./candidateErrorUtils";
import { stubNetworkInterfaces } from "./interfaceEnumerationUtils";

// 固定ポート範囲 (portRange) での wildcard STUN socket の扱い (#940)。
let os: ReturnType<typeof stubNetworkInterfaces>;
/** STUN への経路の送信元アドレス (undefined なら実際に調べる)。 */
const route = vi.hoisted(() => ({
  sources: undefined as string[] | undefined,
}));
vi.mock("../../src/internal/defaultRoute", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/internal/defaultRoute")>();
  return {
    ...actual,
    getDefaultRouteAddresses: async (
      ...args: Parameters<typeof actual.getDefaultRouteAddresses>
    ) => route.sources ?? actual.getDefaultRouteAddresses(...args),
  };
});
const connections: Connection[] = [];
const cleanups: (() => Promise<void>)[] = [];

/** ローカルに割り当てられていない 2 アドレス: socket は wildcard に bind され、1 つずつ別のポートを使う。 */
const UNASSIGNED_HOSTS = ["192.0.2.10", "192.0.2.11"];

/** An agent closed after the test. */
const createAgent = (
  options: Parameters<typeof createTestConnection>[1] = {},
) => {
  const connection = createTestConnection(true, {
    useIpv6: false,
    stunGatherTimeout: 1,
    ...options,
  });
  connections.push(connection);
  return connection;
};
const createStun = async (host = "127.0.0.1", ignored: string[] = []) => {
  const stun = await createSelectiveStunServer(host, ignored);
  cleanups.push(stun.close);
  return stun;
};
const gather = async (connection: Connection) => {
  await connection.gatherCandidates();
  await connection.waitForLocalCandidatesEnd();
};
const gathererOf = (connection: Connection) =>
  (connection as unknown as { gatherer: CandidateGatherer }).gatherer;
const wildcardFamiliesOf = (connection: Connection) => [
  ...gathererOf(connection).wildcardProtocols.keys(),
];
const hostsOf = (connection: Connection) =>
  connection.localCandidates
    .filter(({ type }) => type === "host")
    .map(({ host }) => host)
    .sort();
const srflxBasesOf = (connection: Connection) =>
  localReflexiveCandidates(connection)
    .map(({ relatedAddress }) => relatedAddress)
    .sort();
/** Every bind of a UDP host socket (one given a bind address) fails. */
const failHostBinds = () => {
  const init = UdpTransport.init.bind(UdpTransport);
  vi.spyOn(UdpTransport, "init").mockImplementation(async (type, options) => {
    if (options?.bindAddress) throw new Error("host bind failed (test)");
    return init(type, options);
  });
};
const skipWithoutIpv6 = async (context: TestContext) => {
  if (!(await canBindIpv6Loopback())) context.skip();
};

beforeEach(() => {
  os = stubNetworkInterfaces();
});
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  os.restore();
  route.sources = undefined;
  vi.restoreAllMocks();
});

describe("a fixed port range shared by several agents", () => {
  test.each([{ order: "one after another" }, { order: "concurrently" }])(
    "3 agents with 2 host addresses each fit in 6 ports, gathering $order",
    async ({ order }) => {
      // Arrange: 2 ホストアドレスの agent を 3 つ、ちょうど 6 ポートで動かす。
      const stun = await createStun();
      const portRange = await findFreeUdpPortRange(6);
      const agents = [0, 1, 2].map(() =>
        createAgent({
          portRange,
          stunServers: [stun.address],
          additionalHostAddresses: UNASSIGNED_HOSTS,
        }),
      );

      // Act: 順番に、または同時に収集する。
      if (order === "concurrently") {
        await Promise.all(agents.map(gather));
      } else {
        for (const agent of agents) await gather(agent);
      }

      // Assert: 全 agent が host 2 つと、それぞれを base とする srflx を得る。
      for (const agent of agents) {
        expect(hostsOf(agent)).toEqual(UNASSIGNED_HOSTS);
        expect(srflxBasesOf(agent)).toEqual(UNASSIGNED_HOSTS);
        expect(wildcardFamiliesOf(agent)).toEqual([]);
      }

      // Act: 全 agent を閉じる。
      await Promise.all(agents.map((agent) => agent.close()));

      // Assert: 範囲のポートがすべて解放される。
      expect(await freeUdpPorts(portRange)).toHaveLength(6);
    },
  );
});

describe("the IPv4 wildcard STUN socket with a fixed port range", () => {
  test.each([
    { name: "auto (default)", policy: undefined, fixed: true, opened: false },
    { name: "always", policy: "always" as const, fixed: true, opened: true },
    { name: "no range", policy: undefined, fixed: false, opened: true },
    {
      name: "no range, auto",
      policy: "auto" as const,
      fixed: false,
      opened: true,
    },
  ])(
    "$name: opened next to a bound host socket = $opened",
    async ({ policy, fixed, opened }) => {
      // Arrange: 列挙されたアドレス (127.0.0.1) に bind する agent。
      os.succeed(fakeNetworkInterfaces({ eth0: ["127.0.0.1"] }));
      const stun = await createStun();
      const connection = createAgent({
        stunServers: [stun.address],
        wildcardStunSocket: policy,
        portRange: fixed ? await findFreeUdpPortRange(4) : undefined,
      });

      // Act: 収集する。
      await gather(connection);

      // Assert: wildcard socket (base 0.0.0.0) は期待どおりの場合だけ開く。
      expect(wildcardFamiliesOf(connection)).toEqual(opened ? [4] : []);
      expect(srflxBasesOf(connection)).toEqual(
        opened ? ["0.0.0.0", "127.0.0.1"] : ["127.0.0.1"],
      );
    },
  );

  test("falls back to the wildcard socket when no host address is known", async () => {
    // Arrange: インターフェースの列挙が失敗し、ホストアドレスがない。
    const stun = await createStun();
    const connection = createAgent({
      stunServers: [stun.address],
      portRange: await findFreeUdpPortRange(2),
    });

    // Act: 収集する。
    await gather(connection);

    // Assert: wildcard socket の srflx が得られる。
    expect(hostsOf(connection)).toEqual([]);
    expect(srflxBasesOf(connection)).toEqual(["0.0.0.0"]);
  });

  test("falls back to the wildcard socket when every IPv4 host bind fails", async () => {
    // Arrange: ホストアドレスはあるが bind がすべて失敗する。
    os.succeed(fakeNetworkInterfaces({ eth0: ["127.0.0.1"] }));
    failHostBinds();
    const stun = await createStun();
    const connection = createAgent({
      stunServers: [stun.address],
      portRange: await findFreeUdpPortRange(2),
    });

    // Act: 収集する。
    await gather(connection);

    // Assert: wildcard socket の srflx が得られる。
    expect(hostsOf(connection)).toEqual([]);
    expect(srflxBasesOf(connection)).toEqual(["0.0.0.0"]);
  });

  test("the bound host socket of the route to the STUN server is enough to suppress it", async (context) => {
    if (!(await canBindAddress("127.0.0.2"))) context.skip();
    route.sources = ["127.0.0.2"];
    // Arrange: 2 アドレスのうち割り当てのない 192.0.2.10 の bind だけ失敗する。
    os.succeed(
      fakeNetworkInterfaces({ eth0: ["192.0.2.10"], eth1: ["127.0.0.2"] }),
    );
    const stun = await createStun();
    const connection = createAgent({
      stunServers: [stun.address],
      portRange: await findFreeUdpPortRange(4),
    });

    // Act: 収集する。
    await gather(connection);

    // Assert: bind できた host socket だけが問い合わせる。
    expect(hostsOf(connection)).toEqual(["127.0.0.2"]);
    expect(srflxBasesOf(connection)).toEqual(["127.0.0.2"]);
    expect(wildcardFamiliesOf(connection)).toEqual([]);
  });

  test.for([
    {
      name: "leaves from another address",
      sources: ["127.0.0.1"],
      bases: ["0.0.0.0", "127.0.0.2"],
    },
    { name: "is unknown", sources: [], bases: ["127.0.0.2"] },
    {
      name: "is known only for IPv6",
      sources: ["2001:db8::1"],
      bases: ["127.0.0.2"],
    },
  ])(
    "a bound host socket and a STUN route that $name: srflx bases $bases",
    async ({ sources, bases }, context) => {
      if (!(await canBindAddress("127.0.0.2"))) context.skip();
      // Arrange: 127.0.0.2 だけが列挙され、STUN への経路はテストごとに変える。
      os.succeed(fakeNetworkInterfaces({ eth1: ["127.0.0.2"] }));
      route.sources = sources;
      const stun = await createStun();
      const connection = createAgent({
        stunServers: [stun.address],
        portRange: await findFreeUdpPortRange(4),
      });

      // Act: 収集する。
      await gather(connection);

      // Assert: host socket が担当しないと分かった経路でだけ wildcard を開く。
      expect(hostsOf(connection)).toEqual(["127.0.0.2"]);
      expect(srflxBasesOf(connection)).toEqual(bases);
    },
  );

  test("waits for the route probe only when a host socket is bound", async () => {
    // Arrange: 終わらない経路プローブと、host がある agent・ない agent。
    const stun = await createStun();
    const agents = await Promise.all(
      [0, 1].map(async () =>
        createAgent({
          stunServers: [stun.address],
          portRange: await findFreeUdpPortRange(2),
        }),
      ),
    );
    let endProbe!: (routes: string[]) => void;
    const defaultRoutes = new Promise<string[]>((resolve) => {
      endProbe = resolve;
    });
    const [withHost, withoutHost] = agents;

    // Act: 両方の収集を始め、host のない側の wildcard を待つ。
    const { primary } = gathererOf(withHost).candidatePromises(
      [{ address: "192.0.2.10", bind: HostAddressBind.wildcard }],
      1,
      undefined,
      defaultRoutes,
    );
    const fallback = gathererOf(withoutHost).candidatePromises(
      [],
      1,
      undefined,
      defaultRoutes,
    );
    const first = await Promise.race(fallback.primary);

    // Assert: host がなければプローブを待たずに開き、あれば未決のまま何も開かない。
    expect(first).toBe("bound");
    expect(srflxBasesOf(withoutHost)).toEqual(["0.0.0.0"]);
    expect(wildcardFamiliesOf(withHost)).toEqual([]);

    // Act: プローブを終わらせる。
    endProbe(["127.0.0.1"]);
    await Promise.all([...primary, ...fallback.primary]);

    // Assert: 0.0.0.0 に bind した host socket はどの経路も担当するので、wildcard は開かない。
    expect(hostsOf(withHost)).toEqual(["192.0.2.10"]);
    expect(srflxBasesOf(withHost)).toEqual(["192.0.2.10"]);
    expect(wildcardFamiliesOf(withHost)).toEqual([]);
  });

  test("is not opened for a generation closed while the hosts were bound", async () => {
    // Arrange: ホストの bind を保留し、その後失敗させる。
    os.succeed(fakeNetworkInterfaces({ eth0: ["127.0.0.1"] }));
    let failBind!: (error: Error) => void;
    const init = vi.spyOn(UdpTransport, "init").mockImplementation(
      () =>
        new Promise((_, reject) => {
          failBind = reject;
        }),
    );
    const stun = await createStun();
    const connection = createAgent({
      stunServers: [stun.address],
      portRange: await findFreeUdpPortRange(2),
    });
    const gathering = connection.gatherCandidates();
    await vi.waitFor(() => expect(init).toHaveBeenCalledTimes(1));

    // Act: bind の途中で閉じ、その後 bind を失敗させる。
    await connection.close();
    failBind(new Error("host bind failed (test)"));
    await gathering;
    // close() は収集を先に終わらせるので、bind の失敗後の続きが走り終わるのを待つ。
    await setTimeout(50);

    // Assert: fallback の wildcard socket は開かれない。
    expect(init).toHaveBeenCalledTimes(1);
    expect(wildcardFamiliesOf(connection)).toEqual([]);
  });
});

describe("STUN reachability with a fixed port range", () => {
  test.for([
    { policy: "auto" as const, bases: [], notReached: 1 },
    { policy: "always" as const, bases: ["0.0.0.0"], notReached: 0 },
  ])(
    "a bound host that does not reach the STUN server ($policy): srflx bases $bases, 701 x $notReached",
    async ({ policy, bases, notReached }, context) => {
      if (!(await canBindAddress("127.0.0.2"))) context.skip();
      // Arrange: 経路を担当する host socket (127.0.0.2) からは届かず、wildcard からは届く STUN。
      os.succeed(fakeNetworkInterfaces({ eth1: ["127.0.0.2"] }));
      route.sources = ["127.0.0.2"];
      const stun = await createStun("127.0.0.1", ["127.0.0.2"]);
      const connection = createAgent({
        stunServers: [stun.address],
        wildcardStunSocket: policy,
        portRange: await findFreeUdpPortRange(4),
      });
      const errors = recordCandidateErrors(connection);

      // Act: 収集する。
      await gather(connection);

      // Assert: auto は後から wildcard を開かず 701 を 1 回通知し、always は到達する。
      expect(hostsOf(connection)).toEqual(["127.0.0.2"]);
      expect(srflxBasesOf(connection)).toEqual(bases);
      expect(errors.map(({ errorCode }) => errorCode)).toEqual(
        Array(notReached).fill(701),
      );
      // Assert: 収集は完了する。
      expect(connection.localCandidatesEnd).toBe(true);
    },
  );

  test("gathering waits for the host sockets in place of the suppressed one", async () => {
    // Arrange: 誰にも応答しない STUN server。
    const silent = await createSilentUdpServer();
    cleanups.push(silent.close);
    const connection = createAgent({
      stunServers: [silent.address],
      additionalHostAddresses: UNASSIGNED_HOSTS,
      portRange: await findFreeUdpPortRange(2),
    });
    const errors = recordCandidateErrors(connection);

    // Act: gatherCandidates() だけを待つ。
    await connection.gatherCandidates();

    // Assert: 代表の wildcard がないので全 host の問い合わせ終了まで待ち、701 は 1 回。
    expect(errors.map(({ errorCode }) => errorCode)).toEqual([701]);
    expect(connection.localCandidatesEnd).toBe(true);
  });
});

describe("the IPv6 wildcard STUN socket with a fixed port range", () => {
  test("is opened although an IPv6 host socket is bound", async (context) => {
    await skipWithoutIpv6(context);
    // Arrange: IPv6 ホスト (::1) と IPv6 literal の STUN server。
    os.succeed(fakeNetworkInterfaces({ eth0: ["::1"] }));
    const stun = await createStun("::1");
    const connection = createAgent({
      useIpv4: false,
      useIpv6: true,
      stunServers: [stun.address],
      portRange: await findFreeUdpPortRange(4),
    });

    // Act: 収集する。
    await gather(connection);

    // Assert: IPv6 の srflx は wildcard socket から得られる。
    expect(hostsOf(connection)).toEqual(["::1"]);
    expect(srflxBasesOf(connection)).toEqual(["::"]);
  });

  test("dual stack: only the IPv4 one is suppressed", async (context) => {
    await skipWithoutIpv6(context);
    // Arrange: IPv4 / IPv6 のホストと、それぞれの STUN server。
    os.succeed(fakeNetworkInterfaces({ eth0: ["127.0.0.1", "::1"] }));
    const stun4 = await createStun();
    const stun6 = await createStun("::1");
    const connection = createAgent({
      useIpv6: true,
      stunServers: [stun4.address, stun6.address],
      portRange: await findFreeUdpPortRange(6),
    });

    // Act: 収集する。
    await gather(connection);

    // Assert: IPv4 は host socket、IPv6 は wildcard socket の srflx が得られる。
    expect(hostsOf(connection)).toEqual(["127.0.0.1", "::1"]);
    expect(wildcardFamiliesOf(connection)).toEqual([6]);
    expect(srflxBasesOf(connection)).toEqual(["127.0.0.1", "::"]);
  });
});

describe("ICE restart with a fixed port range", () => {
  test("keeps the host sockets, opens no wildcard socket and advertises srflx again", async () => {
    // Arrange: 2 ホストで収集済みの agent。範囲には 2 ポートの余りがある。
    const stun = await createStun();
    const portRange = await findFreeUdpPortRange(4);
    const connection = createAgent({
      portRange,
      stunServers: [stun.address],
      additionalHostAddresses: UNASSIGNED_HOSTS,
    });
    await gather(connection);
    const free = await freeUdpPorts(portRange);
    expect(free).toHaveLength(2);
    const queries = stun.answeredSources.length;

    // Act: ICE restart して収集する。
    await connection.restart();
    await gather(connection);

    // Assert: 使うポートは変わらず、保持した host socket が再び問い合わせる。
    expect(await freeUdpPorts(portRange)).toEqual(free);
    expect(wildcardFamiliesOf(connection)).toEqual([]);
    expect(stun.answeredSources.length).toBe(queries + 2);
    expect(hostsOf(connection)).toEqual(UNASSIGNED_HOSTS);
    expect(srflxBasesOf(connection)).toEqual(UNASSIGNED_HOSTS);

    // Act: 閉じる。
    await connection.close();

    // Assert: 範囲のポートがすべて解放される。
    expect(await freeUdpPorts(portRange)).toHaveLength(4);
  });

  test("opens the wildcard socket when the route moved to an address without a host socket", async (context) => {
    if (!(await canBindAddress("127.0.0.2"))) context.skip();
    // Arrange: 経路を担当する host socket (127.0.0.2) で収集済みの agent。
    os.succeed(fakeNetworkInterfaces({ eth1: ["127.0.0.2"] }));
    route.sources = ["127.0.0.2"];
    const stun = await createStun();
    const portRange = await findFreeUdpPortRange(3);
    const connection = createAgent({ portRange, stunServers: [stun.address] });
    await gather(connection);
    expect(srflxBasesOf(connection)).toEqual(["127.0.0.2"]);
    expect(await freeUdpPorts(portRange)).toHaveLength(2);

    // Act: 経路が列挙されないアドレス (127.0.0.1) に移り、ICE restart する。
    route.sources = ["127.0.0.1"];
    await connection.restart();
    await gather(connection);

    // Assert: 保持した host socket では足りず、wildcard socket を 1 つ開く。
    expect(srflxBasesOf(connection)).toEqual(["0.0.0.0", "127.0.0.2"]);
    expect(await freeUdpPorts(portRange)).toHaveLength(1);

    // Act: もう一度 ICE restart する。
    await connection.restart();
    await gather(connection);

    // Assert: 開いた wildcard socket を使い回し、ポートは増えない。
    expect(srflxBasesOf(connection)).toEqual(["0.0.0.0", "127.0.0.2"]);
    expect(await freeUdpPorts(portRange)).toHaveLength(1);

    // Act: 閉じる。
    await connection.close();

    // Assert: 範囲のポートがすべて解放される。
    expect(await freeUdpPorts(portRange)).toHaveLength(3);
  });

  test("a wildcard socket opened as the fallback is kept and queried again", async () => {
    // Arrange: ホストアドレスがなく、wildcard に fallback した agent。
    const stun = await createStun();
    const portRange = await findFreeUdpPortRange(2);
    const connection = createAgent({ portRange, stunServers: [stun.address] });
    await gather(connection);
    const free = await freeUdpPorts(portRange);
    expect(free).toHaveLength(1);

    // Act: ICE restart して収集する。
    await connection.restart();
    await gather(connection);

    // Assert: 同じ socket が再利用され、srflx が再び載る。
    expect(await freeUdpPorts(portRange)).toEqual(free);
    expect(srflxBasesOf(connection)).toEqual(["0.0.0.0"]);
    expect(stun.answeredSources).toHaveLength(2);
  });
});
