import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, test } from "vitest";

import {
  CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS,
  CONNECTIVITY_CHECK_MAX_LOAD_PAIRS,
  CONNECTIVITY_CHECK_MAX_RETRANSMISSIONS,
  CONNECTIVITY_CHECK_MAX_TIMER_MS,
  CONNECTIVITY_CHECK_REPLAY_CACHE_MARGIN_MS,
  CONNECTIVITY_CHECK_RETRANSMISSIONS,
  CONNECTIVITY_CHECK_RTO_MAX_MS,
  CONNECTIVITY_CHECK_RTO_MIN_MS,
  CONNECTIVITY_CHECK_TA_MS,
  connectivityCheckLifetimeMs,
  connectivityCheckMaxLifetimeMs,
  connectivityCheckReplayCacheTtlMs,
  connectivityCheckTransactionOptions,
} from "../../src/connectivityCheck";
import { TransactionCancelled, TransactionTimeout } from "../../src/exceptions";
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
  provisionalGeneration,
  remoteHostCandidate,
  waitUntil,
} from "../utils";

describe("connectivity check RTO policy", () => {
  test("default UDP schedule is 500/1000/2000/2000/2000 ms (RFC 8445 §14.3 floor)", () => {
    // Arrange: 負荷 0・RTT 不明の通常 UDP connectivity check。
    const options = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 0,
    });

    // Act: ポリシーが返す待ち時間と寿命を求める。
    const lifetime = connectivityCheckLifetimeMs(options);

    // Assert: 下限 500ms から倍々、上限 2000ms、計 5 送信で 7.5 秒。
    expect(options).toEqual({
      retransmissions: 4,
      responseTimeout: 500,
      maxResponseTimeout: 2000,
    });
    expect(options.retransmissions).toBe(CONNECTIVITY_CHECK_RETRANSMISSIONS);
    expect(options.responseTimeout).toBe(CONNECTIVITY_CHECK_RTO_MIN_MS);
    expect(options.maxResponseTimeout).toBe(CONNECTIVITY_CHECK_RTO_MAX_MS);
    expect(lifetime).toBe(7500);
  });

  test("initial RTO follows Ta × load and 2 × RTT + 200ms, with the load floor above maxMs", () => {
    // Arrange: 負荷 40 / 101 / 巨大、RTT 0.5s/1.5s の入力。
    const load = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 40,
    });
    const load101 = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 101,
    });
    const load500 = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 500,
    });
    const load501 = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 501,
    });
    const load4097 = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 4097,
    });
    const loadMillion = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 1_000_000,
    });
    const loadMax = connectivityCheckTransactionOptions({
      transport: "udp",
      load: CONNECTIVITY_CHECK_MAX_LOAD_PAIRS,
    });
    const loadBeyond = connectivityCheckTransactionOptions({
      transport: "udp",
      load: CONNECTIVITY_CHECK_MAX_LOAD_PAIRS + 1,
    });
    const hugeLoad = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 2 ** 53,
    });
    const infiniteLoad = connectivityCheckTransactionOptions({
      transport: "udp",
      load: Number.POSITIVE_INFINITY,
    });
    const rtt500 = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 1,
      pairRtt: 0.5,
    });
    const rtt1500 = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 1,
      pairRtt: 1.5,
    });

    // Act / Assert: 負荷の下限は maxMs で切り詰められず、対応上限まで式どおり。
    expect(load.responseTimeout).toBe(CONNECTIVITY_CHECK_TA_MS * 40);
    expect(load101.responseTimeout).toBe(20 * 101);
    expect(load101.maxResponseTimeout).toBe(20 * 101);
    expect(load101.responseTimeout).toBeGreaterThan(
      CONNECTIVITY_CHECK_RTO_MAX_MS,
    );
    expect(load500.responseTimeout).toBe(CONNECTIVITY_CHECK_MAX_TIMER_MS);
    expect(load501.responseTimeout).toBe(20 * 501);
    expect(load501.responseTimeout).toBeGreaterThan(
      CONNECTIVITY_CHECK_MAX_TIMER_MS,
    );
    expect(load4097.responseTimeout).toBe(20 * 4097);
    expect(loadMillion.responseTimeout).toBe(20 * 1_000_000);
    expect(loadMax.responseTimeout).toBe(CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS);
    expect(loadBeyond.responseTimeout).toBe(CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS);
    expect(hugeLoad.responseTimeout).toBe(CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS);
    expect(hugeLoad.maxResponseTimeout).toBe(
      CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS,
    );
    expect(infiniteLoad.responseTimeout).toBe(
      CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS,
    );
    expect(rtt500.responseTimeout).toBe(1200);
    expect(rtt1500.responseTimeout).toBe(2000);
    expect(rtt1500.responseTimeout).toBe(rtt1500.maxResponseTimeout);
  });

  test("retransmissions and timer values are bounded; extreme inputs finish in constant time", () => {
    // Arrange: 整数精度限界や Infinity を公開設定へ渡す。
    const integerLimit = 2 ** 53;
    const hugeConfig = {
      initialMs: Number.MAX_VALUE,
      maxMs: Number.MAX_VALUE,
      retransmissions: integerLimit,
    };
    const startedAt = Date.now();

    // Act: 1000 回計算しても同期ループは有限・定数回で終わる。
    let options = connectivityCheckTransactionOptions({
      transport: "udp",
      load: Number.MAX_VALUE,
      pairRtt: 1e300,
      config: hugeConfig,
    });
    for (let i = 0; i < 1000; i++) {
      options = connectivityCheckTransactionOptions({
        transport: "udp",
        load: integerLimit,
        pairRtt: 1e300,
        config: {
          initialMs: integerLimit + 1,
          maxMs: Number.MAX_SAFE_INTEGER,
          retransmissions: integerLimit + 1,
        },
      });
      connectivityCheckLifetimeMs(options);
      connectivityCheckMaxLifetimeMs({
        ...hugeConfig,
        retransmissions: Number.MAX_SAFE_INTEGER,
      });
      connectivityCheckReplayCacheTtlMs();
    }
    const elapsed = Date.now() - startedAt;

    // Assert: 再送は実用範囲へフォールバックし、タイマーも 10 秒へクランプされる。
    expect(elapsed).toBeLessThan(1000);
    expect(options.retransmissions).toBe(CONNECTIVITY_CHECK_RETRANSMISSIONS);
    expect(options.responseTimeout).toBe(CONNECTIVITY_CHECK_MAX_TIMER_MS);
    expect(options.maxResponseTimeout).toBe(CONNECTIVITY_CHECK_MAX_TIMER_MS);
    for (const invalid of [-1, 1.5, integerLimit, Number.POSITIVE_INFINITY]) {
      const retrans = connectivityCheckTransactionOptions({
        transport: "udp",
        load: 0,
        config: { retransmissions: invalid },
      });
      expect(retrans.retransmissions).toBe(CONNECTIVITY_CHECK_RETRANSMISSIONS);
    }
    const maxRetrans = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 0,
      config: { retransmissions: CONNECTIVITY_CHECK_MAX_RETRANSMISSIONS },
    });
    expect(maxRetrans.retransmissions).toBe(
      CONNECTIVITY_CHECK_MAX_RETRANSMISSIONS,
    );
    const timerOverflow = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 0,
      config: { maxMs: integerLimit },
    });
    expect(timerOverflow.maxResponseTimeout).toBe(
      CONNECTIVITY_CHECK_MAX_TIMER_MS,
    );
    expect(
      connectivityCheckLifetimeMs({
        retransmissions: integerLimit,
        responseTimeout: Number.MAX_VALUE,
        maxResponseTimeout: Number.MAX_VALUE,
      }),
    ).toBe(
      (CONNECTIVITY_CHECK_RETRANSMISSIONS + 1) *
        CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS,
    );
  });

  test("TCP keeps one send and the 3 s timeout regardless of load, RTT and config", () => {
    // Arrange: 極端な負荷・RTT・短い UDP 設定。
    const tcp = connectivityCheckTransactionOptions({
      transport: "TCP",
      load: 500,
      pairRtt: 10,
      config: { initialMs: 10, maxMs: 20, retransmissions: 8 },
    });

    // Act / Assert: TCP は常に再送 0 回・3 秒・寿命 3 秒。
    expect(tcp).toEqual({
      retransmissions: 0,
      responseTimeout: TCP_CHECK_RESPONSE_TIMEOUT_MS,
      maxResponseTimeout: TCP_CHECK_RESPONSE_TIMEOUT_MS,
    });
    expect(connectivityCheckLifetimeMs(tcp)).toBe(3000);
  });

  test("explicit config overrides the formula and caps the initial timeout", () => {
    // Arrange / Act: テスト用の短い RTO と、初回が上限を超える設定。
    const short = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 100,
      config: { initialMs: 50, maxMs: 50, retransmissions: 2 },
    });
    const capped = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 0,
      config: { initialMs: 900, maxMs: 500 },
    });

    // Assert: 明示値が使われ、上限で初回も切り詰められる。
    expect(short).toEqual({
      retransmissions: 2,
      responseTimeout: 50,
      maxResponseTimeout: 50,
    });
    expect(connectivityCheckLifetimeMs(short)).toBe(150);
    expect(capped.responseTimeout).toBe(500);
    expect(capped.maxResponseTimeout).toBe(500);
  });

  test("replay cache TTL is independent of the receiver config and covers any peer schedule", () => {
    // Arrange: 受信側の短い設定と、独立な相手側の最長設定。
    const receiverConfigs = [
      undefined,
      { initialMs: 1, maxMs: 1, retransmissions: 0 },
      { initialMs: 50, maxMs: 50, retransmissions: 4 },
      { maxMs: 300, retransmissions: 2 },
    ];
    const senderLongest = connectivityCheckTransactionOptions({
      transport: "udp",
      load: CONNECTIVITY_CHECK_MAX_LOAD_PAIRS,
      pairRtt: 1000,
      config: {
        maxMs: CONNECTIVITY_CHECK_MAX_TIMER_MS,
        retransmissions: CONNECTIVITY_CHECK_MAX_RETRANSMISSIONS,
      },
    });
    const senderLifetime = connectivityCheckLifetimeMs(senderLongest);
    const senderMaxLifetime = connectivityCheckMaxLifetimeMs({
      maxMs: CONNECTIVITY_CHECK_MAX_TIMER_MS,
      retransmissions: CONNECTIVITY_CHECK_MAX_RETRANSMISSIONS,
    });
    const cacheTtl = connectivityCheckReplayCacheTtlMs();

    // Assert: 受信側の設定が変わっても TTL は同じ固定値。
    for (const config of receiverConfigs) {
      const receiverPolicy = connectivityCheckTransactionOptions({
        transport: "udp",
        load: Number.MAX_SAFE_INTEGER,
        pairRtt: 1000,
        config,
      });
      expect(connectivityCheckLifetimeMs(receiverPolicy)).toBeLessThanOrEqual(
        connectivityCheckMaxLifetimeMs(config),
      );
      expect(connectivityCheckReplayCacheTtlMs()).toBe(cacheTtl);
    }
    // Assert: TTL は相手側の最大寿命 + ネットワーク余裕を覆う。
    expect(senderLifetime).toBe(senderMaxLifetime);
    expect(cacheTtl).toBe(
      senderMaxLifetime + CONNECTIVITY_CHECK_REPLAY_CACHE_MARGIN_MS,
    );
    expect(cacheTtl).toBeGreaterThanOrEqual(senderLifetime);
    expect(cacheTtl).toBeGreaterThanOrEqual(TCP_CHECK_RESPONSE_TIMEOUT_MS);
    // Assert: 既定設定のローカル最悪寿命 (最大対応負荷で初回 82 秒) も TTL 以下。
    expect(connectivityCheckMaxLifetimeMs()).toBe(
      (CONNECTIVITY_CHECK_RETRANSMISSIONS + 1) *
        CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS,
    );
  });
});

