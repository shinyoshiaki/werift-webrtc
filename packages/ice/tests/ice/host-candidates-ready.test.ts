import { getHostAddresses } from "../../src/utils";
import {
  createHeldUdpProxy,
  createLocalTurnServer,
  createSilentUdpServer,
  createTestConnection,
  proxiedTurnOptions,
} from "../utils";

// The default-route probe (internal/defaultRoute.ts) resolves STUN / TURN
// hostnames with node:dns/promises; this hostname never resolves there
// (a hanging resolver). Every other lookup is the real one.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = ((hostname: string, ...rest: unknown[]) =>
    hostname === "hanging-dns.invalid"
      ? new Promise(() => {})
      : (actual.lookup as (...args: unknown[]) => unknown)(
          hostname,
          ...rest,
        )) as typeof actual.lookup;
  return { ...actual, default: { ...actual, lookup }, lookup };
});

/**
 * Shared Arrange: an agent with one IPv4 UDP host socket whose STUN server
 * never answers and whose TURN server is reached through a held proxy, so
 * gathering waits for the servers as long as the test wants.
 */
async function createSlowServerAgent({
  stunHostname,
}: {
  /** A STUN server hostname to configure instead of the silent server's address. */
  stunHostname?: string;
} = {}) {
  const host = getHostAddresses(true, false)[0]!;
  const stun = await createSilentUdpServer(host);
  const turn = await createLocalTurnServer(host);
  const proxy = await createHeldUdpProxy(turn.address!);
  const agent = createTestConnection(true, {
    ...proxiedTurnOptions(proxy),
    forceTurn: false,
    stunServer: stunHostname ? [stunHostname, 3478] : stun.address,
    stunGatherTimeout: 3,
    useIpv6: false,
    interfaceAddresses: { udp4: host },
  });
  return {
    agent,
    proxy,
    close: async () => {
      proxy.release();
      await agent.close();
      proxy.close();
      await turn.close();
      await stun.close();
    },
  };
}

