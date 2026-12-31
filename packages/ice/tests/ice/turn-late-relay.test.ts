import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { candidatePriority } from "../../src/candidate";
import {
  createTestConnection,
  exchangeIceCredentials,
  forwardLocalCandidates,
  waitUntil,
} from "../utils";
import {
  createLateRelayNetwork,
  describeSelection,
  type LateRelayNetwork,
  type LateRelayScene,
} from "./lateRelayUtils";
import {
  addUnreachableHosts,
  bothSelected,
  createFallbackAgent,
  createTurnGate,
} from "./turnTcpFallbackUtils";

vi.mock(
  "node:timers/promises",
  () =>
    // hoist-imports-allow: mock factory lazy-loads the timer replacement
    import("./virtualTimersPromises"),
);

/**
 * A TURN/UDP relay that comes after the connection over TURN/TCP, when the
 * peer signalled candidates nothing answers from. A TURN server admits only
 * the IP addresses the agent sent to, so the agent has to check the peer's
 * reachable address before the peer's own checks pass the relay.
 */
const ROLES = [
  { role: "controlling", agentControlling: true },
  { role: "controlled", agentControlling: false },
];
/** Time for both agents to move, with every unreachable candidate known. */
const MOVE_LIMIT_MS = 1_500;

describe("late UDP relay on a virtual TURN server", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Both agents connected over TCP; `unreachable` candidates known before. */
  const connectOverTcp = async (
    scene: LateRelayScene,
    { unreachable = 0, tellRelay = true, tellPeerAddress = true } = {},
  ) => {
    const h = createLateRelayNetwork(scene);
    const relay = h.allocate("tcp");
    if (tellRelay) await h.tellPeer(relay);
    for (let i = 0; i < unreachable; i++) await h.tellAgentUnreachable(i);
    if (tellPeerAddress) await h.tellAgentPeer();
    h.connect();
    await h.advance(5_000, h.bothSelected);
    expect(h.samePath(), describeSelection(h)).toBe(true);
    return h;
  };
  /** The addresses the agent checked over `transport`. */
  const checkedOver = (h: LateRelayNetwork, transport: "udp" | "tcp") =>
    h.agentChecks
      .filter(({ over }) => over === transport)
      .map(({ to }) => to[0]);

  test.each(
    ROLES.flatMap((row) => [0, 1, 2, 3, 4].map((dead) => ({ ...row, dead }))),
  )(
    "$role, $dead unreachable host candidates of the peer: both agents move to the UDP relay",
    async ({ agentControlling, dead }) => {
      // Arrange: 相手の到達できない host 候補を先に知り、TCP の relay で接続している
      const h = await connectOverTcp(
        { agentControlling },
        { unreachable: dead },
      );
      try {
        // Act: UDP の relay が後から加わり、相手にも知らせる
        await h.tellPeer(h.allocate("udp"));
        const moved = await h.advance(MOVE_LIMIT_MS, h.bothOverUdp);

        // Assert: 候補の数によらず両端が UDP の relay へ移り、データが両方向に届く
        expect(moved, describeSelection(h)).toBe(true);
        expect(await h.exchange("after")).toBe(true);
      } finally {
        await h.close();
      }
    },
  );

  test.each(ROLES)(
    "$role, unreachable host candidates that come after the UDP relay: both agents move to the UDP relay",
    async ({ agentControlling }) => {
      // Arrange: 相手の候補を 1 つも知らされず、相手の check だけで TCP の relay に接続している。relay の permission は、同じ IP の別 port の候補への check で作られる
      const h = await connectOverTcp({
        agentControlling,
        peerKind: "otherPort",
      });
      try {
        // Act: UDP の relay の後に、到達できない候補 4 件が届く
        const relay = h.allocate("udp");
        await h.advance(10);
        for (let i = 0; i < 4; i++) await h.tellAgentUnreachable(i);
        await h.tellPeer(relay);
        const moved = await h.advance(MOVE_LIMIT_MS, h.bothOverUdp);

        // Assert: 両端が UDP の relay へ移る
        expect(moved, describeSelection(h)).toBe(true);
      } finally {
        await h.close();
      }
    },
  );

  test("controlling, an unreachable host candidate that comes just before the UDP relay: both agents move to the UDP relay", async () => {
    // Arrange: 相手の候補を先に知り、TCP の relay で接続している
    const h = await connectOverTcp({
      agentControlling: true,
      legMs: { udp: 100, tcp: 10 },
    });
    try {
      // Act: 優先度の高い到達できない候補が届き、その check の間隔を待つ間に UDP の relay が加わる。相手の候補とのペアはいったん予備になり、すぐ到達できない候補のペアに置き換わる
      await h.tellAgentUnreachable(0);
      await h.tellPeer(h.allocate("udp"));
      const moved = await h.advance(MOVE_LIMIT_MS, h.bothOverUdp);

      // Assert: 元のペアの確認が続き、両端が UDP の relay へ移る
      expect(moved, describeSelection(h)).toBe(true);
    } finally {
      await h.close();
    }
  });

  test("controlled, a peer that learns both relays only from checks ranks them by their PRIORITY and moves to the UDP relay", async () => {
    // Arrange: 相手はどの relay 候補も知らされず、check から TCP の relay を知って接続している
    const h = await connectOverTcp(
      { agentControlling: false },
      { tellRelay: false, unreachable: 3 },
    );
    try {
      // Act: UDP の relay が加わる (相手には知らせない)
      h.allocate("udp");
      const moved = await h.advance(MOVE_LIMIT_MS, h.bothOverUdp);

      // Assert: 相手は UDP の relay を上位と判断し、両端が移る
      expect(moved, describeSelection(h)).toBe(true);
    } finally {
      await h.close();
    }
  });

  test("the PRIORITY of a check is a peer-reflexive one with the local preference of its relay", async () => {
    // Arrange: UDP / TCP / TLS の relay を持つ agent
    const h = createLateRelayNetwork({ agentControlling: true });
    const relays = (["udp", "tcp", "tls"] as const).map((transport) => {
      const { localCandidate } = h.allocate(transport);
      return { transport, localCandidate };
    });
    try {
      // Act: 相手の候補を知り、各 relay から check を送る
      await h.tellAgentPeer();
      h.connect();
      await h.advance(500);

      // Assert: PRIORITY は prflx の type preference と、候補の local preference から成る
      for (const { transport, localCandidate } of relays) {
        const check = h.agentChecks.find(({ over }) => over === transport);
        expect(check?.message.getAttributeValue("PRIORITY")).toBe(
          candidatePriority("prflx", (localCandidate.priority >>> 8) & 0xffff),
        );
      }
    } finally {
      await h.close();
    }
  });

  test("controlled: a relay that ranks below the selection gets no check but the backup's", async () => {
    // Arrange: UDP の relay で接続し、到達できない候補を 3 件知っている
    const h = createLateRelayNetwork({ agentControlling: false });
    await h.tellPeer(h.allocate("udp"));
    for (let i = 0; i < 3; i++) await h.tellAgentUnreachable(i);
    await h.tellAgentPeer();
    h.connect();
    await h.advance(5_000, h.bothOverUdp);
    try {
      // Act: 下位の TCP の relay が後から加わる
      h.allocate("tcp");
      await h.advance(1_000);

      // Assert: 予備の確認が 1 つの宛先に送られるだけで、選択は変わらない
      expect(new Set(checkedOver(h, "tcp")).size).toBe(1);
      expect(h.bothOverUdp()).toBe(true);
    } finally {
      await h.close();
    }
  });

  test("controlled: close() ends the checks still waiting for their turn", async () => {
    // Arrange: 到達できない候補 4 件を知り、TCP の relay で接続している
    const h = await connectOverTcp(
      { agentControlling: false },
      { unreachable: 4 },
    );

    // Act: UDP の relay が加わった直後に閉じる
    h.allocate("udp");
    await h.advance(10);
    const before = checkedOver(h, "udp").length;
    await h.close();
    await h.advance(1_000);

    // Assert: 順番待ちだった check は送られない
    expect(before).toBeGreaterThan(0);
    expect(checkedOver(h, "udp").length).toBe(before);
  });
});

