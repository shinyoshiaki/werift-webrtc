import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, test, vi } from "vitest";

import {
  CONNECTIVITY_CHECK_MAX_TIMEOUT_MS,
  CONNECTIVITY_CHECK_REPLAY_CACHE_TTL_MS,
  connectivityCheckTiming,
} from "../../src/connectivityCheck";
import { TransactionTimeout } from "../../src/exceptions";
import { CandidatePairState } from "../../src/iceBase";
import {
  classes,
  methods,
  TCP_CHECK_RESPONSE_TIMEOUT_MS,
} from "../../src/stun/const";
import { Message } from "../../src/stun/message";
import { Transaction } from "../../src/stun/transaction";
import type { Protocol } from "../../src/types/model";
import {
  checkProvisionalPair,
  createScriptedCheckHarness,
  createSilentUdpServer,
  createTestConnection,
  createUnansweredCheckAgent,
  createVirtualCheckPair,
  provisionalGeneration,
  remoteHostCandidate,
  waitUntil,
} from "../utils";

describe("connectivity check timing", () => {
  test("a UDP pair is checked every 200 ms for 7.5 s by default", () => {
    // Act / Assert: 固定間隔 200 ms、期限 7.5 秒。
    expect(connectivityCheckTiming({ transport: "udp", load: 1 })).toEqual({
      intervalMs: 200,
      timeoutMs: 7500,
    });
  });

  test.each([
    { load: 0, intervalMs: 200 },
    { load: 10, intervalMs: 200 },
    { load: 11, intervalMs: 220 },
    { load: 40, intervalMs: 800 },
    { load: 1000, intervalMs: 20_000 },
  ])(
    "$load pairs: the interval is $intervalMs ms, so the checklist repeats one check per 20 ms; the timeout does not change",
    ({ load, intervalMs }) => {
      // Act / Assert: 間隔だけが pair 数に比例して延びる。
      expect(connectivityCheckTiming({ transport: "udp", load })).toEqual({
        intervalMs,
        timeoutMs: 7500,
      });
      // Assert: 設定で間隔を短くしても、checklist 全体の送信頻度は守る。
      expect(
        connectivityCheckTiming({
          transport: "udp",
          load,
          config: { intervalMs: 1 },
        }).intervalMs,
      ).toBe(Math.max(1, 20 * load));
    },
  );

  test("invalid settings keep the defaults and large ones are clamped", () => {
    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      // Act / Assert: 正の有限値でなければ既定値を使う。
      expect(
        connectivityCheckTiming({
          transport: "udp",
          load: 1,
          config: { intervalMs: value, timeoutMs: value },
        }),
      ).toEqual({ intervalMs: 200, timeoutMs: 7500 });
    }
    // Act / Assert: 上限を超える値は 60 秒に丸める。
    expect(
      connectivityCheckTiming({
        transport: "udp",
        load: 1,
        config: { intervalMs: 2 ** 53, timeoutMs: Number.MAX_VALUE },
      }),
    ).toEqual({
      intervalMs: CONNECTIVITY_CHECK_MAX_TIMEOUT_MS,
      timeoutMs: CONNECTIVITY_CHECK_MAX_TIMEOUT_MS,
    });
  });

  test("TCP is sent once with the 3 s timeout regardless of load and settings", () => {
    // Act / Assert: 間隔なし (1 送信)、3 秒のまま。
    expect(
      connectivityCheckTiming({
        transport: "TCP",
        load: 500,
        config: { intervalMs: 10, timeoutMs: 20 },
      }),
    ).toEqual({ timeoutMs: TCP_CHECK_RESPONSE_TIMEOUT_MS });
  });

  test("the replay cache outlives the longest nomination a peer can be configured for", () => {
    // Act / Assert: 受信側の設定によらず、相手の最長の期限を超える。
    expect(CONNECTIVITY_CHECK_REPLAY_CACHE_TTL_MS).toBeGreaterThan(
      CONNECTIVITY_CHECK_MAX_TIMEOUT_MS,
    );
  });
});

