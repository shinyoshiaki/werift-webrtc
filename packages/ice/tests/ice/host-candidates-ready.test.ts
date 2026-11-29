import { getHostAddresses } from "../../src/utils";
import {
  createHeldUdpProxy,
  createLocalTurnServer,
  createSilentUdpServer,
  createTestConnection,
  proxiedTurnOptions,
} from "../utils";

/**
 * Shared Arrange: an agent with one IPv4 UDP host socket whose STUN server
 * never answers and whose TURN server is reached through a held proxy, so
 * gathering waits for the servers as long as the test wants.
 */
async function createSlowServerAgent() {
  const host = getHostAddresses(true, false)[0]!;
  const stun = await createSilentUdpServer(host);
  const turn = await createLocalTurnServer(host);
  const proxy = await createHeldUdpProxy(turn.address!);
  const agent = createTestConnection(true, {
    ...proxiedTurnOptions(proxy),
    forceTurn: false,
    stunServer: stun.address,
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
});
