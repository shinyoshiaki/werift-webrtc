import { setTimeout as delay } from "node:timers/promises";
import type { MockInstance } from "vitest";
import { Candidate } from "../../src/candidate";
import type { Connection } from "../../src/ice";
import { TurnProtocol } from "../../src/turn/protocol";
import {
  activeResourceCount,
  createCountingTurnServer,
  freePortRange,
  getLocalTurnClientTlsOptions,
  localRelayCandidates,
  provisionalPairs,
  stageProvisionalWithKeptRelay,
  turnAllocations,
  waitUntil,
  watchProcessErrors,
} from "../utils";
import {
  bothSelected,
  createConnectedOverTcp,
  createFallbackAgent,
  createTurnGate,
  type GateUdp,
  gateEntry,
  relayOver,
  selectedRelayTransport,
} from "./turnTcpFallbackUtils";

const PASS = { mode: "pass" } as const;
const SILENT = { mode: "silent" } as const;
const FORBIDDEN = { mode: "reject", code: 403, reason: "Forbidden" } as const;

/** Send numbered messages from `from` to `to` until `stop()`; what arrived. */
function streamNumbers(from: Connection, to: Connection) {
  const sent: string[] = [];
  const received: string[] = [];
  const { unSubscribe } = to.onData.subscribe((data) => {
    received.push(data.toString());
  });
  const send = () => {
    const text = `n${sent.length}`;
    sent.push(text);
    void from.send(Buffer.from(text));
  };
  const timer = setInterval(send, 10);
  return {
    sent,
    received,
    async stop() {
      clearInterval(timer);
      await waitUntil(() => received.length >= sent.length, 1_000).catch(
        () => {},
      );
      unSubscribe();
    },
  };
}

/**
 * `IceOptions.turnTcpFallbackDelayMs`: an agent that got its relay over TCP
 * first keeps the UDP allocation running and moves to it.
 */