// 127.0.0.2 は Linux だけが追加設定なしで使える
describe.skipIf(process.platform !== "linux")(
  "late UDP relay on a real TURN server, the peer on another IP address",
  () => {
    test.each(ROLES)(
      "$role, 3 unreachable host candidates, the default fallback delay and a UDP round trip of 320 ms: both agents move to the UDP relay",
      async ({ agentControlling }) => {
        // Arrange: UDP の往復が 320 ms で、既定の 500 ms では TCP の relay が先に得られる。相手は TURN サーバーとも agent とも別の IP にいる
        const gate = await createTurnGate({
          udp: { mode: "pass", delayMs: 160 },
          tcp: { mode: "pass" },
        });
        const { connection } = createFallbackAgent(
          [gate],
          undefined,
          {},
          agentControlling,
        );
        const peer = createTestConnection(!agentControlling, {
          useIpv6: false,
          interfaceAddresses: { udp4: "127.0.0.2" },
        });
        try {
          await Promise.all([
            connection.gatherCandidates(),
            peer.gatherCandidates(),
          ]);
          exchangeIceCredentials(connection, peer);
          await addUnreachableHosts(connection, 3);
          forwardLocalCandidates(peer, connection);
          forwardLocalCandidates(connection, peer);

          // Act: 接続する
          await Promise.all([connection.connect(), peer.connect()]);

          // Assert: 数秒以内に両端が UDP の relay を使う
          await waitUntil(() => bothSelected(connection, peer, "udp"), 5_000);
        } finally {
          await Promise.all([connection.close(), peer.close()]);
          await gate.close();
        }
      },
      15_000,
    );
  },
);
