import { setTimeout as delay } from "node:timers/promises";
import { getHostAddresses } from "../../src/utils";
import {
  arrangeLateCheckingPeer,
  checkAgainstRejectingPeer,
  createSlowServerAgent,
  createTestConnection,
  deliverLocalCandidates,
  exchangeIceCredentials,
  FAST_CONNECTIVITY_CHECK_TIMING,
  holdCheckResponses,
  waitForHostCandidate,
  waitUntil,
} from "../utils";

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

describe("a check list that failed before the peer started checking", () => {
  test("a triggered check still running when the grace ends is waited for", async () => {
    // Arrange: 猶予 3 秒、check の期限 1.5 秒。a の全 pair が失敗した後、a の次の check の応答を保留する
    const peer = await arrangeLateCheckingPeer(3, {
      connectivityCheckTiming: { intervalMs: 50, timeoutMs: 1_500 },
    });
    try {
      await waitUntil(peer.allPairsFailed);
      await delay(peer.startedAt + 2_600 - Date.now());
      const held = holdCheckResponses(peer.a.candidatePairs[0]!);

      // Act: 猶予の直前に b が check を始め (a は失敗した pair に triggered check を送る)、
      // 猶予が過ぎるまで待つ
      peer.drop.release();
      void peer.b.connect().catch(() => {});
      await delay(peer.startedAt + 3_300 - Date.now());

      // Assert: 進行中の triggered check があるので、猶予が過ぎても失敗にしない
      expect(peer.settled()).toBe(false);

      // Act: triggered check の応答を返す
      held.release();

      // Assert: その結果で接続する
      await expect(peer.connecting).resolves.toBeUndefined();
      expect(peer.a.state).toBe("connected");
    } finally {
      await peer.close();
    }
  }, 30_000);

  test.each([
    ["30 days", 30 * 24 * 60 * 60],
    ["Infinity", Number.POSITIVE_INFINITY],
  ])(
    "a grace of %s longer than a Node timer does not end at once",
    async (_, seconds) => {
      // Arrange: 猶予が Node の timer の上限 (2^31-1 ms) を超える a の check を b が捨て続ける
      const peer = await arrangeLateCheckingPeer(seconds);
      try {
        // Act: 全 pair が失敗した後、しばらく待つ
        await waitUntil(peer.allPairsFailed);
        await delay(500);

        // Assert: timer が 1 ms に丸められて即失敗することはなく、猶予の中で待っている
        expect(peer.settled()).toBe(false);
        expect(peer.a.state).not.toBe("failed");
      } finally {
        await peer.close();
      }
    },
    30_000,
  );
});

describe("a check list that failed before the candidates ended", () => {
  test("connect() rejects when the gathering ends without a relay after every pair failed while it ran", async () => {
    // Arrange: TURN の認証が通らず (保留中)、STUN も応答しない agent が、host candidate を出した時点で connect する
    const { agent, host, proxy, close } = await createSlowServerAgent({
      turnPassword: "wrong-password",
      incomingCheckTimeout: 1,
      connectivityCheckTiming: FAST_CONNECTIVITY_CHECK_TIMING,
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
      connectivityCheckTiming: FAST_CONNECTIVITY_CHECK_TIMING,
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
