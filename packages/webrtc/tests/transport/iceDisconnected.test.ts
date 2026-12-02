import { type PeerConfig, RTCPeerConnection } from "../../src";
import {
  connectPeerConnections,
  connectPeerConnectionsOverTcp,
  cutNetworkPath,
  firstIceTransport,
  waitUntil,
} from "../utils";

/**
 * A network path lost without `close()` (ticket 6bbd76d2): real sockets on
 * loopback, the path cut by dropping every STUN request and datagram. The
 * agents tell it as `disconnected` within seconds (not only at the 30 s
 * consent expiry), come back to `connected` when the path does, and fail
 * 30 s after the last consent response, in the default configuration and in
 * the ones failover does not apply to (regular nomination).
 */
const CONFIGS: {
  name: string;
  /** The caller's (the agent that is watched) configuration. */
  config: Partial<PeerConfig>;
  /** The callee's configuration (default: the caller's). */
  calleeConfig?: Partial<PeerConfig>;
  /** Only ICE-TCP candidates are exchanged. */
  tcp?: boolean;
}[] = [
  { name: "default (semi-aggressive nomination)", config: {} },
  { name: "regular nomination", config: { iceNomination: "regular" } },
  {
    name: "ICE-lite peer (default nomination)",
    config: {},
    calleeConfig: { iceLite: true },
  },
  {
    name: "ICE-lite peer (regular nomination)",
    config: { iceNomination: "regular" },
    calleeConfig: { iceLite: true },
  },
  {
    name: "ICE-TCP selected pair",
    config: { iceUseTcp: true, iceUseIpv6: false },
    tcp: true,
  },
];

/** Arrange: two connected peers (DataChannel only) that record their states from now on. */
const createConnectedPeers = async (
  config: Partial<PeerConfig>,
  { calleeConfig = config, tcp = false } = {},
) => {
  const caller = new RTCPeerConnection({ iceServers: [], ...config });
  const callee = new RTCPeerConnection({ iceServers: [], ...calleeConfig });
  if (tcp) await connectPeerConnectionsOverTcp(caller, callee);
  else await connectPeerConnections(caller, callee);
  // Arrange の前提: 相手が ICE-lite / selected pair が ICE-TCP であること。
  const calleeIce = firstIceTransport(callee).connection;
  expect(calleeIce.iceLite).toBe(calleeConfig.iceLite === true);
  expect(
    firstIceTransport(caller).connection.nominated?.remoteCandidate.transport,
  ).toBe(tcp ? "tcp" : "udp");
  const events = {
    ice: [] as { state: string; at: number }[],
    connection: [] as { state: string; at: number }[],
    transport: [] as { state: string; at: number }[],
  };
  caller.iceConnectionStateChange.subscribe((state) =>
    events.ice.push({ state, at: Date.now() }),
  );
  caller.connectionStateChange.subscribe((state) =>
    events.connection.push({ state, at: Date.now() }),
  );
  firstIceTransport(caller).ice.onStateChange.subscribe((state) =>
    events.transport.push({ state, at: Date.now() }),
  );
  const network = cutNetworkPath(caller, callee);
  return {
    caller,
    callee,
    events,
    network,
    close: async () => {
      network.restore();
      await Promise.all([caller.close(), callee.close()]);
    },
  };
};

const statesOf = (events: { state: string }[]) =>
  events.map(({ state }) => state);

describe("a network path lost without close()", () => {
  test.concurrent.each(CONFIGS)(
    "$name: disconnected within 10 s, connected again when the path comes back (each event once)",
    async ({ config, calleeConfig, tcp }) => {
      const peers = await createConnectedPeers(config, { calleeConfig, tcp });
      const { caller, events, network } = peers;

      try {
        // Act: close() せずに経路を切り、disconnected まで待つ。
        network.path.cut = true;
        const cutAt = Date.now();
        await waitUntil(
          () => caller.connectionState === "disconnected",
          "the caller did not become disconnected",
          15_000,
        );

        // Assert: 10 s 以内に RTCIceTransport.state / iceConnectionState / connectionState が disconnected になる。
        expect(firstIceTransport(caller).ice.state).toBe("disconnected");
        expect(caller.iceConnectionState).toBe("disconnected");
        expect(events.connection[0].at - cutAt).toBeLessThanOrEqual(10_000);

        // Act: 経路を戻し、connected に戻るまで待つ。
        network.path.cut = false;
        await waitUntil(
          () => caller.connectionState === "connected",
          "the caller did not recover",
          5_000,
        );

        // Assert: 各イベントは disconnected → connected の 1 回ずつ。
        expect(statesOf(events.transport)).toEqual([
          "disconnected",
          "connected",
        ]);
        expect(statesOf(events.ice)).toEqual(["disconnected", "connected"]);
        expect(statesOf(events.connection)).toEqual([
          "disconnected",
          "connected",
        ]);
      } finally {
        await peers.close();
      }
    },
    40_000,
  );

  test.concurrent.each(CONFIGS)(
    "$name: a sustained loss is disconnected within 10 s and failed about 30 s after the cut",
    async ({ config, calleeConfig, tcp }) => {
      const peers = await createConnectedPeers(config, { calleeConfig, tcp });
      const { caller, events, network } = peers;

      try {
        // Act: close() せずに経路を切ったまま、failed まで待つ。
        network.path.cut = true;
        const cutAt = Date.now();
        await waitUntil(
          () => caller.connectionState === "failed",
          "the caller did not fail",
          40_000,
        );

        // Assert: disconnected を経て failed になる。disconnected は 10 s 以内、failed は最後の応答から 30 s (経路断から 25〜31 s)。
        expect(statesOf(events.ice)).toEqual(["disconnected", "failed"]);
        expect(statesOf(events.connection)).toEqual(["disconnected", "failed"]);
        expect(events.connection[0].at - cutAt).toBeLessThanOrEqual(10_000);
        const failedAfter = events.connection[1].at - cutAt;
        expect(failedAfter).toBeGreaterThanOrEqual(25_000);
        expect(failedAfter).toBeLessThanOrEqual(31_000);
      } finally {
        await peers.close();
      }
    },
    60_000,
  );

  test("a silent but healthy connection (no data for 12 s) stays connected", async () => {
    const peers = await createConnectedPeers({});
    const { caller, events } = peers;

    try {
      // Act: データもメディアも送らずに 12 s 待つ (経路は切らない)。
      await new Promise((resolve) => setTimeout(resolve, 12_000));

      // Assert: 状態は connected のまま、イベントもない。
      expect(caller.connectionState).toBe("connected");
      expect(events.ice).toEqual([]);
      expect(events.connection).toEqual([]);
    } finally {
      await peers.close();
    }
  }, 30_000);
});