describe("Transaction RTO cap and real-time default schedule", () => {
  test("maxResponseTimeout caps the doubling after each retransmission", async () => {
    // Arrange: 初回 150ms・上限 300ms・再送 2 回 (3 送信)。
    const protocol = {
      sendStun: async () => {},
      sendData: async () => {},
    };
    const sentAt: number[] = [];
    const startedAt = Date.now();
    protocol.sendStun = async () => {
      sentAt.push(Date.now() - startedAt);
    };
    const transaction = new Transaction(
      new Message(methods.BINDING, classes.REQUEST),
      ["127.0.0.1", 9],
      protocol as any,
      { retransmissions: 2, responseTimeout: 150, maxResponseTimeout: 300 },
    );

    // Act: 応答なしで最後まで待つ。
    await expect(transaction.run()).rejects.toBeInstanceOf(TransactionTimeout);
    const elapsed = Date.now() - startedAt;

    // Assert: 送信は 0 / 150 / 450 ms、倍々は 300ms で頭打ち、合計 750ms。
    expect(sentAt).toHaveLength(3);
    expect(sentAt[0]!).toBeLessThan(80);
    expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(120);
    expect(sentAt[1]! - sentAt[0]!).toBeLessThan(260);
    expect(sentAt[2]! - sentAt[1]!).toBeGreaterThanOrEqual(270);
    expect(sentAt[2]! - sentAt[1]!).toBeLessThan(450);
    expect(elapsed).toBeGreaterThanOrEqual(730);
    expect(elapsed).toBeLessThan(1100);
  });

  test("without maxResponseTimeout the legacy unbounded doubling is kept", async () => {
    // Arrange: 上限なし・初回 30ms・再送 2 回。
    const protocol = {
      sendStun: async () => {},
      sendData: async () => {},
    };
    const sentAt: number[] = [];
    const startedAt = Date.now();
    protocol.sendStun = async () => {
      sentAt.push(Date.now() - startedAt);
    };
    const transaction = new Transaction(
      new Message(methods.BINDING, classes.REQUEST),
      ["127.0.0.1", 9],
      protocol as any,
      { retransmissions: 2, responseTimeout: 30 },
    );

    // Act
    await expect(transaction.run()).rejects.toBeInstanceOf(TransactionTimeout);

    // Assert: 送信は 0 / 30 / 90 ms (待ち 30 / 60 / 120 ms、合計 210ms)。
    expect(sentAt).toHaveLength(3);
    expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(15);
    expect(sentAt[1]! - sentAt[0]!).toBeLessThan(80);
    expect(sentAt[2]! - sentAt[1]!).toBeGreaterThanOrEqual(45);
    expect(sentAt[2]! - sentAt[1]!).toBeLessThan(140);
  });

  test("real time: the default UDP policy sends at 0 / 0.5 / 1.5 / 3.5 / 5.5 s and expires at 7.5 s", async () => {
    // Arrange: 既定ポリシーのまま、応答しない取引を実時間で走らせる。
    const options = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 0,
    });
    const protocol = {
      sendStun: async () => {},
      sendData: async () => {},
    };
    const sentAt: number[] = [];
    const startedAt = Date.now();
    protocol.sendStun = async () => {
      sentAt.push(Date.now() - startedAt);
    };
    const transaction = new Transaction(
      new Message(methods.BINDING, classes.REQUEST),
      ["127.0.0.1", 9],
      protocol as any,
      options,
    );

    // Act: タイムアウトまで実時間で待つ。
    await expect(transaction.run()).rejects.toBeInstanceOf(TransactionTimeout);
    const elapsed = Date.now() - startedAt;

    // Assert: 送信は 5 回、目標時刻からのずれは実時間の揺らぎの範囲。
    expect(sentAt).toHaveLength(5);
    const expected = [0, 500, 1500, 3500, 5500];
    for (let i = 0; i < expected.length; i++) {
      expect(
        Math.abs(sentAt[i]! - expected[i]!),
        `send ${i}: ${sentAt.join(",")}`,
      ).toBeLessThan(250);
    }
    expect(elapsed).toBeGreaterThanOrEqual(7400);
    expect(elapsed).toBeLessThan(8200);
  }, 15_000);
});

