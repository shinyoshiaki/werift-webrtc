import * as dgram from "node:dgram";
import { setTimeout as delay } from "node:timers/promises";
import type { IceOptions } from "../../src/iceBase";
import { TurnProtocol } from "../../src/turn/protocol";
import {
  activeResourceCount,
  canBindIpv6Loopback,
  createCountingTurnServer,
  getClosedTcpPort,
  getLocalTurnClientTlsOptions,
  localRelayCandidates,
  turnAllocations,
  waitUntil,
  watchProcessErrors,
} from "../utils";
import {
  createFallbackAgent,
  createTurnGate,
  type GateTcp,
  type GateUdp,
  gateEntry,
} from "./turnTcpFallbackUtils";

/** How long an unanswered UDP Allocate runs at least (50 ms × (2^7 − 1) = 6350 ms). */
const UDP_FAILURE_MS = 6_000;
const PASS = { mode: "pass" } as const;
const SILENT = { mode: "silent" } as const;
const REFUSE = { mode: "refuse" } as const;

/**
 * `IceOptions.turnTcpFallbackDelayMs`: when the TCP fallback of a TURN/UDP
 * server starts, and which allocation is used first. What follows a relay over
 * TCP is in turn-tcp-then-udp.test.ts.
 */
describe("TURN TCP fallback delay", () => {
  // UDP の失敗 (約 6.4 秒) を待つ試験。互いに独立なので並行に実行する。
  describe.concurrent("waiting for the UDP failure", () => {
    test.each<{
      name: string;
      delayMs: number | false | undefined;
      options: Partial<IceOptions>;
    }>([
      { name: "false", delayMs: false, options: {} },
      {
        name: 'unset with nomination: "regular"',
        delayMs: undefined,
        options: { nomination: "regular" },
      },
      {
        name: 'invalid with nomination: "regular"',
        delayMs: -1,
        options: { nomination: "regular" },
      },
    ])(
      "$name: TCP starts only after UDP failed",
      async ({ delayMs, options }) => {
        // Arrange: UDP は無応答、TCP は使える TURN server
        const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
        const { connection, errors } = createFallbackAgent(
          [gate],
          delayMs,
          options,
        );
        try {
          // Act: gathering を完了させる
          await connection.gatherCandidates();

          // Assert: TCP は UDP の失敗後に 1 回だけ始まり、relay が 1 件できる
          expect(gate.tcpConnections).toHaveLength(1);
          expect(
            gate.tcpConnections[0] - gate.datagrams[0].at,
          ).toBeGreaterThanOrEqual(UDP_FAILURE_MS);
          expect(localRelayCandidates(connection)).toHaveLength(1);
          expect(errors).toEqual([]);
        } finally {
          await connection.close();
          await gate.close();
        }
      },
      20_000,
    );

    test.each<[string, GateUdp, GateTcp, { code: number; text: string }]>([
      [
        "UDP unanswered, TCP refused",
        SILENT,
        REFUSE,
        { code: 701, text: "TCP connect failed" },
      ],
      [
        "UDP and TCP unanswered",
        SILENT,
        SILENT,
        { code: 701, text: "TURN allocate request timed out" },
      ],
      [
        "UDP 401, TCP refused",
        { mode: "reject", code: 401, reason: "Unauthorized" },
        REFUSE,
        { code: 401, text: "Unauthorized" },
      ],
      [
        "UDP 401, TCP unanswered",
        { mode: "reject", code: 401, reason: "Unauthorized" },
        SILENT,
        { code: 401, text: "Unauthorized" },
      ],
    ])(
      "both fail (%s): one error, the same whenever TCP starts",
      async (_, udp, tcp, expected) => {
        // Arrange: UDP も TCP も使えない TURN server と、早期開始なし / ありの agent
        const delays = [false, undefined, 0, 100] as const;
        const cases = await Promise.all(
          delays.map(async (delayMs) => {
            const gate = await createTurnGate({ udp, tcp });
            return { gate, ...createFallbackAgent([gate], delayMs) };
          }),
        );
        try {
          // Act: gathering を完了させる
          await Promise.all(
            cases.map(({ connection }) => connection.gatherCandidates()),
          );

          // Assert: 完了順によらず、どの指定でも同じエラーを 1 回だけ通知する
          for (const { connection, errors, gate } of cases) {
            expect(
              errors.map(({ errorCode, errorText }) => ({
                code: errorCode,
                text: errorText,
              })),
            ).toEqual([expected]);
            expect(localRelayCandidates(connection)).toHaveLength(0);
            await waitUntil(() => gate.openTcp.size === 0, 1_000);
          }
        } finally {
          for (const { connection, gate } of cases) {
            await connection.close();
            await gate.close();
          }
        }
      },
      30_000,
    );

    test("the same server also configured over TCP: only the explicit entry connects", async () => {
      // Arrange: UDP 無応答の server を udp と tcp の両方で設定する
      const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
      const { connection, errors } = createFallbackAgent([], 0, {
        turnServers: [gateEntry(gate), gateEntry(gate, "tcp")],
      });
      try {
        // Act: gathering を完了させる
        await connection.gatherCandidates();

        // Assert: TCP 接続は明示分の 1 本、relay は 1 件で、UDP の項目だけが 701 になる
        expect(gate.tcpConnections).toHaveLength(1);
        expect(localRelayCandidates(connection)).toHaveLength(1);
        expect(errors).toHaveLength(1);
        expect(errors[0].errorCode).toBe(701);
        expect(errors[0].server).toMatchObject({ transport: "udp" });
      } finally {
        await connection.close();
        await gate.close();
      }
    }, 20_000);

    test("false: a generation an ICE restart replaced starts no TCP", async () => {
      // Arrange: UDP 無応答の server で gathering 中の agent と、restart 後に使う正常な server
      const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
      const next = await createTurnGate({ udp: PASS, tcp: PASS });
      const { connection, relays } = createFallbackAgent([gate], false);
      try {
        const replaced = connection.gatherCandidates();
        await waitUntil(() => gate.datagrams.length > 0);

        // Act: ICE restart し、置き換えられた世代の UDP が失敗するまで待つ
        connection.setIceServers({ turnServers: [gateEntry(next)] });
        await connection.restart();
        await connection.gatherCandidates();
        await replaced;

        // Assert: 旧世代の UDP は最後まで再送したが、TCP は始まらず候補も出ない
        expect(
          gate.datagrams.at(-1)!.at - gate.datagrams[0].at,
        ).toBeGreaterThan(UDP_FAILURE_MS / 2);
        await delay(100);
        expect(gate.tcpConnections).toEqual([]);
        expect(relays.map(({ generation }) => generation)).toEqual([
          connection.generation,
        ]);
      } finally {
        await connection.close();
        await gate.close();
        await next.close();
      }
    }, 20_000);
  });

  describe("choosing the allocation", () => {
    test.each([
      undefined,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2_147_483_648,
    ])(
      "unset or invalid (%s): TCP starts 500 ms after UDP",
      async (delayMs) => {
        // Arrange: UDP は無応答、TCP は使える TURN server
        const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
        const { connection, errors } = createFallbackAgent([gate], delayMs);
        try {
          // Act: gathering が返るまで待つ
          const startedAt = Date.now();
          await connection.gatherCandidates();

          // Assert: TCP は 500ms 後に 1 回だけ始まり、UDP の失敗を待たずに relay ができる
          expect(gate.tcpConnections).toHaveLength(1);
          const waited = gate.tcpConnections[0] - startedAt;
          expect(waited).toBeGreaterThanOrEqual(495);
          expect(waited).toBeLessThan(UDP_FAILURE_MS / 2);
          expect(localRelayCandidates(connection)).toHaveLength(1);
          expect(errors).toEqual([]);
        } finally {
          await connection.close();
          await gate.close();
        }
      },
    );

    test("UDP completes before the delay: TCP never starts", async () => {
      // Arrange: 正常な TURN server
      const gate = await createTurnGate({ udp: PASS, tcp: PASS });
      const { connection, errors } = createFallbackAgent([gate], 300);
      try {
        // Act: gathering を完了させ、遅延が過ぎるまで待つ
        await connection.gatherCandidates();
        await delay(400);

        // Assert: TCP 接続はなく、relay は 1 件
        expect(gate.tcpConnections).toEqual([]);
        expect(localRelayCandidates(connection)).toHaveLength(1);
        expect(errors).toEqual([]);
      } finally {
        await connection.close();
        await gate.close();
      }
    });

    test.each([0, 200])(
      "UDP unanswered, delay %i ms: TCP gives the relay without waiting for UDP",
      async (delayMs) => {
        // Arrange: UDP は無応答、TCP は使える TURN server
        const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
        const { connection, errors } = createFallbackAgent([gate], delayMs);
        try {
          // Act: gathering を完了させる
          const startedAt = Date.now();
          await connection.gatherCandidates();
          const endedAt = Date.now();

          // Assert: 遅延の後に TCP が 1 回だけ始まり、UDP の失敗を待たずに完了する
          expect(gate.tcpConnections).toHaveLength(1);
          expect(gate.tcpConnections[0] - startedAt).toBeGreaterThanOrEqual(
            delayMs - 5,
          );
          expect(endedAt - startedAt).toBeLessThan(UDP_FAILURE_MS / 2);
          // Assert: UDP は続いているので end-of-candidates はまだ来ない
          expect(connection.localCandidatesEnd).toBe(false);
          expect(localRelayCandidates(connection)).toHaveLength(1);
          expect(errors).toEqual([]);
          // Assert: ICE restart の照合に使う設定値は "udp" のまま
          const [allocation] = turnAllocations(connection);
          expect(allocation.turn.transport.type).toBe("tcp");
          expect(allocation.configuredTransport).toBe("udp");

          // Assert: UDP は TCP の成功後も再送を続ける
          const sent = gate.datagrams.length;
          await delay(900);
          expect(gate.datagrams.length).toBeGreaterThan(sent);
        } finally {
          await connection.close();
          await gate.close();
        }
      },
    );

    test("UDP fails before the delay: TCP starts at once and only once", async () => {
      // Arrange: UDP を 403 で拒否する TURN server と、長めの遅延
      const gate = await createTurnGate({
        udp: { mode: "reject", code: 403, reason: "Forbidden" },
        tcp: PASS,
      });
      const delayMs = 1_000;
      const { connection, errors } = createFallbackAgent([gate], delayMs);
      try {
        // Act: gathering を完了させ、遅延が過ぎるまで待つ
        const startedAt = Date.now();
        await connection.gatherCandidates();
        await delay(delayMs + 100);

        // Assert: TCP は遅延を待たずに始まり、遅延が過ぎても 1 回だけ
        expect(gate.tcpConnections).toHaveLength(1);
        expect(gate.tcpConnections[0] - startedAt).toBeLessThan(delayMs);
        expect(localRelayCandidates(connection)).toHaveLength(1);
        expect(errors).toEqual([]);
      } finally {
        await connection.close();
        await gate.close();
      }
    });

    test.each<[string, GateTcp, number]>([
      ["TCP failed first", REFUSE, 0],
      ["TCP still running", SILENT, 1],
    ])(
      "UDP succeeds after TCP started (%s): UDP is used",
      async (_, tcp, connections) => {
        // Arrange: 往復 200ms の UDP と、使えない TCP
        const gate = await createTurnGate({
          udp: { mode: "pass", delayMs: 100 },
          tcp,
        });
        const { connection, errors } = createFallbackAgent([gate], 50);
        try {
          // Act: gathering を完了させる
          await connection.gatherCandidates();

          // Assert: UDP の allocation を 1 つ持ち、エラーは通知しない
          const allocations = turnAllocations(connection);
          expect(allocations).toHaveLength(1);
          expect(allocations[0].turn.transport.type).toBe("udp");
          expect(localRelayCandidates(connection)).toHaveLength(1);
          expect(errors).toEqual([]);
          // Assert: 始まっていた TCP のソケットは残らない
          expect(gate.tcpConnections).toHaveLength(connections);
          await waitUntil(() => gate.openTcp.size === 0, 1_000);
        } finally {
          await connection.close();
          await gate.close();
        }
      },
    );

    test("both succeed at the same time: what is not kept is closed, and both are kept only when TCP was first", async () => {
      // Arrange: 両方の認証済み Allocate を止め、作られた TURN client と close を記録する
      const gate = await createTurnGate({
        udp: PASS,
        tcp: PASS,
        holdAuthenticated: true,
      });
      const made = vi.spyOn(TurnProtocol.prototype, "connectionMade");
      const closed = vi.spyOn(TurnProtocol.prototype, "close");
      const processErrors = watchProcessErrors();
      const { connection, errors } = createFallbackAgent([gate], 0);
      try {
        const gathering = connection.gatherCandidates();
        await waitUntil(() => gate.held.length >= 2 && gate.openTcp.size === 1);

        // Act: 両方の Allocate を同時に server へ届ける
        gate.releaseAuthenticated();
        await gathering;
        await processErrors.flush();

        // Assert: UDP が先なら UDP だけ、TCP が先なら両方を保持する
        const clients = made.mock.contexts as TurnProtocol[];
        expect(clients).toHaveLength(2);
        await waitUntil(() => connection.localCandidatesEnd, 1_000);
        const kept = turnAllocations(connection).map(({ turn }) => turn);
        expect([["udp"], ["tcp", "udp"]]).toContainEqual(
          kept.map(({ transport }) => transport.type),
        );
        // Assert: 保持しない client だけが close 済み
        const others = clients.filter((turn) => !kept.includes(turn));
        expect(new Set(closed.mock.contexts)).toEqual(new Set(others));
        for (const turn of others) expect(turn.transport.closed).toBe(true);
        expect(localRelayCandidates(connection)).toHaveLength(kept.length);
        expect(errors).toEqual([]);
        expect(processErrors.errors).toEqual([]);
      } finally {
        processErrors.dispose();
        made.mockRestore();
        closed.mockRestore();
        await connection.close();
        await gate.close();
      }
    });

    test("several TURN servers race independently", async () => {
      // Arrange: 両方失敗する server、TCP だけ使える server、正常な server
      const gates = await Promise.all([
        createTurnGate({
          udp: { mode: "reject", code: 403, reason: "Forbidden" },
          tcp: REFUSE,
        }),
        createTurnGate({ udp: SILENT, tcp: PASS }),
        createTurnGate({ udp: PASS, tcp: PASS }),
      ]);
      const { connection, errors } = createFallbackAgent(gates, 200);
      try {
        // Act: gathering を完了させる
        await connection.gatherCandidates();

        // Assert: 使える 2 台がそれぞれ relay を 1 件持ち、失敗した 1 台だけが通知される
        expect(
          turnAllocations(connection)
            .map(({ turn }) => [turn.server[1], turn.transport.type])
            .sort(),
        ).toEqual(
          [
            [gates[1].address[1], "tcp"],
            [gates[2].address[1], "udp"],
          ].sort(),
        );
        expect(errors.map(({ server }) => server.address)).toEqual([
          gates[0].address,
        ]);
        expect(gates.map((gate) => gate.tcpConnections.length)).toEqual([
          0, 1, 0,
        ]);
      } finally {
        await connection.close();
        await Promise.all(gates.map((gate) => gate.close()));
      }
    });

    test.each(["127.0.0.1", "::1"])(
      "with portRange on %s: TCP gives the relay and the UDP port is free again once UDP failed",
      async (host) => {
        if (host === "::1" && !(await canBindIpv6Loopback())) return;
        // Arrange: UDP 無応答の server と、1 port だけの portRange
        const gate = await createTurnGate({ host, udp: SILENT, tcp: PASS });
        const port = await freeUdpPort(host);
        const { connection } = createFallbackAgent([gate], 100, {
          portRange: [port, port],
        });
        try {
          // Act: gathering を完了させる
          await connection.gatherCandidates();

          // Assert: UDP は指定 port から送られ、TCP の relay が 1 件できる
          expect(new Set(gate.datagrams.map((sent) => sent.port))).toEqual(
            new Set([port]),
          );
          expect(gate.tcpConnections).toHaveLength(1);
          expect(localRelayCandidates(connection)).toHaveLength(1);

          // Act: 続いている UDP を失敗させる
          gate.setUdp({ mode: "reject", code: 403, reason: "Forbidden" });
          await connection.waitForLocalCandidatesEnd();

          // Assert: agent を閉じなくても、UDP の port をもう一度 bind できる
          await bindAndRelease(host, port);
        } finally {
          await connection.close();
          await gate.close();
        }
      },
    );

    test("tcp / tls entries are unaffected", async () => {
      // Arrange: tcp / tls で使える server と、接続を拒否する port
      const server = await createCountingTurnServer("127.0.0.1", { tls: true });
      const closedAddress = await getClosedTcpPort();
      const turnServers = [
        gateEntry({ address: server.address! }, "tcp"),
        gateEntry({ address: server.tlsAddress! }, "tls"),
        gateEntry({ address: [...closedAddress] }, "tcp"),
      ];
      const outcomes: unknown[] = [];
      try {
        for (const delayMs of [false, undefined, 0] as const) {
          const { connection, errors } = createFallbackAgent([], delayMs, {
            turnServers,
            turnTlsOptions: getLocalTurnClientTlsOptions(),
          });
          server.allocateRequests.length = 0;

          // Act: gathering を完了させる
          await connection.gatherCandidates();
          outcomes.push({
            requests: server.allocateRequests
              .map(({ transport }) => transport)
              .sort(),
            relays: localRelayCandidates(connection).length,
            errors: errors.map(({ errorCode, errorText }) => [
              errorCode,
              errorText,
            ]),
          });
          await connection.close();
        }

        // Assert: 指定の有無で試行回数、relay、エラーが変わらない
        expect(outcomes[0]).toEqual({
          requests: ["tcp", "tcp", "tls", "tls"],
          relays: 2,
          errors: [[701, "TCP connect failed"]],
        });
        expect(outcomes[1]).toEqual(outcomes[0]);
        expect(outcomes[2]).toEqual(outcomes[0]);
      } finally {
        await server.close();
      }
    });
  });

  describe.each([
    { phase: "waiting for the delay", delayMs: 400, connections: 0 },
    { phase: "UDP and TCP running", delayMs: 20, connections: 1 },
  ])("ended while $phase", ({ delayMs, connections }) => {
    test("close() releases every socket and timer and reports nothing", async () => {
      // Arrange: 前の試験の socket が閉じ終わってから、UDP も TCP も応答しない server へ gathering を始める
      await waitUntil(
        () =>
          activeResourceCount("UDPWrap") === 0 &&
          activeResourceCount("TCPSocketWrap") === 0,
      );
      const gate = await createTurnGate({ udp: SILENT, tcp: SILENT });
      // server 側の UDP socket は 2 つ (gate と、その先の TURN server)
      const socketsBefore = 2;
      await waitUntil(() => activeResourceCount("UDPWrap") === socketsBefore);
      const timersBefore = activeResourceCount("Timeout");
      const processErrors = watchProcessErrors();
      const { connection, errors, relays } = createFallbackAgent(
        [gate],
        delayMs,
      );
      try {
        const gathering = connection.gatherCandidates();
        await delay(150);
        expect(gate.datagrams.length).toBeGreaterThan(0);
        expect(gate.openTcp.size).toBe(connections);

        // Act: agent を閉じる
        await connection.close();
        await gathering;
        await processErrors.flush(50);

        // Assert: socket も timer も残らず、通知もない
        expect(gate.openTcp.size).toBe(0);
        expect(activeResourceCount("UDPWrap")).toBe(socketsBefore);
        expect(activeResourceCount("TCPSocketWrap")).toBe(0);
        expect(activeResourceCount("Timeout")).toBeLessThanOrEqual(
          timersBefore,
        );
        await delay(delayMs);
        expect(gate.tcpConnections).toHaveLength(connections);
        expect(errors).toEqual([]);
        expect(relays).toEqual([]);
        expect(processErrors.errors).toEqual([]);
      } finally {
        processErrors.dispose();
        await connection.close();
        await gate.close();
      }
    });

    test("an ICE restart stops both attempts at once and the next generation completes", async () => {
      // Arrange: 応答しない server へ gathering 中の agent と、restart 後に使う server
      const gate = await createTurnGate({ udp: SILENT, tcp: SILENT });
      const next = await createTurnGate({ udp: SILENT, tcp: PASS });
      const { connection, errors, relays } = createFallbackAgent(
        [gate],
        delayMs,
      );
      try {
        const replaced = connection.gatherCandidates();
        await delay(150);
        expect(gate.openTcp.size).toBe(connections);

        // Act: ICE restart する
        connection.setIceServers({ turnServers: [gateEntry(next)] });
        const restartedAt = Date.now();
        await connection.restart();
        await replaced;

        // Assert: 旧世代の gathering は UDP の失敗を待たずに終わり、TCP の接続も閉じる
        expect(Date.now() - restartedAt).toBeLessThan(UDP_FAILURE_MS / 2);
        await waitUntil(() => gate.openTcp.size === 0, 1_000);
        const sent = gate.datagrams.length;

        // Act: 新世代の gathering を完了させ、旧世代の再送と遅延の時刻が過ぎるまで待つ
        await connection.gatherCandidates();
        await delay(900);

        // Assert: 旧世代は何も送らず、新世代だけが relay を 1 件持つ
        expect(gate.datagrams).toHaveLength(sent);
        expect(gate.tcpConnections).toHaveLength(connections);
        // Assert: 新世代の UDP は無応答のまま続いているので end-of-candidates はまだ来ない
        expect(connection.localCandidatesEnd).toBe(false);
        expect(turnAllocations(connection)).toHaveLength(1);
        expect(relays.map(({ generation }) => generation)).toEqual([
          connection.generation,
        ]);
        expect(errors).toEqual([]);
      } finally {
        await connection.close();
        await gate.close();
        await next.close();
      }
    });
  });
});

/** Bind a UDP socket to `port` of `host`'s family, then close it; its port. */
async function bindAndRelease(host: string, port: number) {
  const socket = dgram.createSocket({
    type: host.includes(":") ? "udp6" : "udp4",
    reuseAddr: false,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, resolve);
  });
  const bound = socket.address().port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return bound;
}

const freeUdpPort = (host: string) => bindAndRelease(host, 0);
