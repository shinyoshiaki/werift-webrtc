import { TransactionCancelled, TransactionFailed } from "../../src/exceptions";
import type { Connection } from "../../src/ice";
import { classes, methods } from "../../src/stun/const";
import { Message } from "../../src/stun/message";
import { encodeChannelData } from "../../src/turn/frame";
import type { TurnProtocol } from "../../src/turn/protocol";
import {
  activeResourceCount,
  allocateOn,
  answerAllocateOnly,
  createReleaseObservedTurnServer,
  createScriptedTurnServer,
  createTestConnection,
  createTurnErrorResponse,
  createTurnSuccessResponse,
  getLocalTurnClientTlsOptions,
  localTurnOptions,
  restartWithIceServers,
  singlePortRange,
  TURN_TEST_USERNAME,
  timeSettle,
  transactionCount,
  turnAllocations,
  waitUntil,
} from "../utils";

/** close() が応答を待つ上限 (src/turn/protocol.ts の ALLOCATION_RELEASE_TIMEOUT_MS)。 */
const RELEASE_TIMEOUT_MS = 500;
/** 上限まで待ったときに許す余裕 (共有ホストの負荷を見込む)。 */
const TIMEOUT_MARGIN_MS = 400;

const relayOnly = (address: readonly [string, number] | undefined) => ({
  ...localTurnOptions({ address } as never),
  turnTransport: "udp" as const,
});

/** 現在の世代の relay Allocation がサーバーへ使う transport。 */
const relayTransports = (connection: Connection) =>
  turnAllocations(connection).map(({ turn }) => turn.transport.type);

function expectReleased(turn: TurnProtocol) {
  expect(turn.transport.closed).toBe(true);
  expect(Object.keys(turn.transactions)).toHaveLength(0);
}