describe("Connection uses the shared policy on live and provisional checklists", () => {
  test("a live check gets the configured capped RTO options", async () => {
    // Arrange: ポリシー設定を注入した scripted harness。
    const h = createScriptedCheckHarness({ reply: () => "success" });
    h.connection.options.connectivityCheckRto = {
      initialMs: 123,
      maxMs: 456,
      retransmissions: 2,
    };
    const pair = h.addPair();

    // Act: 通常の check を実行する。
    await h.check(pair).awaitable;

    // Assert: 共通ポリシーの値が transaction に渡る。
    expect(h.protocol.requestOptions[0]).toMatchObject({
      retransmissions: 2,
      responseTimeout: 123,
      maxResponseTimeout: 456,
    });
    await h.connection.close();
  });

  test("a provisional check gets the same policy options", async () => {
    // Arrange: provisional generation に 1 pair を用意する。
    const h = createScriptedCheckHarness({ reply: () => "success" });
    h.connection.options.connectivityCheckRto = {
      initialMs: 77,
      maxMs: 333,
      retransmissions: 3,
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

    // Assert: 通常経路と同じく、共通ポリシーの値が transaction に渡る。
    expect(h.protocol.requestOptions[0]).toMatchObject({
      retransmissions: 3,
      responseTimeout: 77,
      maxResponseTimeout: 333,
    });
    await h.connection.close();
  });

  test("fixed short RTO option is accepted through IceOptions", async () => {
    // Arrange: テスト用の短い RTO を注入した未応答 check agent。
    const { agent, transactions } = await createUnansweredCheckAgent({
      connectivityCheckRto: { initialMs: 40, maxMs: 40, retransmissions: 4 },
    });

    // Act: connect を開始し、check が飛ぶまで待つ。
    const connecting = agent.connect();
    connecting.catch(() => {});
    await waitUntil(() => transactions() > 0);

    // Assert: transaction が立ち上がり、オプションが設定されている。
    expect(agent.options.connectivityCheckRto).toEqual({
      initialMs: 40,
      maxMs: 40,
      retransmissions: 4,
    });
    await agent.close();
    await connecting.catch(() => {});
  });
});

describe("lifecycle stops old transactions with the longer schedule", () => {
  test("S7: close stops retransmissions and leaves no timer-driven send behind", async () => {
    // Arrange: 100ms 間隔 (上限 100ms) で再送する未応答 check の agent。
    const { agent, transactions } = await createUnansweredCheckAgent({
      connectivityCheckRto: { initialMs: 100, maxMs: 100, retransmissions: 4 },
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

    // Act: 送信直後に close し、残りの再送予定時間より長く待つ。
    await agent.close();
    await connecting.catch(() => {});
    const afterClose = sends;
    await delay(350);

    // Assert: 追加送信もタイマーも残らない。
    expect(sends).toBe(afterClose);
    expect(transactions()).toBe(0);
  });

  test("S7: ICE restart cancels the in-flight check before its next retransmission", async () => {
    // Arrange: 同じく 100ms 間隔の未応答 check。
    const { agent, transactions } = await createUnansweredCheckAgent({
      connectivityCheckRto: { initialMs: 100, maxMs: 100, retransmissions: 4 },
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

    // Act: 再送待ちの途中で ICE restart する。
    await agent.restart();
    const afterRestart = sends;
    await delay(350);

    // Assert: 旧世代の transaction は消え、追加送信もない。
    expect(transactions()).toBe(0);
    expect(sends).toBe(afterRestart);
    await agent.close();
  });

  test("S7: a replacement pranswer stops provisional check retransmissions and timers", async () => {
    // Arrange: 100ms 間隔で再送する provisional check を応答のない相手へ送る。
    const silent = await createSilentUdpServer("127.0.0.1");
    const agent = createTestConnection(true, {
      useIpv6: false,
      stunServer: undefined,
      interfaceAddresses: { udp4: "127.0.0.1" },
      connectivityCheckRto: { initialMs: 100, maxMs: 100, retransmissions: 4 },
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

      // Act: 再送待ちの途中で replacement pranswer に置き換える。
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

  test("S7: resolving a check handle (checklist completion) stops the pending retransmission", async () => {
    // Arrange: 100ms 間隔の未応答 check を手動で開始する (scheduler は使わない)。
    const { agent, transactions } = await createUnansweredCheckAgent({
      connectivityCheckRto: { initialMs: 100, maxMs: 100, retransmissions: 4 },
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

      // Assert: handle の cancel で transaction と再送タイマーが止まる。
      expect(transactions()).toBe(0);
      expect(sends).toBe(afterResolve);
    } finally {
      await agent.close();
    }
  });

  test("S7: cancel settles the transaction and stops the pending retry", async () => {
    // Arrange: 100ms 間隔・再送 4 回の transaction。
    const protocol = {
      sendStun: async () => {},
      sendData: async () => {},
    };
    let sends = 0;
    protocol.sendStun = async () => {
      sends++;
    };
    const transaction = new Transaction(
      new Message(methods.BINDING, classes.REQUEST),
      ["127.0.0.1", 9],
      protocol as any,
      { retransmissions: 4, responseTimeout: 100, maxResponseTimeout: 100 },
    );
    const running = transaction.run();
    running.catch(() => {});

    // Act: 2 回目の送信前に cancel する。
    await delay(30);
    transaction.cancel();
    const afterCancel = sends;
    await expect(running).rejects.toBeInstanceOf(TransactionCancelled);
    await delay(250);

    // Assert: cancel 後の送信は起きない。
    expect(afterCancel).toBe(1);
    expect(sends).toBe(afterCancel);
  });
});
