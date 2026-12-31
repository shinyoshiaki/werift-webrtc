import { describe, expect, test, vi } from "vitest";

import { createRelayAndHostPeers } from "./turnTcpFallbackUtils";

/**
 * Acceptance test of ticket b2466b88 (#986): with a single `turn:` (UDP) URL
 * on a network that drops UDP, a peer got its relay only after about 6.4 s.
 * Now it connects over TURN/TCP after 500 ms, moves to TURN/UDP without an
 * ICE restart once UDP works, and returns to TCP when UDP breaks again.
 * Real `RTCPeerConnection`s, sockets and TURN server; a gate in front of the
 * server only drops, passes or refuses UDP.
 */
describe("acceptance: a turn: URL connects early over TCP where UDP is blocked", () => {
  type Peers = Awaited<ReturnType<typeof createRelayAndHostPeers>>;
  /** 両方向にデータを送りながら、両端が `transport` の relay を使うまで待つ。 */
  const usesWithData = (peers: Peers, transport: "udp" | "tcp") =>
    vi.waitFor(
      () => {
        peers.exchange();
        expect(peers.bothUse(transport)).toBe(true);
      },
      { timeout: 10_000, interval: 50 },
    );
  /** 送ったデータが、両方向とも欠けず順番どおりに届くまで待つ。 */
  const deliversAll = ({ received, sent }: Peers) =>
    vi.waitFor(
      () => {
        expect(received.host).toEqual(sent.relay);
        expect(received.relay).toEqual(sent.host);
      },
      { timeout: 5_000 },
    );

  test.each([
    { mode: "既定、offer 側", scene: {}, unreachable: 0, delay: [450, 2_000] },
    {
      mode: "既定、answer 側、相手の届かない候補 3 件",
      scene: { relayAnswers: true },
      unreachable: 3,
      delay: [450, 2_000],
    },
    {
      mode: "0 を指定",
      scene: { config: { iceTurnTcpFallbackDelayMs: 0 } },
      unreachable: 0,
      delay: [-50, 450],
    },
  ])(
    "($mode) 1章・2.2・7.2: UDP が無応答でも TCP の relay ですぐ接続し、UDP が通ると両端が UDP へ移る",
    async ({ scene, unreachable, delay }) => {
      const peers = await createRelayAndHostPeers(scene);
      try {
        // Act: UDP が無応答のまま、offer / answer を交換する
        const { relayMs, sdp } = await peers.negotiate({ unreachable });

        // Assert: 指定の時間で TCP を始め、UDP の失敗 (約 6.4 秒) を待たずに relay 入りの SDP ができる
        expect(peers.tcpDelayMs()).toBeGreaterThanOrEqual(delay[0]);
        expect(peers.tcpDelayMs()).toBeLessThan(delay[1]);
        expect(relayMs).toBeLessThan(4_000);
        expect(sdp.match(/^a=candidate:.* typ relay/gm)).toHaveLength(1);

        // Assert: TCP の relay で接続し、データが流れる
        await usesWithData(peers, "tcp");

        // Act: UDP を通す
        peers.gate.setUdp({ mode: "pass" });

        // Assert: 再交渉 (ICE restart) をしないまま両端が UDP の relay へ移り、前後のデータがすべて届く
        await usesWithData(peers, "udp");
        await deliversAll(peers);
      } finally {
        await peers.close();
      }
    },
    30_000,
  );

  test("5章C: UDP へ移った後に UDP が切れると、残しておいた TCP の relay へ戻りデータが届く", async () => {
    const peers = await createRelayAndHostPeers();
    try {
      // Act: TCP で接続した後、UDP を通して UDP の relay へ移らせる
      await peers.negotiate();
      await usesWithData(peers, "tcp");
      peers.gate.setUdp({ mode: "pass" });
      await usesWithData(peers, "udp");

      // Act: UDP を両方向とも遮断する
      peers.gate.setUdp({ mode: "silent" });

      // Assert: 両端が TCP の relay へ戻り、遮断の前後のデータがすべて届く
      await usesWithData(peers, "tcp");
      await deliversAll(peers);
    } finally {
      await peers.close();
    }
  }, 30_000);

  test.each([
    { mode: "false", config: { iceTurnTcpFallbackDelayMs: false } as const },
    {
      mode: 'iceNomination: "regular"、指定なし',
      config: { iceNomination: "regular" } as const,
    },
  ])(
    "($mode) 2.1: 早期開始をせず、UDP が失敗してから TCP で接続する",
    async ({ config }) => {
      const peers = await createRelayAndHostPeers({ config });
      try {
        // Act: UDP が無応答のまま、既定の 500 ms を過ぎる再送 (5 回目は約 750 ms) まで待つ
        const negotiated = peers.negotiate();
        await vi.waitFor(
          () => expect(peers.gate.datagrams.length).toBeGreaterThanOrEqual(5),
          { timeout: 5_000 },
        );

        // Assert: TCP はまだ始まっていない
        expect(peers.tcpDelayMs()).toBeNaN();

        // Act: UDP の Allocate を失敗させる
        peers.gate.setUdp({ mode: "reject", code: 403, reason: "Forbidden" });
        await negotiated;

        // Assert: TCP の relay で接続し、データが両方向に届く
        await usesWithData(peers, "tcp");
        await deliversAll(peers);
      } finally {
        await peers.close();
      }
    },
    30_000,
  );
});