describe("TurnProtocol.close() deletes the allocation (RFC 8656 §8.1)", () => {
  test.each(["udp", "tcp", "tls"] as const)(
    "%s: an authenticated Refresh with LIFETIME 0 deletes it before close() resolves",
    async (transport) => {
      // Arrange: 認証付きで Allocation を確立する
      const server = await createReleaseObservedTurnServer({
        tls: transport === "tls",
      });
      try {
        const turn = await allocateOn(
          transport === "tls" ? server.tlsAddress! : server.address!,
          { transport, tlsOptions: getLocalTurnClientTlsOptions() },
        );
        expect(server.allocationCount()).toBe(1);

        // Act: client を閉じる
        await turn.close();

        // Assert: 切断ではなく Refresh で削除され、完了時点で残っていない
        expect(server.allocationCount()).toBe(0);
        expect(server.refreshRequests).toEqual([
          { lifetime: 0, transport, username: TURN_TEST_USERNAME },
        ]);
        expectReleased(turn);
      } finally {
        await server.close();
      }
    },
  );

  test("the same UDP port allocates again right after close(), repeatedly", async () => {
    // Arrange: 幅 1 のポート範囲
    const server = await createReleaseObservedTurnServer();
    const portRange = await singlePortRange();
    try {
      for (let i = 0; i < 5; i++) {
        // Act: 同じ 5-tuple で Allocate して閉じる
        const turn = await allocateOn(server.address!, { portRange });
        const { port } = turn.transport.address;
        await turn.close();

        // Assert: 毎回同じポートの UDP で成功する (437 なら allocateOn が reject する)
        expect(port).toBe(portRange[0]);
        expect(server.allocationCount()).toBe(0);
      }
    } finally {
      await server.close();
    }
  });

  test("a 438 (Stale Nonce) is retried once with the new nonce", async () => {
    // Arrange: Allocate の後でサーバーの時計だけを進め、nonce を失効させる
    let offset = 0;
    const server = await createReleaseObservedTurnServer({
      nonceLifetime: 10,
      now: () => Date.now() + offset,
    });
    try {
      const turn = await allocateOn(server.address!);
      const nonce = turn.nonce;
      offset = 20_000;

      // Act: 失効した nonce のまま閉じる
      await turn.close();

      // Assert: 新しい nonce の再試行 1 回で削除される
      expect(server.refreshRequests).toHaveLength(2);
      expect(server.allocationCount()).toBe(0);
      expect(turn.nonce).not.toEqual(nonce);
      expectReleased(turn);
    } finally {
      await server.close();
    }
  });

  test.each([437, 400, 500])(
    "an error response %i to the deletion still closes the client at once",
    async (errorCode) => {
      // Arrange: Refresh にだけエラーを返すサーバー
      const server = await createScriptedTurnServer("udp", (request) =>
        request.messageMethod === methods.REFRESH
          ? createTurnErrorResponse(request, errorCode)
          : createTurnSuccessResponse(request).bytes,
      );
      try {
        const turn = await allocateOn(server.address);

        // Act: 削除がエラーになる client を閉じる
        const closed = await timeSettle(turn.close());

        // Assert: reject せず、上限も待たず、再試行もしない
        expect(closed.error).toBeUndefined();
        expect(closed.elapsedMs).toBeLessThan(RELEASE_TIMEOUT_MS);
        expect(transactionCount(server.releases())).toBe(1);
        expectReleased(turn);
      } finally {
        await server.close();
      }
    },
  );

  test.each(["udp", "tcp"] as const)(
    "%s: close() gives up after the limit when the server is silent",
    async (transport) => {
      // Arrange: Allocate 以外に応答しないサーバー
      const server = await createScriptedTurnServer(
        transport,
        answerAllocateOnly,
      );
      try {
        const timers = activeResourceCount("Timeout");
        const turn = await allocateOn(server.address, { transport });

        // Act: 応答のないサーバーの client を閉じる
        const closed = await timeSettle(turn.close());

        // Assert: 上限で完了し、socket・transaction・timer が残らない
        expect(closed.error).toBeUndefined();
        expect(closed.elapsedMs).toBeGreaterThan(RELEASE_TIMEOUT_MS - 50);
        expect(closed.elapsedMs).toBeLessThan(
          RELEASE_TIMEOUT_MS + TIMEOUT_MARGIN_MS,
        );
        expect(transactionCount(server.releases())).toBe(1);
        expectReleased(turn);
        expect(activeResourceCount("Timeout")).toBeLessThanOrEqual(timers);
      } finally {
        await server.close();
      }
    },
  );

  test("a TCP connection lost while waiting ends close() at once", async () => {
    // Arrange: 削除に応答せず、受け取ったら接続を切るサーバー
    const server = await createScriptedTurnServer("tcp", (request) => {
      if (request.messageMethod === methods.REFRESH) server.disconnect();
      return answerAllocateOnly(request);
    });
    try {
      const turn = await allocateOn(server.address, { transport: "tcp" });
      const lost: Error[] = [];
      turn.onAllocationLost.subscribe((error) => lost.push(error));

      // Act: 閉じる途中でサーバーが切断する
      const closed = await timeSettle(turn.close());

      // Assert: 上限を待たず、close() 後なので Allocation の喪失も通知しない
      expect(server.releases()).toHaveLength(1);
      expect(closed.error).toBeUndefined();
      expect(closed.elapsedMs).toBeLessThan(RELEASE_TIMEOUT_MS - 100);
      expect(lost).toHaveLength(0);
      expectReleased(turn);
    } finally {
      await server.close();
    }
  });

  test("a UDP routing error of the deletion ends close() at once", async () => {
    // Arrange: Allocate の後、OS が送信エラーを返すようになった socket
    const server = await createScriptedTurnServer("udp", answerAllocateOnly);
    try {
      const turn = await allocateOn(server.address);
      const send = vi
        .spyOn(turn.transport, "send")
        .mockRejectedValue(
          Object.assign(new Error("unreachable"), { code: "ENETUNREACH" }),
        );

      // Act: 送信できない状態で閉じる
      const closed = await timeSettle(turn.close());

      // Assert: 1 回の送信エラーで諦め、上限を待たない
      expect(send).toHaveBeenCalledTimes(1);
      expect(closed.error).toBeUndefined();
      expect(closed.elapsedMs).toBeLessThan(RELEASE_TIMEOUT_MS - 100);
      expectReleased(turn);
    } finally {
      await server.close();
    }
  });

  test("concurrent and repeated close() calls share one deletion", async () => {
    // Arrange: 削除の応答をテストが返すまで保留するサーバー
    let answerRelease = () => {};
    const server = await createScriptedTurnServer("udp", (request) => {
      if (request.messageMethod !== methods.REFRESH) {
        return createTurnSuccessResponse(request).bytes;
      }
      answerRelease = () =>
        server.sendToClient(createTurnSuccessResponse(request).bytes);
      return undefined;
    });
    try {
      const turn = await allocateOn(server.address);
      const closedAtResolve: boolean[] = [];
      const record = () => closedAtResolve.push(turn.transport.closed);

      // Act: 続けて 3 回閉じる
      const closing = [turn.close(), turn.close(), turn.close()].map(
        (promise) => promise.then(record),
      );
      await waitUntil(() => server.releases().length > 0);

      // Assert: 削除の応答までは、どの呼び出しも完了しない
      expect(closedAtResolve).toHaveLength(0);

      // Act: 応答を返し、完了後にもう一度閉じる
      answerRelease();
      await Promise.all(closing);
      await turn.close().then(record);

      // Assert: 全呼び出しが transport の終了後に resolve し、削除は 1 回だけ
      expect(closedAtResolve).toEqual([true, true, true, true]);
      expect(transactionCount(server.releases())).toBe(1);
    } finally {
      await server.close();
    }
  });

  test.each(["REFRESH", "CHANNEL_BIND", "CREATE_PERMISSION"] as const)(
    "close() during a %s cancels it; only the deletion is sent and nothing is reported",
    async (method) => {
      // Arrange: bound の peer だけ ChannelBind に応答し、以後の request を保留するサーバー
      const bound = ["127.0.0.1", 50001] as const;
      let silent = false;
      const server = await createScriptedTurnServer("udp", (request) =>
        silent ? undefined : createTurnSuccessResponse(request).bytes,
      );
      try {
        const turn = await allocateOn(server.address);
        // CreatePermission は realm と nonce を必ず載せる (認証は使わないので鍵は置かない)
        turn.realm = "test.local";
        turn.nonce = Buffer.from("nonce");
        const channel = await turn.getChannel([...bound]);
        const events: string[] = [];
        turn.onData.subscribe(() => events.push("data"));
        turn.onAllocationLost.subscribe(() => events.push("lost"));
        silent = true;
        const running = timeSettle<unknown>(
          method === "REFRESH"
            ? turn.requestWithRetry(
                new Message(methods.REFRESH, classes.REQUEST).setAttribute(
                  "LIFETIME",
                  600,
                ),
                turn.server,
              )
            : method === "CHANNEL_BIND"
              ? turn.getChannel(["127.0.0.1", 50002])
              : turn.getPermission(["127.0.0.2", 50002]),
        );
        // 最初の ChannelBind (bound の peer) は応答済み
        const answered = method === "CHANNEL_BIND" ? 1 : 0;
        await waitUntil(
          () => server.requestsOf(methods[method]).length > answered,
        );
        const receivedBefore = server.messages.length;

        // Act: 実行中に閉じ、削除待ちの間に送信と受信を試みる
        const started = performance.now();
        const closing = turn.close();
        const { error } = await running;
        const cancelledAfter = performance.now() - started;
        await turn.sendData(Buffer.from("late"), [...bound]);
        await expect(
          turn.getChannel(["127.0.0.1", 50003]),
        ).rejects.toBeInstanceOf(TransactionCancelled);
        await expect(
          turn.getPermission(["127.0.0.3", 50003]),
        ).rejects.toBeInstanceOf(TransactionCancelled);
        await waitUntil(() => server.releases().length > 0);
        server.sendToClient(
          encodeChannelData(channel.number, Buffer.from("channel data")),
        );
        server.sendToClient(
          new Message(methods.DATA, classes.INDICATION)
            .setAttribute("DATA", Buffer.from("indication"))
            .setAttribute("XOR-PEER-ADDRESS", [...bound]).bytes,
        );
        server.sendToClient(
          new Message(methods.BINDING, classes.REQUEST).bytes,
        );
        await closing;

        // Assert: 実行中の request はすぐ取り消され、close() 後に届いたのは削除だけ
        expect(error).toBeInstanceOf(TransactionCancelled);
        expect(cancelledAfter).toBeLessThan(RELEASE_TIMEOUT_MS / 2);
        const after = server.messages.slice(receivedBefore);
        expect(after.length).toBeGreaterThan(0);
        expect(
          after.filter(
            (message) => message.getAttributeValue("LIFETIME") !== 0,
          ),
        ).toHaveLength(0);
        expect(server.others).toHaveLength(0);
        // Assert: 受信データも Allocation の喪失も通知しない
        expect(events).toEqual([]);
        expectReleased(turn);
      } finally {
        await server.close();
      }
    },
  );

  test("an Allocate that is waiting, aborted or failed sends no deletion", async () => {
    // Arrange: Allocate に応答しないサーバーと、400 で拒否するサーバー
    const silent = await createScriptedTurnServer("udp", () => undefined);
    const rejecting = await createScriptedTurnServer("udp", (request) =>
      createTurnErrorResponse(request, 400),
    );
    try {
      const controller = new AbortController();
      const waiting = timeSettle(
        allocateOn(silent.address, { signal: controller.signal }),
      );
      await waitUntil(() => silent.messages.length > 0);

      // Act: 待機中に abort する。もう一方は失敗を待つ
      const abortedAt = performance.now();
      controller.abort();
      const aborted = await waiting;
      const abortTook = performance.now() - abortedAt;
      const failed = await timeSettle(allocateOn(rejecting.address));

      // Assert: どちらもすぐ終わり、Refresh を送らない
      expect(aborted.error).toBeInstanceOf(TransactionCancelled);
      expect(abortTook).toBeLessThan(RELEASE_TIMEOUT_MS / 2);
      expect(failed.error).toBeInstanceOf(TransactionFailed);
      expect(failed.elapsedMs).toBeLessThan(RELEASE_TIMEOUT_MS);
      expect(silent.requestsOf(methods.REFRESH)).toHaveLength(0);
      expect(rejecting.requestsOf(methods.REFRESH)).toHaveLength(0);
    } finally {
      await silent.close();
      await rejecting.close();
    }
  });

  test.each([
    { errorCode: 437, deletions: 0 },
    { errorCode: 500, deletions: 1 },
  ])(
    "after a Refresh failed with $errorCode close() sends $deletions deletion(s)",
    async ({ errorCode, deletions }) => {
      // Arrange: LIFETIME 1 秒なので約 0.83 秒後の Refresh が失敗する
      const server = await createScriptedTurnServer("udp", (request) => {
        if (request.messageMethod === methods.ALLOCATE) {
          return createTurnSuccessResponse(request).setAttribute("LIFETIME", 1)
            .bytes;
        }
        return request.getAttributeValue("LIFETIME") === 0
          ? createTurnSuccessResponse(request).bytes
          : createTurnErrorResponse(request, errorCode);
      });
      try {
        const turn = await allocateOn(server.address);
        const lost = turn.onAllocationLost.asPromise();

        // Act: Refresh の失敗が通知された直後に閉じる
        await lost;
        await turn.close();

        // Assert: サーバーに無いと分かった (437) ときだけ削除を省く
        expect(transactionCount(server.releases())).toBe(deletions);
        expectReleased(turn);
      } finally {
        await server.close();
      }
    },
  );
});

