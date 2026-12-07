import { describe, expect, test, vi } from "vitest";

import type { PeerConfig, RTCPeerConnection } from "../../src";
import { createPathLossPeers, firstIceTransport } from "../utils";

/**
 * Acceptance test of ticket 6bbd76d2: with regular nomination, an ICE-lite
 * peer (an SFU) or an ICE-TCP selected pair, a network path lost without
 * `close()` makes `iceConnectionState` / `connectionState` `disconnected`
 * within seconds and `connected` again when the path comes back (before: they
 * stayed `connected` for about 30 s and went straight to `failed`), while a
 * silent but healthy connection stays `connected` (no receive-inactivity
 * heuristic). Real sockets on loopback; `network.path.cut` drops every STUN
 * request and datagram of both peers.
 */
const MODES: {
  mode: string;
  config: Partial<PeerConfig>;
  calleeConfig?: Partial<PeerConfig>;
  tcp?: boolean;
}[] = [
  { mode: "regular nomination", config: { iceNomination: "regular" } },
  { mode: "ICE-lite peer", config: {}, calleeConfig: { iceLite: true } },
  {
    mode: "ICE-TCP selected pair",
    config: { iceUseTcp: true, iceUseIpv6: false },
    tcp: true,
  },
];

/** Assert: a message on a new DataChannel from `from` reaches `to`. */
const expectDataFlows = async (
  from: RTCPeerConnection,
  to: RTCPeerConnection,
) => {
  const received = new Promise<string>((resolve) =>
    to.onDataChannel.subscribe((channel) =>
      channel.onMessage.subscribe((data) => resolve(data.toString())),
    ),
  );
  const channel = from.createDataChannel("after-recovery");
  channel.stateChanged.subscribe((state) => {
    if (state === "open") channel.send("hello");
  });
  await expect(
    Promise.race([
      received,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("no message")), 5000),
      ),
    ]),
  ).resolves.toBe("hello");
};

describe("acceptance: a lost network path is disconnected within seconds in every ICE mode", () => {
  test.concurrent.each(MODES)(
    "($mode) 7章・D4: close() なしで経路が切れると 10 s 以内に disconnected になり、経路が戻ると connected に戻ってデータが届く",
    async ({ config, calleeConfig, tcp }) => {
      const { caller, callee, events, network, close } =
        await createPathLossPeers(config, { calleeConfig, tcp });

      try {
        // Assert: 前提として、接続済みで状態変化はまだない。
        expect(caller.connectionState).toBe("connected");
        expect(events.connection).toEqual([]);

        // Act: close() を呼ばずに経路を切る (STUN もデータもすべて落ちる)。
        network.path.cut = true;
        const cutAt = Date.now();

        // Assert: 30 s connected のままではなく、10 s 以内に iceConnectionState / connectionState が disconnected になる。
        await vi.waitFor(
          () => expect(caller.connectionState).toBe("disconnected"),
          { timeout: 12_000, interval: 100 },
        );
        expect(caller.iceConnectionState).toBe("disconnected");
        expect(events.connection[0].at - cutAt).toBeLessThanOrEqual(10_000);

        // Act: 経路を戻す。
        network.path.cut = false;

        // Assert: 次の consent 応答で connected に戻り (failed を経ない)、データが届く。
        await vi.waitFor(
          () => expect(caller.connectionState).toBe("connected"),
          { timeout: 5000, interval: 100 },
        );
        expect(events.connection.map(({ state }) => state)).toEqual([
          "disconnected",
          "connected",
        ]);
        await expectDataFlows(caller, callee);
      } finally {
        await close();
      }
    },
    40_000,
  );

  test.concurrent("(regular nomination) 1章・7章: データもメディアも流れない健全な接続は、受信無通信 7 s を越えても connected のまま", async () => {
    const { caller, events, close } = await createPathLossPeers({
      iceNomination: "regular",
    });

    try {
      // Act: 経路は切らず、何も送らずに 12 s 待つ (下流の受信無通信の判定 7 s より長く、consent check が 2 回以上届く)。
      const selected = () => firstIceTransport(caller).connection.nominated!;
      const consentBefore = selected().responsesReceived;
      await new Promise((resolve) => setTimeout(resolve, 12_000));

      // Assert: consent の応答は返り続け、状態は connected のままでイベントもない。
      expect(selected().responsesReceived).toBeGreaterThan(consentBefore);
      expect(caller.connectionState).toBe("connected");
      expect(events.connection).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);
});
