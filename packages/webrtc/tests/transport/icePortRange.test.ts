import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { getHostAddresses } from "../../../ice/src/utils";
import {
  createSelectiveStunServer,
  findFreeUdpPortRange,
} from "../../../ice/tests/utils";
import { type PeerConfig, RTCPeerConnection } from "../../src";
import { awaitMessage, waitForConnectionState, waitUntil } from "../utils";

// 非 BUNDLE の 3 ICE transport (audio / video / DataChannel) が固定ポート範囲を分け合う (#940)。
const TRANSPORTS = 3;
const hosts = getHostAddresses(true, false);
const peers: RTCPeerConnection[] = [];
let stun: Awaited<ReturnType<typeof createSelectiveStunServer>>;

const createPeer = (config: Partial<PeerConfig>) => {
  const pc = new RTCPeerConnection({
    bundlePolicy: "disable",
    iceUseIpv6: false,
    iceServers: [{ urls: `stun:${stun.address[0]}:${stun.address[1]}` }],
    iceStunGatherTimeout: 2,
    ...config,
  });
  peers.push(pc);
  return pc;
};
const addAudioVideoData = (pc: RTCPeerConnection) => {
  pc.addTransceiver("audio");
  pc.addTransceiver("video");
  return pc.createDataChannel("rtt");
};
/** Every ICE transport of `pc` ended its candidates. */
const gatheredAll = (pc: RTCPeerConnection) =>
  waitUntil(
    () =>
      pc.iceTransports.every(({ connection }) => connection.localCandidatesEnd),
    "local candidates did not complete",
  );
/** The candidates of each ICE transport as `type base` (the base of a srflx is its related address). */
const candidatesByTransport = (pc: RTCPeerConnection) =>
  pc.iceTransports.map(({ localCandidates }) =>
    localCandidates.map(({ type, ip, relatedAddress }) =>
      type === "srflx" ? `srflx ${relatedAddress}` : `${type} ${ip}`,
    ),
  );
const expectedHosts = hosts.map((host) => `host ${host}`);

beforeEach(async (context) => {
  if (hosts.length === 0) context.skip();
  stun = await createSelectiveStunServer(hosts[0]);
});
afterEach(async () => {
  await Promise.all(peers.splice(0).map((pc) => pc.close()));
  await stun?.close();
});

describe("icePortRange without BUNDLE", () => {
  test.each([
    // 別アドレスに bind した socket は同じポート番号を使えるので、これが最小の範囲。
    { name: "one port per ICE transport", ports: TRANSPORTS },
    {
      name: "one port per host address and ICE transport",
      ports: Math.max(hosts.length, 1) * TRANSPORTS,
    },
  ])(
    "audio, video and DataChannel all gather and connect with $name",
    async ({ ports }) => {
      // Arrange: peer ごとに狭いポート範囲を割り当てる。
      const offerRange = await findFreeUdpPortRange(ports);
      const caller = createPeer({ icePortRange: offerRange });
      const channel = addAudioVideoData(caller);

      // Act: offer 側で 3 transport を同時に収集する。
      await caller.setLocalDescription(await caller.createOffer());
      await gatheredAll(caller);

      // Assert: 全 transport が全 host 候補と srflx を得て、wildcard は使わない。
      const gathered = candidatesByTransport(caller);
      expect(gathered).toHaveLength(TRANSPORTS);
      for (const candidates of gathered) {
        expect(candidates).toEqual(expect.arrayContaining(expectedHosts));
        expect(candidates).toContain(`srflx ${hosts[0]}`);
        expect(candidates).not.toContain("srflx 0.0.0.0");
      }
      for (const { localCandidates } of caller.iceTransports) {
        for (const { type, port } of localCandidates) {
          if (type !== "host") continue;
          expect(port).toBeGreaterThanOrEqual(offerRange[0]);
          expect(port).toBeLessThanOrEqual(offerRange[1]);
        }
      }

      // Act: 別の範囲を使う answer 側と接続する。
      const callee = createPeer({
        icePortRange: await findFreeUdpPortRange(ports),
      });
      const remoteChannel = callee.onDataChannel.asPromise();
      await callee.setRemoteDescription(caller.localDescription!);
      await callee.setLocalDescription(await callee.createAnswer());
      await gatheredAll(callee);
      await caller.setRemoteDescription(callee.localDescription!);
      await Promise.all([
        waitForConnectionState(caller, "connected"),
        waitForConnectionState(callee, "connected"),
      ]);
      const [remote] = await remoteChannel;

      // Assert: 両側とも 3 つの独立した transport がすべて接続する。
      for (const pc of [caller, callee]) {
        expect(pc.iceTransports).toHaveLength(TRANSPORTS);
        for (const { state } of pc.iceTransports) {
          expect(["connected", "completed"]).toContain(state);
        }
      }

      // Act: DataChannel で双方向に送る。
      if (channel.readyState !== "open") {
        await channel.stateChanged.watch((state) => state === "open");
      }
      const atRemote = awaitMessage(remote);
      channel.send("ping");
      const atLocal = awaitMessage(channel);
      remote.send("pong");

      // Assert: 両方向とも届く。
      expect((await atRemote).toString()).toBe("ping");
      expect((await atLocal).toString()).toBe("pong");
    },
    20000,
  );

  test('iceWildcardStunSocket: "always" opens the wildcard STUN socket as well', async () => {
    // Arrange: wildcard の分も足りる範囲と always を指定する。
    const pc = createPeer({
      icePortRange: await findFreeUdpPortRange((hosts.length + 1) * TRANSPORTS),
      iceWildcardStunSocket: "always",
    });
    addAudioVideoData(pc);

    // Act: 収集する。
    await pc.setLocalDescription(await pc.createOffer());
    await gatheredAll(pc);

    // Assert: 全 transport に host 候補と wildcard socket の srflx がある。
    const gathered = candidatesByTransport(pc);
    expect(gathered).toHaveLength(TRANSPORTS);
    for (const candidates of gathered) {
      expect(candidates).toEqual(expect.arrayContaining(expectedHosts));
      expect(candidates).toContain("srflx 0.0.0.0");
    }
  });

  test.each([
    { policy: undefined, opened: true },
    { policy: "fallback" as const, opened: false },
  ])(
    "without icePortRange, iceWildcardStunSocket: $policy opens the wildcard STUN socket = $opened",
    async ({ policy, opened }) => {
      // Arrange: ポート範囲を指定しない。
      const pc = createPeer(policy ? { iceWildcardStunSocket: policy } : {});
      addAudioVideoData(pc);

      // Act: 収集する。
      await pc.setLocalDescription(await pc.createOffer());
      await gatheredAll(pc);

      // Assert: 全 transport が srflx を得て、wildcard は期待どおりの場合だけ開く。
      const gathered = candidatesByTransport(pc);
      expect(gathered).toHaveLength(TRANSPORTS);
      for (const candidates of gathered) {
        expect(candidates).toContain(`srflx ${hosts[0]}`);
        expect(candidates.includes("srflx 0.0.0.0")).toBe(opened);
      }
    },
  );
});