describe("the default schedule on the wire", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([false, true])(
    "an unanswered pair sends 38 requests, one every 200 ms, each a transaction of its own, and fails at 7.5 s (provisional %s)",
    async (provisional) => {
      // Arrange: 相手に何も届かない pair を、既定値のまま仮想時計で動かす。
      vi.useFakeTimers();
      const h = await createVirtualCheckPair({
        oneWayMs: 10,
        filtered: { early: false, late: false },
        earlyControlling: true,
        provisional,
        drop: () => true,
      });
      try {
        // Act: 失敗するまで進める。
        h.connect("early");
        const pair = h.pairOf("early");
        await h.advance(60_000, () => pair.state === CandidatePairState.FAILED);

        // Assert: 0, 200, ..., 7400 ms に送り、最初の送信から 7.5 秒で失敗する。
        const startedAt = h.sent[0]!.at;
        expect(h.sent.map(({ at }) => at - startedAt)).toEqual(
          Array.from({ length: 38 }, (_, index) => index * 200),
        );
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(7500);
        expect(Date.now() - startedAt).toBeLessThanOrEqual(7505);
        // Assert: 再送ではなく、毎回別のトランザクション。
        expect(
          new Set(h.sent.map(({ message }) => message.transactionIdHex)).size,
        ).toBe(38);
        expect(pair.requestsSent).toBe(38);
        expect(pair.retransmissionsSent).toBe(0);
        // Assert: 応答待ちのトランザクションは残らない。
        expect(h.transactions()).toBe(0);
      } finally {
        await h.close();
      }
    },
  );

  test.each([20, 300, 1000, 2500])(
    "an RTT of %s ms is measured exactly, also when it is longer than the interval",
    async (rttMs) => {
      // Arrange: 損失のない経路。
      vi.useFakeTimers();
      const h = await createVirtualCheckPair({
        oneWayMs: rttMs / 2,
        filtered: { early: false, late: false },
        earlyControlling: true,
      });
      try {
        // Act: 片側だけが check する。
        h.connect("early");
        await h.advance(10_000, () => !!h.selected("early"));

        // Assert: どの要求への応答かが分かるので、待ち時間を含まない RTT になる。
        expect(h.pairOf("early").rtt! * 1000).toBeGreaterThanOrEqual(rttMs - 1);
        expect(h.pairOf("early").rtt! * 1000).toBeLessThanOrEqual(rttMs + 5);
      } finally {
        await h.close();
      }
    },
  );
});

