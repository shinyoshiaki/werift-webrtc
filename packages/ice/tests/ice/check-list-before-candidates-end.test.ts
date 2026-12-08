import { setTimeout as delay } from "node:timers/promises";
import { Candidate, type Connection } from "../../src";
import { CandidatePairState } from "../../src/iceBase";
import type { Protocol } from "../../src/types/model";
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
  incomingCheckTimeout,
}: {
  /** A TURN password other than the server's (its allocation then fails with 401). */
  turnPassword?: string;
  /** Seconds a failed check list waits for a late check (`IceOptions`). */
  incomingCheckTimeout?: number;
} = {}) {
  const host = getHostAddresses(true, false)[0]!;
  const stun = await createSilentUdpServer(host);
  const turn = await createLocalTurnServer(host);
  const proxy = await createHeldUdpProxy(turn.address!);
  const agent = createTestConnection(true, {
    ...proxiedTurnOptions(proxy),
    ...(turnPassword ? { turnPassword } : {}),
    ...(incomingCheckTimeout !== undefined ? { incomingCheckTimeout } : {}),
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
    // Arrange: host candidate を出した、restart しない agent。
    // 他の socket の srflx がまだ残っている状態 (pending の localCandidatesEndPromise) を差し込む
    const { agent, close } = await createSlowServerAgent();
    try {
      void agent.gatherCandidates().catch(() => {});
      await waitForHostCandidate(agent);
      const internals = agent as unknown as {
        generationWaitReleases: Set<unknown>;
        localCandidatesEndPromise?: Promise<void>;
      };
      const registrations = () => internals.generationWaitReleases.size;
      const pendingEnd = () => {
        let end!: () => void;
        internals.localCandidatesEndPromise = new Promise<void>((resolve) => {
          end = resolve;
        });
        return end;
      };

      for (let i = 0; i < 20; i++) {
        // Act: 同じ世代で完了を待ち始める
        const end = pendingEnd();
        const waiting = agent.waitForLocalCandidatesEnd();

        // Assert: 待っている間は 1 つだけ登録がある
        expect(registrations()).toBe(1);

        // Act: gathering が終わる
        end();
        await waiting;

        // Assert: 自然に settle した待ちの登録は残らない
        expect(registrations()).toBe(0);
      }

      // Act: 待機中に閉じる
      pendingEnd();
      const waiting = agent.waitForLocalCandidatesEnd();
      expect(registrations()).toBe(1);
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

/**
 * Shared Arrange: `connection` drops every check it receives (a peer behind
 * a NAT before it applied the answer) until `release()`.
 */
function dropIncomingChecks(connection: Connection) {
  let dropping = true;
  const protocols = (connection as unknown as { protocols: Protocol[] })
    .protocols;
  for (const protocol of protocols) {
    const execute = protocol.onRequestReceived.execute;
    protocol.onRequestReceived.execute = (...args) => {
      if (dropping) return;
      execute(...args);
    };
  }
  return {
    release: () => {
      dropping = false;
    },
  };
}

/**
 * Shared Arrange: a controlled full agent `a` with `incomingCheckTimeout`
 * whose checks the controlling `b` drops, both host-only on one IPv4
 * address with each other's credentials and complete candidates; `a` is
 * connecting.
 */
async function arrangeLateCheckingPeer(incomingCheckTimeout: number) {
  const host = getHostAddresses(true, false)[0]!;
  const options = {
    useIpv6: false,
    stunServer: undefined,
    interfaceAddresses: { udp4: host },
  };
  const a = createTestConnection(false, { ...options, incomingCheckTimeout });
  const b = createTestConnection(true, options);
  await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
  exchangeIceCredentials(a, b);
  const drop = dropIncomingChecks(b);
  await deliverLocalCandidates(b, a, { endOfCandidates: true });
  await deliverLocalCandidates(a, b, { endOfCandidates: true });
  const startedAt = Date.now();
  let settled = false;
  const connecting = a.connect().finally(() => {
    settled = true;
  });
  connecting.catch(() => {});
  const allPairsFailed = () =>
    a.candidatePairs.length > 0 &&
    a.candidatePairs.every(({ state }) => state === CandidatePairState.FAILED);
  return {
    a,
    b,
    drop,
    connecting,
    startedAt,
    settled: () => settled,
    allPairsFailed,
    close: () => Promise.allSettled([a.close(), b.close()]),
  };
}

describe("a check list that failed before the peer started checking", () => {
  test("a late check from the peer recovers a check list whose every pair failed", async () => {
    // Arrange: b が a の check を捨てる間に a が connect する
    const peer = await arrangeLateCheckingPeer(10);
    try {
      // Act: a の全 pair が check timeout で失敗し、両側の candidate も尽きるまで待つ
      await waitUntil(peer.allPairsFailed);
      await delay(300);

      // Assert: 猶予の間は connect() を失敗にしない
      expect(peer.settled()).toBe(false);
      expect(peer.a.state).not.toBe("failed");

      // Act: b が answer を適用したとして check を始める (既知の pair と同じアドレスから届く)
      peer.drop.release();
      await peer.b.connect();

      // Assert: 失敗した pair への triggered check で a も接続する
      await expect(peer.connecting).resolves.toBeUndefined();
      expect(peer.a.state).toBe("connected");
    } finally {
      await peer.close();
    }
  }, 30_000);

  test("connect() rejects once the grace ends when the peer never checks", async () => {
    // Arrange: b が a の check を捨て続ける。猶予は 3 秒
    const peer = await arrangeLateCheckingPeer(3);
    try {
      // Act: 全 pair が失敗するまで待つ
      await waitUntil(peer.allPairsFailed);

      // Assert: 全 pair の失敗だけでは connect() はまだ失敗しない
      expect(peer.settled()).toBe(false);

      // Act / Assert: 猶予 (connect() から 3 秒) が過ぎたところで reject し、failed になる
      await expect(peer.connecting).rejects.toThrow("ICE negotiation failed");
      expect(Date.now() - peer.startedAt).toBeGreaterThanOrEqual(2_900);
      expect(peer.a.state).toBe("failed");
    } finally {
      await peer.close();
    }
  }, 30_000);
});

describe("a check list that failed before the candidates ended", () => {
  test("connect() rejects when the gathering ends without a relay after every pair failed while it ran", async () => {
    // Arrange: TURN の認証が通らず (保留中)、STUN も応答しない agent が、host candidate を出した時点で connect する
    const { agent, host, proxy, close } = await createSlowServerAgent({
      turnPassword: "wrong-password",
      incomingCheckTimeout: 1,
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

        // Assert: local の candidate が尽き、猶予も過ぎているので check list が失敗し、connect() が reject する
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
    // (失敗後に遅れて届く check を待つ猶予は 1 秒)
    const host = getHostAddresses(true, false)[0]!;
    const agent = createTestConnection(true, {
      incomingCheckTimeout: 1,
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

        // Assert: もう pair が増えないので、猶予の後に check list が失敗し、connect() が reject する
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