describe("TURN over TCP first, then over UDP", () => {
  describe("moving the selected pair", () => {
    test.each([
      { role: "controlling", iceControlling: true, renomination: false },
      { role: "controlled", iceControlling: false, renomination: false },
      {
        role: "controlling, renomination",
        iceControlling: true,
        renomination: true,
      },
    ])(
      "$role: UDP that succeeds after the connection becomes the selected path without data loss",
      async ({ iceControlling, renomination }) => {
        // Arrange: UDP が無応答のまま TCP の relay で接続し、両方向にデータを流し続ける
        const { connection, peer, gate, reached, errors, close } =
          await createConnectedOverTcp({
            iceControlling,
            agent: { renomination },
            peer: { renomination },
          });
        const flows = [
          streamNumbers(connection, peer),
          streamNumbers(peer, connection),
        ];
        try {
          expect(bothSelected(connection, peer, "tcp")).toBe(true);
          expect(connection.localCandidatesEnd).toBe(false);
          await delay(100);

          // Act: UDP を通し、続いていた Allocate を成功させる
          gate.setUdp(PASS);
          await waitUntil(() => bothSelected(connection, peer, "udp"), 5_000);
          await delay(100);

          // Assert: 両端の選択が UDP 中継のペアで一致し、TCP の allocation も残る
          expect(bothSelected(connection, peer, "udp")).toBe(true);
          expect(turnAllocations(connection)).toHaveLength(2);
          expect(gate.allocations()).toBe(2);
          expect(connection.localCandidatesEnd).toBe(true);
          expect(reached).toHaveLength(1);
          expect(errors).toEqual([]);
          // Assert: 切り替えの前後に送ったデータがすべて届く
          for (const flow of flows) {
            await flow.stop();
            expect(flow.sent.length).toBeGreaterThan(10);
            expect(new Set(flow.received)).toEqual(new Set(flow.sent));
          }
        } finally {
          for (const flow of flows) await flow.stop();
          await close();
        }
      },
      20_000,
    );

    test("the UDP path is cut after the move: the TCP allocation takes over", async () => {
      // Arrange: TCP で接続した後、UDP 中継へ移った 2 端末
      const { connection, peer, gate, close } = await createConnectedOverTcp();
      try {
        gate.setUdp(PASS);
        await waitUntil(() => bothSelected(connection, peer, "udp"), 5_000);
        await waitUntil(
          () =>
            connection.checkList.find(
              (pair) => pair.localCandidate === relayOver(connection, "tcp"),
            )?.nominated === true,
          2_000,
        );

        // Act: UDP の経路だけを両方向とも遮断する
        gate.setUdp(SILENT);
        await waitUntil(() => bothSelected(connection, peer, "tcp"), 20_000);

        // Assert: ICE restart なしで予備の TCP へ戻り、データが両方向に届く
        const flows = [
          streamNumbers(connection, peer),
          streamNumbers(peer, connection),
        ];
        await delay(100);
        for (const flow of flows) {
          await flow.stop();
          expect(flow.received).toEqual(flow.sent);
        }
        expect(gate.tcpConnections).toHaveLength(1);
      } finally {
        await close();
      }
    }, 40_000);

    test("an ICE-lite peer: connects, and the later UDP candidate breaks nothing", async () => {
      // Arrange: ICE-lite の相手と TCP の relay で接続する
      const { connection, peer, gate, errors, close } =
        await createConnectedOverTcp({ peer: { iceLite: true } });
      try {
        expect(selectedRelayTransport(connection)).toBe("tcp");
        const { state } = connection;

        // Act: UDP の Allocate を成功させ、check が落ち着くまで待つ
        gate.setUdp(PASS);
        await waitUntil(() => connection.localCandidatesEnd, 5_000);
        await delay(500);

        // Assert: 候補は 2 つになるが選択は TCP のまま、接続とデータは続く
        expect(localRelayCandidates(connection)).toHaveLength(2);
        expect(selectedRelayTransport(connection)).toBe("tcp");
        expect(connection.state).toBe(state);
        const flows = [
          streamNumbers(connection, peer),
          streamNumbers(peer, connection),
        ];
        await delay(100);
        for (const flow of flows) {
          await flow.stop();
          expect(flow.received).toEqual(flow.sent);
        }
        expect(errors).toEqual([]);
      } finally {
        await close();
      }
    }, 20_000);

    test.each([
      { role: "controlling", iceControlling: true },
      { role: "controlled", iceControlling: false },
    ])(
      "$role, a peer without trickle ICE: it learns the UDP relay from its checks and both move",
      async ({ iceControlling }) => {
        // Arrange: 相手には TCP の relay と end-of-candidates だけを伝えて接続する
        const { connection, peer, gate, signalled, close } =
          await createConnectedOverTcp({ iceControlling, trickle: false });
        try {
          expect(signalled).toBe(1);
          expect(bothSelected(connection, peer, "tcp")).toBe(true);

          // Act: UDP の Allocate を成功させる (候補は相手へ伝えない)
          gate.setUdp(PASS);
          await waitUntil(() => bothSelected(connection, peer, "udp"), 5_000);

          // Assert: 相手は UDP の relay を peer-reflexive として知り、両端が移る
          expect(peer.nominated?.remoteCandidate.type).toBe("prflx");
        } finally {
          await close();
        }
      },
      20_000,
    );
  });

  describe.concurrent("ending the gathering", () => {
    test("UDP unanswered: gathering returns with TCP, end-of-candidates follows the UDP failure once", async () => {
      // Arrange: UDP は無応答、TCP は使える TURN server
      const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
      const { connection, relays, reached, errors } = createFallbackAgent(
        [gate],
        200,
      );
      const endLocalCandidates = vi.spyOn(
        connection as unknown as { endLocalCandidates: () => void },
        "endLocalCandidates",
      );
      try {
        // Act: gathering が返るまで待つ
        const startedAt = Date.now();
        await connection.gatherCandidates();

        // Assert: TCP の relay だけで返り、end-of-candidates はまだ来ない
        expect(Date.now() - startedAt).toBeLessThan(3_000);
        expect(turnAllocations(connection)).toHaveLength(1);
        expect(connection.localCandidatesEnd).toBe(false);

        // Act: UDP の決着を待つ
        await connection.waitForLocalCandidatesEnd();

        // Assert: UDP の失敗後に 1 回だけ終わり、候補は増えずエラーも通知しない
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(6_000);
        expect(connection.localCandidatesEnd).toBe(true);
        expect(endLocalCandidates).toHaveBeenCalledTimes(1);
        expect(relays).toHaveLength(1);
        expect(reached).toHaveLength(1);
        expect(errors).toEqual([]);
      } finally {
        await connection.close();
        await gate.close();
      }
    }, 20_000);

    test.each<[string, GateUdp, number]>([
      ["succeeds", PASS, 2],
      ["is refused", FORBIDDEN, 1],
    ])(
      "UDP %s after TCP: no candidate comes after the end, nothing is reported",
      async (_, udp, count) => {
        // Arrange: TCP の relay で gathering が返った agent と、候補と終了の順序の記録
        const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
        const { connection, errors, reached } = createFallbackAgent([gate], 0);
        const order: string[] = [];
        connection.onIceCandidate.subscribe(() => {
          order.push(connection.localCandidatesEnd ? "late" : "candidate");
        });
        try {
          await connection.gatherCandidates();
          expect(connection.localCandidatesEnd).toBe(false);

          // Act: UDP を決着させる
          gate.setUdp(udp);
          await connection.waitForLocalCandidatesEnd();
          await delay(100);

          // Assert: 候補はすべて終了より前に出て、エラーは通知しない
          expect(connection.localCandidatesEnd).toBe(true);
          expect(order).toEqual(Array(count).fill("candidate"));
          expect(turnAllocations(connection)).toHaveLength(count);
          expect(reached).toHaveLength(1);
          expect(errors).toEqual([]);
        } finally {
          await connection.close();
          await gate.close();
        }
      },
      20_000,
    );

    test('nomination: "regular" keeps the first allocation only', async () => {
      // Arrange: 選択後に経路を替えない agent と、UDP が無応答の TURN server
      const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
      const { connection } = createFallbackAgent([gate], 0, {
        nomination: "regular",
      });
      try {
        // Act: gathering を完了させ、UDP を通しても続きがないことを見る
        await connection.gatherCandidates();
        expect(connection.localCandidatesEnd).toBe(true);
        const sent = gate.datagrams.length;
        gate.setUdp(PASS);
        await delay(900);

        // Assert: UDP は中止済みで、relay は TCP の 1 つだけ
        expect(gate.datagrams).toHaveLength(sent);
        expect(
          turnAllocations(connection).map(({ turn }) => turn.transport.type),
        ).toEqual(["tcp"]);
      } finally {
        await connection.close();
        await gate.close();
      }
    });
  });

  describe("close() and ICE restart", () => {
    let made: MockInstance<TurnProtocol["connectionMade"]>;
    beforeEach(() => {
      made = vi.spyOn(TurnProtocol.prototype, "connectionMade");
    });
    afterEach(() => {
      made.mockRestore();
    });

    test("close() while UDP goes on after TCP releases every socket and timer", async () => {
      // Arrange: 前の試験の socket が閉じてから、TCP を採用して UDP が続いている agent を作る
      await waitUntil(
        () =>
          activeResourceCount("UDPWrap") === 0 &&
          activeResourceCount("TCPSocketWrap") === 0,
      );
      const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
      await waitUntil(() => activeResourceCount("UDPWrap") === 2);
      const timersBefore = activeResourceCount("Timeout");
      const processErrors = watchProcessErrors();
      const { connection, relays, errors } = createFallbackAgent([gate], 0);
      try {
        await connection.gatherCandidates();
        expect(connection.localCandidatesEnd).toBe(false);
        const sent = gate.datagrams.length;

        // Act: agent を閉じ、UDP が通るようにする
        await connection.close();
        gate.setUdp(PASS);
        await processErrors.flush(50);

        // Assert: socket も timer も allocation も残らず、UDP の候補も出ない
        await waitUntil(() => gate.openTcp.size === 0, 1_000);
        await waitUntil(() => activeResourceCount("TCPSocketWrap") === 0);
        expect(activeResourceCount("UDPWrap")).toBe(2);
        await waitUntil(
          () => activeResourceCount("Timeout") <= timersBefore,
          1_000,
        );
        await delay(900);
        expect(gate.datagrams).toHaveLength(sent);
        expect(gate.allocations()).toBe(0);
        expect(relays).toHaveLength(1);
        expect(errors).toEqual([]);
        expect(processErrors.errors).toEqual([]);
      } finally {
        processErrors.dispose();
        await connection.close();
        await gate.close();
      }
    });

    test.each([
      { name: "without portRange", fixedPort: false },
      { name: "with a portRange of one port", fixedPort: true },
    ])(
      "a restart while UDP goes on after TCP ($name): the old generation adds nothing, the next one completes",
      async ({ fixedPort }) => {
        // Arrange: TCP を採用して UDP が続いている agent と、restart 後に使う正常な server
        const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
        const next = await createTurnGate({ udp: PASS, tcp: PASS });
        const portRange = await freePortRange(1);
        const { connection, relays, errors } = createFallbackAgent([gate], 0, {
          ...(fixedPort ? { portRange } : {}),
        });
        try {
          await connection.gatherCandidates();
          expect(connection.localCandidatesEnd).toBe(false);
          connection.setIceServers({ turnServers: [gateEntry(next)] });
          // 次の世代は UDP だけで決着させる
          connection.options.turnTcpFallbackDelayMs = 2_000;

          // Act: ICE restart し、旧 server の UDP が通るようにして新世代の gathering を待つ
          await connection.restart();
          const sent = gate.datagrams.length;
          gate.setUdp(PASS);
          await connection.gatherCandidates();
          await delay(900);

          // Assert: 旧世代の UDP は止まり、TCP の allocation は解放される
          expect(gate.datagrams).toHaveLength(sent);
          await waitUntil(() => gate.allocations() === 0, 1_000);
          expect(gate.openTcp.size).toBe(0);
          // Assert: 新世代は自分の UDP の relay だけを持つ
          expect(connection.localCandidatesEnd).toBe(true);
          expect(
            turnAllocations(connection).map(({ turn }) => [
              turn.server[1],
              turn.transport.type,
            ]),
          ).toEqual([[next.address[1], "udp"]]);
          expect(relays.map(({ generation }) => generation)).toEqual([
            0,
            connection.generation,
          ]);
          expect(errors).toEqual([]);
        } finally {
          await connection.close();
          await gate.close();
          await next.close();
        }
      },
      20_000,
    );

    test.each(["restart", "close"] as const)(
      "%s right when the UDP allocation completes leaks no allocation",
      async (action) => {
        const processErrors = watchProcessErrors();
        try {
          // 完了から採用までの隙間を、microtask 1 つずつずらして調べる
          for (let microtasks = 0; microtasks < 16; microtasks++) {
            // Arrange: TCP を採用し、次に完了する Allocate (UDP) を観測できる agent
            const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
            const { connection } = createFallbackAgent([gate], 0);
            await connection.gatherCandidates();
            const [tcp] = turnAllocations(connection);
            const udpTurn = made.mock.contexts.findLast(
              (turn) => turn !== tcp.turn,
            ) as TurnProtocol;
            const completed = made.mock.results[
              made.mock.contexts.indexOf(udpTurn)
            ].value as Promise<void>;
            let ending: Promise<void> | undefined;
            const ended = completed.then(async () => {
              for (let i = 0; i < microtasks; i++) await undefined;
              // Act: UDP の完了直後に世代を終わらせる
              ending =
                action === "close" ? connection.close() : connection.restart();
            });

            gate.setUdp(PASS);
            await ended;
            await ending;
            // restart 後の gathering は server なしで行い、旧世代の分だけを見る
            if (action === "restart") {
              connection.setIceServers({ turnServers: [] });
              await connection.gatherCandidates();
            }

            // Assert: 旧世代の allocation は端末にも server にも残らない
            await waitUntil(() => gate.allocations() === 0, 2_000);
            expect(udpTurn.transport.closed).toBe(true);
            expect(turnAllocations(connection)).toEqual([]);
            expect(localRelayCandidates(connection)).toEqual([]);
            await connection.close();
            await gate.close();
          }
          expect(processErrors.errors).toEqual([]);
        } finally {
          processErrors.dispose();
        }
      },
      30_000,
    );

    test.each(["restart", "close"] as const)(
      "%s with both allocations releases both on the server",
      async (action) => {
        // Arrange: TCP と UDP の allocation を持つ agent
        const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
        const { connection } = createFallbackAgent([gate], 0);
        try {
          await connection.gatherCandidates();
          gate.setUdp(PASS);
          await connection.waitForLocalCandidatesEnd();
          const previous = turnAllocations(connection);
          expect(previous).toHaveLength(2);
          expect(gate.allocations()).toBe(2);

          // Act: ICE restart して集め直す、または閉じる
          if (action === "close") await connection.close();
          else {
            connection.options.turnTcpFallbackDelayMs = 2_000;
            await connection.restart();
            await connection.gatherCandidates();
          }

          // Assert: 旧 allocation は 2 つとも解放され、新世代の分だけが残る
          const kept = action === "close" ? 0 : 1;
          await waitUntil(() => gate.allocations() === kept, 1_000);
          await waitUntil(() => gate.openTcp.size === 0, 1_000);
          const now = turnAllocations(connection);
          expect(now).toHaveLength(kept);
          for (const protocol of previous) {
            expect(now).not.toContain(protocol);
            expect(protocol.turn.transport.closed).toBe(true);
          }
        } finally {
          await connection.close();
          await gate.close();
        }
      },
      20_000,
    );

    test.each([
      { name: "still configured", removed: false, pairs: ["tcp", "udp"] },
      { name: "removed", removed: true, pairs: [] },
    ])(
      "a staged generation whose UDP server is $name treats both allocations alike",
      async ({ removed, pairs }) => {
        // Arrange: TCP と UDP の allocation を持つ agent
        const gate = await createTurnGate({ udp: SILENT, tcp: PASS });
        const { connection } = createFallbackAgent([gate], 0);
        try {
          await connection.gatherCandidates();
          gate.setUdp(PASS);
          await connection.waitForLocalCandidatesEnd();
          expect(turnAllocations(connection)).toHaveLength(2);

          // Act: pranswer の restart として次の世代を用意する
          await stageProvisionalWithKeptRelay(connection, {
            ...connection.options,
            turnServers: removed ? [] : [gateEntry(gate)],
          });

          // Assert: 設定が残っていれば両方を使い、消えていればどちらも使わない
          expect(
            provisionalPairs(connection)
              .map(
                ({ protocol }) =>
                  turnAllocations(connection).find((own) => own === protocol)
                    ?.turn.transport.type,
              )
              .sort(),
          ).toEqual(pairs);
        } finally {
          await connection.close();
          await gate.close();
        }
      },
      20_000,
    );
  });

  test.each([false, undefined] as const)(
    "explicit udp / tcp / tls entries (fallback delay %s): UDP ranks above TCP above TLS, each with its own foundation",
    async (delayMs) => {
      // Arrange: 同じ server を udp / tcp / tls で設定した agent
      const server = await createCountingTurnServer("127.0.0.1", { tls: true });
      const { connection } = createFallbackAgent([], delayMs, {
        turnServers: [
          gateEntry({ address: server.tlsAddress! }, "tls"),
          gateEntry({ address: server.address! }, "tcp"),
          gateEntry({ address: server.address! }),
        ],
        turnTlsOptions: getLocalTurnClientTlsOptions(),
      });
      try {
        // Act: gathering を完了させる
        await connection.gatherCandidates();

        // Assert: 優先度は UDP > TCP > TLS で、UDP の値は relay の最大値のまま
        const byPriority = turnAllocations(connection).sort(
          (a, b) => b.localCandidate.priority - a.localCandidate.priority,
        );
        expect(byPriority.map(({ turn }) => turn.transport.type)).toEqual([
          "udp",
          "tcp",
          "tls",
        ]);
        const candidates = byPriority.map((own) => own.localCandidate);
        expect(candidates[0].priority).toBe(2 ** 24 - 1);
        expect(new Set(candidates.map(({ priority }) => priority)).size).toBe(
          3,
        );
        expect(
          new Set(candidates.map(({ foundation }) => foundation)).size,
        ).toBe(3);
        // Assert: 候補の transport は中継先への方式なので "udp" のまま、SDP でも往復できる
        for (const candidate of candidates) {
          expect(candidate.transport).toBe("udp");
          expect(candidate.priority).toBeGreaterThan(0);
          expect(Candidate.fromSdp(candidate.toSdp()).priority).toBe(
            candidate.priority,
          );
        }
      } finally {
        await connection.close();
        await server.close();
      }
    },
  );
});
