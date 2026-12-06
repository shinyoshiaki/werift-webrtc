import { setTimeout as delay } from "node:timers/promises";
import { Candidate } from "../../src";
import { CandidatePairState } from "../../src/iceBase";
import { getHostAddresses } from "../../src/utils";
import {
  createHeldUdpProxy,
  createLocalTurnServer,
  createRejectingStunPeer,
  createSilentUdpServer,
  createTestConnection,
  deliverLocalCandidates,
  exchangeIceCredentials,
  proxiedTurnOptions,
  waitUntil,
} from "../utils";

/**
 * Shared Arrange: an agent with one IPv4 UDP host socket whose STUN server
 * never answers and whose TURN server is reached through a held proxy, so
 * gathering waits for the servers as long as the test wants.
 */
async function createSlowServerAgent({
  turnPassword,
}: {
  /** A TURN password other than the server's (its allocation then fails with 401). */
  turnPassword?: string;
} = {}) {
  const host = getHostAddresses(true, false)[0]!;
  const stun = await createSilentUdpServer(host);
  const turn = await createLocalTurnServer(host);
  const proxy = await createHeldUdpProxy(turn.address!);
  const agent = createTestConnection(true, {
    ...proxiedTurnOptions(proxy),
    ...(turnPassword ? { turnPassword } : {}),
    forceTurn: false,
    stunServer: stun.address,
    stunGatherTimeout: 3,
    useIpv6: false,
    interfaceAddresses: { udp4: host },
  });
  return {
    agent,
    host,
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

/** Shared Arrange: wait until `agent` reported its host candidate. */
async function waitForHostCandidate(
  agent: ReturnType<typeof createTestConnection>,
) {
  await waitUntil(() =>
    agent.localCandidates.some(({ type }) => type === "host"),
  );
}

describe("Connection.waitForLocalCandidatesEnd", () => {
  test("resolves when an ICE restart replaces the generation while its gathering is stalled", async () => {
    // Arrange: primary も完了も settle しない gathering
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
      });
      void agent.gatherCandidates().catch(() => {});
      // 完了待ちの Promise は primary が終わってから作られるので、直接差し込む
      (
        agent as unknown as { localCandidatesEndPromise?: Promise<void> }
      ).localCandidatesEndPromise = never;
      let settled = false;
      const waiting = agent.waitForLocalCandidatesEnd().then(() => {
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
  });

  test("repeated waits in one generation leave no registration behind", async () => {
    // Arrange: host candidate を出した、restart しない agent
    const { agent, close } = await createSlowServerAgent();
    try {
      void agent.gatherCandidates().catch(() => {});
      await waitForHostCandidate(agent);
      const registrations = () =>
        (agent as unknown as { generationWaitReleases: Set<unknown> })
          .generationWaitReleases.size;

      // Act: 同じ世代で完了の待ちを繰り返す
      for (let i = 0; i < 20; i++) {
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
});

/**
 * Shared Arrange: `agent` checks only against a peer that rejects every
 * check, so its pairs fail at once; the peer's candidates are complete
 * unless `remoteEnd` is false.
 */
async function checkAgainstRejectingPeer(
  agent: ReturnType<typeof createTestConnection>,
  host: string,
  { remoteEnd = true }: { remoteEnd?: boolean } = {},
) {
  agent.remoteUsername = "peer";
  agent.remotePassword = "peer-password";
  const peer = await createRejectingStunPeer(agent.remotePassword, host);
  await agent.addRemoteCandidate(
    Candidate.fromSdp(
      `1 1 udp 2130706431 ${peer.address[0]} ${peer.address[1]} typ host`,
    ),
  );
  if (remoteEnd) await agent.addRemoteCandidate(undefined);
  let settled = false;
  const connecting = agent.connect().finally(() => {
    settled = true;
  });
  connecting.catch(() => {});
  const allPairsFailed = () =>
    agent.candidatePairs.length > 0 &&
    agent.candidatePairs.every(
      ({ state }) => state === CandidatePairState.FAILED,
    );
  return { peer, connecting, settled: () => settled, allPairsFailed };
}

describe("a check list that failed before the candidates ended", () => {
  test("connect() rejects when the gathering ends without a relay after every pair failed while it ran", async () => {
    // Arrange: TURN の認証が通らず (保留中)、STUN も応答しない agent が、host candidate を出した時点で connect する
    const { agent, host, proxy, close } = await createSlowServerAgent({
      turnPassword: "wrong-password",
    });
    try {
      const gathering = agent.gatherCandidates().catch(() => {});
      await waitForHostCandidate(agent);
      const check = await checkAgainstRejectingPeer(agent, host);
      try {
        // Act: 全 pair が失敗するまで待つ
        await waitUntil(check.allPairsFailed);

        // Assert: TURN がまだ決着しないので、connect() は失敗にせず待っている
        expect(check.settled()).toBe(false);
        expect(agent.localCandidatesEnd).toBe(false);

        // Act: TURN を通し (認証で失敗する)、gathering を relay なしで終わらせる
        proxy.release();
        await gathering;

        // Assert: local の candidate が尽きた時点で check list が失敗し、connect() が reject する
        expect(agent.localCandidatesEnd).toBe(true);
        await expect(check.connecting).rejects.toThrow(
          "ICE negotiation failed",
        );
      } finally {
        await check.peer.close();
      }
    } finally {
      await close();
    }
  }, 30_000);

  test("connect() rejects when the peer's end-of-candidates comes after every pair failed", async () => {
    // Arrange: server のない agent が gathering を終え、相手の end-of-candidates の前に connect する
    const host = getHostAddresses(true, false)[0]!;
    const agent = createTestConnection(true, {
      useIpv6: false,
      stunServer: undefined,
      interfaceAddresses: { udp4: host },
    });
    try {
      await agent.gatherCandidates();
      const check = await checkAgainstRejectingPeer(agent, host, {
        remoteEnd: false,
      });
      try {
        // Act: 全 pair が失敗するまで待つ
        await waitUntil(check.allPairsFailed);

        // Assert: 相手がまだ candidate を足せるので、connect() は待っている
        expect(check.settled()).toBe(false);

        // Act: 相手の end-of-candidates を受ける
        await agent.addRemoteCandidate(undefined);

        // Assert: もう pair が増えないので check list が失敗し、connect() が reject する
        await expect(check.connecting).rejects.toThrow(
          "ICE negotiation failed",
        );
      } finally {
        await check.peer.close();
      }
    } finally {
      await agent.close();
    }
  }, 30_000);
});

describe("a stale check list failure", () => {
  test.each([
    ["a full agent", false],
    ["an ICE-lite agent", true],
  ] as const)(
    "%s: a peer-reflexive pair formed after the failure still connects",
    async (_, iceLite) => {
      // Arrange: 相手の candidate を持たない a (full なら controlling、ICE-lite なら controlled) と、
      // その相手 b。どちらも server を持たない
      const host = getHostAddresses(true, false)[0]!;
      const options = {
        useIpv6: false,
        stunServer: undefined,
        interfaceAddresses: { udp4: host },
      };
      const a = createTestConnection(!iceLite, { ...options, iceLite });
      const b = createTestConnection(iceLite, options);
      try {
        await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
        exchangeIceCredentials(a, b);
        const connecting = a.connect();
        connecting.catch(() => {});

        // Act: a の candidate がない check list に相手の end-of-candidates を渡す (pair がないまま両側が終わる)
        await a.addRemoteCandidate(undefined);
        await delay(100);
        // Act: b が a の candidate で check し、a に peer-reflexive pair ができる
        await deliverLocalCandidates(a, b, { endOfCandidates: true });
        await b.connect();

        // Assert: a は先に積まれた失敗で終わらず、peer-reflexive pair で接続する
        await expect(connecting).resolves.toBeUndefined();
        expect(a.state).toBe("connected");
      } finally {
        await Promise.allSettled([a.close(), b.close()]);
      }
    },
    30_000,
  );
});