describe("Connection.waitForHostCandidates", () => {
  test("resolves with the host candidates while the servers have not answered", async () => {
    // Arrange: STUN は応答せず、TURN は保留した agent
    const { agent, proxy, close } = await createSlowServerAgent();
    try {
      // Act: gathering を始めて host 段階を待つ
      let gathered = false;
      const gathering = agent.gatherCandidates().then(() => {
        gathered = true;
      });
      await agent.waitForHostCandidates();

      // Assert: host candidate だけが出ていて、gatherCandidates() はまだ server を待っている
      expect(agent.localCandidates.map(({ type }) => type)).toEqual(["host"]);
      expect(gathered).toBe(false);
      expect(agent.localCandidatesEnd).toBe(false);

      // Act: TURN を通し、gathering の完了を待つ
      proxy.release();
      await gathering;

      // Assert: relay が後から足される (server の待ちは打ち切られていない)
      expect(agent.localCandidates.map(({ type }) => type).sort()).toEqual([
        "host",
        "relay",
      ]);
    } finally {
      await close();
    }
  });

  test("resolves when the agent closes during the host stage", async () => {
    // Arrange: gathering を始めた agent
    const { agent, close } = await createSlowServerAgent();
    try {
      const gathering = agent.gatherCandidates().catch(() => {});

      // Act: host 段階の途中で閉じる
      const waiting = agent.waitForHostCandidates();
      await agent.close();

      // Assert: 待ちは settle する
      await expect(waiting).resolves.toBeUndefined();
      await gathering;
    } finally {
      await close();
    }
  });

  test("resolves at once before gathering and for a replaced generation", async () => {
    // Arrange: まだ gathering していない agent
    const { agent, close } = await createSlowServerAgent();
    try {
      // Act / Assert: 開始前は即座に resolve する
      await expect(agent.waitForHostCandidates()).resolves.toBeUndefined();

      // Act: gathering を始めてから ICE restart で世代を置き換える
      const gathering = agent.gatherCandidates().catch(() => {});
      await agent.waitForHostCandidates();
      agent.restart();

      // Assert: 新しい世代はまだ gathering していないので即座に resolve する
      await expect(agent.waitForHostCandidates()).resolves.toBeUndefined();
      await agent.close();
      await gathering;
    } finally {
      await close();
    }
  });

  test.each(["waitForHostCandidates", "waitForLocalCandidatesEnd"] as const)(
    "%s resolves when an ICE restart replaces the generation while its gathering is stalled",
    async (method) => {
      // Arrange: host socket の bind が止まったままの gathering (host も primary も settle しない)
      const { agent, close } = await createSlowServerAgent();
      try {
        const never = new Promise<never>(() => {});
        const gatherer = (
          agent as unknown as {
            gatherer: { candidatePromises: () => unknown };
          }
        ).gatherer;
        gatherer.candidatePromises = () => ({
          primary: [never],
          background: [],
          host: [never],
        });
        void agent.gatherCandidates().catch(() => {});
        if (method === "waitForLocalCandidatesEnd") {
          // 完了待ちの Promise は primary が終わってから作られるので、直接差し込む
          (
            agent as unknown as { localCandidatesEndPromise?: Promise<void> }
          ).localCandidatesEndPromise = never;
        }
        let settled = false;
        const waiting = agent[method]().then(() => {
          settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(settled).toBe(false);

        // Act: 待機中に ICE restart で世代を置き換える
        agent.restart();

        // Assert: 旧世代の gathering が止まっていても待ちは settle する
        await waiting;
        expect(settled).toBe(true);
      } finally {
        await close();
      }
    },
  );

  test("repeated waits in one generation leave no registration behind", async () => {
    // Arrange: host 段階を終えた、restart しない agent
    const { agent, close } = await createSlowServerAgent();
    try {
      void agent.gatherCandidates().catch(() => {});
      await agent.waitForHostCandidates();
      const registrations = () =>
        (agent as unknown as { generationWaitReleases: Set<unknown> })
          .generationWaitReleases.size;

      // Act: 同じ世代で host / 完了の待ちを繰り返す
      for (let i = 0; i < 20; i++) {
        await agent.waitForHostCandidates();
        await agent.waitForLocalCandidatesEnd();
      }

      // Assert: 自然に settle した待ちの登録は残らない
      expect(registrations()).toBe(0);

      // Act: 待機中に閉じる
      const waiting = agent.waitForLocalCandidatesEnd();
      await agent.close();
      await waiting;

      // Assert: close 後も登録は残らない
      expect(registrations()).toBe(0);
    } finally {
      await close();
    }
  });
  test("waits for a hanging hostname lookup of the default-route probe at most its bound, never for a server", async () => {
    // Arrange: STUN server のホスト名の解決が終わらず、TURN は保留した agent
    const { agent, proxy, close } = await createSlowServerAgent({
      stunHostname: "hanging-dns.invalid",
    });
    try {
      // Act: gathering を始めて host 段階を待つ
      let gathered = false;
      const started = performance.now();
      const gathering = agent.gatherCandidates().then(() => {
        gathered = true;
      });
      await agent.waitForHostCandidates();
      const elapsed = performance.now() - started;

      // Assert: host 段階は経路 probe の名前解決をその上限 (1 s) まで待ってから進み、
      // TURN server は待たない (gathering はまだ続いている)。
      expect(elapsed).toBeGreaterThanOrEqual(950);
      expect(elapsed).toBeLessThan(1_900);
      expect(agent.localCandidates.map(({ type }) => type)).toEqual(["host"]);
      expect(gathered).toBe(false);

      // Act: TURN を通し、gathering の完了を待つ
      proxy.release();
      await gathering;

      // Assert: relay は後から足される
      expect(agent.localCandidates.map(({ type }) => type)).toContain("relay");
    } finally {
      await close();
    }
  });
});