describe("Transaction retransmitInterval", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    { intervalMs: 100, sends: [0, 100, 200] },
    { intervalMs: 125, sends: [0, 125] },
    { intervalMs: 250, sends: [0] },
    { intervalMs: 1000, sends: [0] },
    // 間隔なし: 従来どおり倍々で待つ (gathering と TURN)。
    { intervalMs: undefined, sends: [0, 250, 750], endsAt: 1750 },
  ])(
    "interval $intervalMs: sends at $sends until the deadline",
    async ({ intervalMs, sends, endsAt = 250 }) => {
      // Arrange: 応答のないトランザクション。
      vi.useFakeTimers();
      const startedAt = Date.now();
      const sentAt: number[] = [];
      const protocol = {
        sendStun: async () => {
          sentAt.push(Date.now() - startedAt);
        },
      } as unknown as Protocol;
      const transaction = new Transaction(
        new Message(methods.BINDING, classes.REQUEST),
        ["192.0.2.2", 5000],
        protocol,
        {
          retransmissions: 2,
          responseTimeout: 250,
          retransmitInterval: intervalMs,
        },
      );
      let endedAt: number | undefined;
      let error: unknown;
      transaction.run().catch((e) => {
        error = e;
        endedAt = Date.now() - startedAt;
      });

      // Act: 期限の後まで進める。
      await vi.advanceTimersByTimeAsync(5_000);

      // Assert: 同じ要求を固定間隔で送り直し、期限ちょうどで終わる。
      expect(sentAt).toEqual(sends);
      expect(error).toBeInstanceOf(TransactionTimeout);
      expect(endedAt).toBe(endsAt);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("Connection uses the shared timing on live and provisional checklists", () => {
  test("a live check gets the configured timeout", async () => {
    // Arrange: 期限を設定した scripted harness。
    const h = createScriptedCheckHarness({ reply: () => "success" });
    h.connection.options.connectivityCheckTiming = {
      intervalMs: 123,
      timeoutMs: 456,
    };
    const pair = h.addPair();

    // Act: 通常の check を実行する。
    await h.check(pair).awaitable;

    // Assert: 共通の期限が transaction に渡る。
    expect(h.protocol.requestOptions[0]).toMatchObject({
      retransmissions: 0,
      responseTimeout: 456,
    });
    await h.connection.close();
  });

  test("a provisional check gets the same timing", async () => {
    // Arrange: provisional generation に 1 pair を用意する。
    const h = createScriptedCheckHarness({ reply: () => "success" });
    h.connection.options.connectivityCheckTiming = {
      intervalMs: 77,
      timeoutMs: 333,
    };
    h.connection.stageLocalCredentials("provA", "provisional-password-a-000");
    h.connection.setProvisionalRemoteParams({
      usernameFragment: "provB",
      password: "provisional-password-b-000",
    });
    const pair = h.addPair();
    h.connection.checkList.pop();
    const generation = provisionalGeneration(h.connection)!;
    generation.pairs.push(pair);
    pair.updateState(CandidatePairState.WAITING);

    // Act: provisional check を 1 つ実行する。
    await checkProvisionalPair(h.connection, pair);

    // Assert: 通常経路と同じく、共通の期限が transaction に渡る。
    expect(h.protocol.requestOptions[0]).toMatchObject({
      retransmissions: 0,
      responseTimeout: 333,
    });
    await h.connection.close();
  });
});

describe("lifecycle stops the checks", () => {
  test("S7: close stops the checks and leaves no timer-driven send behind", async () => {
    // Arrange: 100ms 間隔で check を続ける未応答 check の agent。
    const { agent, transactions } = await createUnansweredCheckAgent({
      connectivityCheckTiming: { intervalMs: 100, timeoutMs: 500 },
    });
    let sends = 0;
    for (const protocol of (agent as unknown as { protocols: Protocol[] })
      .protocols) {
      const original = protocol.sendStun.bind(protocol);
      protocol.sendStun = async (...args: Parameters<Protocol["sendStun"]>) => {
        sends++;
        return original(...args);
      };
    }
    const connecting = agent.connect();
    connecting.catch(() => {});
    await waitUntil(() => sends >= 1);

    // Act: 送信直後に close し、残りの送信予定時間より長く待つ。
    await agent.close();
    await connecting.catch(() => {});
    const afterClose = sends;
    await delay(350);

    // Assert: 追加送信もタイマーも残らない。
    expect(sends).toBe(afterClose);
    expect(transactions()).toBe(0);
  });

  test("S7: ICE restart cancels the in-flight check before its next request", async () => {
    // Arrange: 同じく 100ms 間隔の未応答 check。
    const { agent, transactions } = await createUnansweredCheckAgent({
      connectivityCheckTiming: { intervalMs: 100, timeoutMs: 500 },
    });
    let sends = 0;
    for (const protocol of (agent as unknown as { protocols: Protocol[] })
      .protocols) {
      const original = protocol.sendStun.bind(protocol);
      protocol.sendStun = async (...args: Parameters<Protocol["sendStun"]>) => {
        sends++;
        return original(...args);
      };
    }
    void agent.connect().catch(() => {});
    await waitUntil(() => sends >= 1 && transactions() > 0);

    // Act: 次の送信待ちの途中で ICE restart する。
    await agent.restart();
    const afterRestart = sends;
    await delay(350);

    // Assert: 旧世代の transaction は消え、追加送信もない。
    expect(transactions()).toBe(0);
    expect(sends).toBe(afterRestart);
    await agent.close();
  });

  test("S7: a replacement pranswer stops provisional checks and timers", async () => {
    // Arrange: 100ms 間隔で送り続ける provisional check を応答のない相手へ送る。
    const silent = await createSilentUdpServer("127.0.0.1");
    const agent = createTestConnection(true, {
      useIpv6: false,
      stunServer: undefined,
      interfaceAddresses: { udp4: "127.0.0.1" },
      connectivityCheckTiming: { intervalMs: 100, timeoutMs: 500 },
    });
    let sends = 0;
    const liveTransactions = () =>
      (
        agent as unknown as {
          protocols: { transactions?: Record<string, unknown> }[];
        }
      ).protocols.reduce(
        (sum, protocol) =>
          sum + Object.keys(protocol.transactions ?? {}).length,
        0,
      );
    try {
      await agent.gatherCandidates();
      for (const protocol of (agent as unknown as { protocols: Protocol[] })
        .protocols) {
        const original = protocol.sendStun.bind(protocol);
        protocol.sendStun = async (
          ...args: Parameters<Protocol["sendStun"]>
        ) => {
          sends++;
          return original(...args);
        };
      }
      agent.stageLocalCredentials("provA", "provisional-password-a-000");
      agent.setProvisionalRemoteParams({
        usernameFragment: "provB",
        password: "provisional-password-b-000",
      });
      await agent.addProvisionalRemoteCandidate(
        remoteHostCandidate(silent.address[1], "127.0.0.1"),
      );
      agent.startProvisionalChecks();
      await waitUntil(() => sends >= 1 && liveTransactions() > 0);

      // Act: 次の送信待ちの途中で replacement pranswer に置き換える。
      agent.setProvisionalRemoteParams({
        usernameFragment: "provC",
        password: "provisional-password-c-000",
      });
      const afterReplace = sends;
      await delay(350);

      // Assert: 旧 provisional transaction もタイマーによる追加送信も残らない。
      expect(liveTransactions()).toBe(0);
      expect(sends).toBe(afterReplace);
      expect(provisionalGeneration(agent)!.pairs).toHaveLength(0);
    } finally {
      await agent.close();
      await silent.close();
    }
  });

  test("S7: resolving a check handle (checklist completion) stops the pending request", async () => {
    // Arrange: 100ms 間隔の未応答 check を手動で開始する (scheduler は使わない)。
    const { agent, transactions } = await createUnansweredCheckAgent({
      connectivityCheckTiming: { intervalMs: 100, timeoutMs: 500 },
    });
    let sends = 0;
    for (const protocol of (agent as unknown as { protocols: Protocol[] })
      .protocols) {
      const original = protocol.sendStun.bind(protocol);
      protocol.sendStun = async (...args: Parameters<Protocol["sendStun"]>) => {
        sends++;
        return original(...args);
      };
    }
    try {
      const pair = agent.checkList[0]!;
      pair.handle = agent.checkStart(pair);
      await waitUntil(() => sends >= 1 && transactions() > 0);

      // Act: checklist 完了時と同じく pair の handle を resolve する。
      pair.handle.resolve();
      const afterResolve = sends;
      await delay(350);

      // Assert: handle の cancel で transaction と送信タイマーが止まる。
      expect(transactions()).toBe(0);
      expect(sends).toBe(afterResolve);
    } finally {
      await agent.close();
    }
  });
});