describe("Connection releases its TURN allocations", () => {
  test.each(["the same server", "another server"])(
    "an ICE restart on a single port allocates over UDP on %s",
    async (target) => {
      // Arrange: 幅 1 のポート範囲で relay だけを集めた agent
      const first = await createReleaseObservedTurnServer();
      const second =
        target === "the same server"
          ? first
          : await createReleaseObservedTurnServer();
      const portRange = await singlePortRange();
      const connection = createTestConnection(true, {
        ...relayOnly(first.address),
        portRange,
      });
      try {
        await connection.gatherCandidates();
        expect(relayTransports(connection)).toEqual(["udp"]);

        // Act: ICE restart で relay を取り直す
        await restartWithIceServers(connection, relayOnly(second.address));

        // Assert: TCP へ落ちずに同じポートで成功し、旧 Allocation は残らない
        expect(relayTransports(connection)).toEqual(["udp"]);
        expect(turnAllocations(connection)[0].turn.transport.address.port).toBe(
          portRange[0],
        );
        expect(first.allocationCount() + second.allocationCount()).toBe(
          first === second ? 2 : 1,
        );
        expect(
          first.refreshRequests.filter(({ lifetime }) => lifetime === 0),
        ).toHaveLength(1);
      } finally {
        await connection.close();
        await first.close();
        if (second !== first) await second.close();
      }
    },
  );

  test("a restart away from a silent server delays only the relay gathering", async () => {
    // Arrange: 削除に応答しない旧サーバーの relay と host 候補を持つ agent
    const silent = await createScriptedTurnServer("udp", answerAllocateOnly);
    const next = await createReleaseObservedTurnServer();
    const connection = createTestConnection(true, {
      ...relayOnly(silent.address),
      forceTurn: false,
      useDefaultStunServer: false,
      interfaceAddresses: { udp4: "127.0.0.1" },
    });
    try {
      await connection.gatherCandidates();
      const old = turnAllocations(connection)[0].turn;
      // 範囲は host と relay が同じ空きポートを選んで競合しないよう、host を開いた後に設定する
      connection.options.portRange = await singlePortRange();
      connection.setIceServers({
        ...relayOnly(next.address),
        forceTurn: false,
      });
      await connection.restart();

      // Act: 新しい世代を収集する
      const gathering = timeSettle(connection.gatherCandidates());
      const advertised = connection.localCandidates.map(({ type }) => type);
      const allocatedEarly = next.allocateRequests.length;
      const { error, elapsedMs } = await gathering;

      // Assert: host 候補は同期的に再広告され、relay は旧 Allocation の解放後に得られる
      expect(advertised).toEqual(["host"]);
      expect(allocatedEarly).toBe(0);
      expect(error).toBeUndefined();
      expect(elapsedMs).toBeGreaterThan(RELEASE_TIMEOUT_MS - 50);
      expect(old.transport.closed).toBe(true);
      expect(relayTransports(connection)).toEqual(["udp"]);
    } finally {
      await connection.close();
      await silent.close();
      await next.close();
    }
  });

  test("close() right after a restart waits for the previous allocation's release", async () => {
    // Arrange: 削除に応答しないサーバーの relay を持つ agent
    const silent = await createScriptedTurnServer("udp", answerAllocateOnly);
    const connection = createTestConnection(true, {
      ...relayOnly(silent.address),
      portRange: await singlePortRange(),
    });
    try {
      const timers = activeResourceCount("Timeout");
      await connection.gatherCandidates();
      const old = turnAllocations(connection)[0].turn;
      await connection.restart();
      const gathering = timeSettle(connection.gatherCandidates());
      await waitUntil(() => silent.releases().length > 0);
      expect(old.transport.closed).toBe(false);

      // Act: 旧 Allocation の削除待ちの間に閉じる
      await connection.close();

      // Assert: 旧 socket が閉じてから resolve し、待っていた収集は socket を開かない
      expectReleased(old);
      await gathering;
      expect(silent.requestsOf(methods.ALLOCATE)).toHaveLength(1);
      expect(transactionCount(silent.releases())).toBe(1);
      expect(activeResourceCount("Timeout")).toBeLessThanOrEqual(timers);
    } finally {
      await connection.close();
      await silent.close();
    }
  });

  test("close() time does not grow with the number of silent TURN servers", async () => {
    // Arrange: 削除に応答しないサーバー 4 台の Allocation を持つ agent
    const servers = await Promise.all(
      Array.from({ length: 4 }, () =>
        createScriptedTurnServer("udp", answerAllocateOnly),
      ),
    );
    const connection = createTestConnection(true, {
      stunServer: undefined,
      forceTurn: true,
      turnServers: servers.map(({ address }) => ({
        address,
        username: "user",
        password: "password",
        transport: "udp" as const,
      })),
    });
    try {
      await connection.gatherCandidates();
      expect(turnAllocations(connection)).toHaveLength(servers.length);

      // Act: 全 Allocation をまとめて閉じる
      const { elapsedMs } = await timeSettle(connection.close());

      // Assert: 全サーバーに削除を送り、所要時間は 1 件分 (上限 1 回) で済む
      for (const server of servers) {
        expect(transactionCount(server.releases())).toBe(1);
      }
      expect(elapsedMs).toBeLessThan(RELEASE_TIMEOUT_MS + TIMEOUT_MARGIN_MS);
    } finally {
      await connection.close();
      await Promise.all(servers.map((server) => server.close()));
    }
  });
});
