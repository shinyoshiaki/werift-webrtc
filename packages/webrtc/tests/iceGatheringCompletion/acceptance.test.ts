import { describe, expect, test, vi } from "vitest";

import type { RTCPeerConnectionConfig } from "../../src";
import {
  applyLocalOffer,
  createHeldTurnServer,
  createSilentStunServer,
  createTricklePair,
  createTricklePeer,
  exchangeTrickle,
  hasEndOfCandidates,
  sdpCandidateTypes,
} from "../transport/iceGatheringCompletionUtils";

/**
 * Acceptance test of ticket 1c42e213: a TURN / STUN server that answers
 * slowly (13–25 s downstream) no longer holds `setLocalDescription()` with
 * `iceGatheringCompletion: "standard"` (also set by `compatibility:
 * "standard"`, the `werift/polyfill` preset): it resolves at once, every
 * candidate trickles, end-of-candidates comes once last, and a peer reaches
 * the other through the relay that trickled later. The default `"blocking"`
 * still waits. Real sockets and a local TURN server behind a proxy that
 * holds its datagrams until `release()`; a STUN server that never answers.
 */
describe("acceptance: setLocalDescription() does not wait for slow STUN / TURN (standard)", () => {
  test.each<{ mode: string; config: Partial<RTCPeerConnectionConfig> }>([
    { mode: "iceGatheringCompletion: standard", config: {} },
    {
      mode: "compatibility: standard",
      config: { compatibility: "standard", iceGatheringCompletion: undefined },
    },
  ])(
    "($mode) 2.2: resolves before any candidate; candidates trickle and end-of-candidates comes once last",
    async ({ config }) => {
      // Arrange: 応答しない STUN と、datagram を保留する TURN を持つ peer
      const turn = await createHeldTurnServer();
      const stun = await createSilentStunServer();
      const peer = createTricklePeer({
        iceServers: [{ urls: stun.url }, turn.iceServer],
        iceStunGatherTimeout: 1,
        ...config,
      });
      // relay の icecandidate の時点で、その候補が localDescription に入っているか (W3C)
      let relayInDescription: boolean | undefined;
      peer.pc.addEventListener("icecandidate", ({ candidate }) => {
        if (candidate?.candidate.includes(" typ relay")) {
          relayInDescription = peer.pc.localDescription!.sdp.includes(
            candidate.candidate,
          );
        }
      });
      try {
        // Act: server が応答しないまま offer を適用する
        const elapsed = await applyLocalOffer(peer);

        // Assert: server を待たずにすぐ resolve し、candidate の無い description で gathering 中
        expect(elapsed).toBeLessThan(2_000);
        expect(sdpCandidateTypes(peer.pc.localDescription!.sdp)).toEqual([]);
        expect(peer.pc.iceGatheringState).toBe("gathering");

        // Act: TURN の保留を解く
        turn.release();

        // Assert: relay を含む候補が resolve 後に trickle され (通知の時点で localDescription にも入り)、
        // null が最後に 1 回だけ来て、localDescription に a=end-of-candidates が入る
        await vi.waitFor(() => expect(peer.trickled.at(-1)?.type).toBeNull(), {
          timeout: 8_000,
        });
        const types = peer.trickled.map(({ type }) => type);
        expect(types.filter((type) => type === null)).toHaveLength(1);
        expect([
          peer.trickled.find(({ type }) => type === "relay")?.afterResolve,
          relayInDescription,
        ]).toEqual([true, true]);
        expect(hasEndOfCandidates(peer.pc.localDescription!.sdp)).toBe(true);
      } finally {
        await peer.pc.close();
        await turn.close();
        await stun.close();
      }
    },
    20_000,
  );

  test("(blocking, the default) 2.1: setLocalDescription() still waits for the TURN allocation", async () => {
    // Arrange: 保留する TURN を持つ、既定 (blocking) の peer。TURN は 1.5 秒後に通す
    const turn = await createHeldTurnServer();
    const peer = createTricklePeer({
      iceServers: [turn.iceServer],
      iceGatheringCompletion: undefined,
    });
    const releasing = setTimeout(() => turn.release(), 1_500);
    try {
      // Act: offer を適用する
      const elapsed = await applyLocalOffer(peer);

      // Assert: TURN を待ってから resolve し、description は relay と a=end-of-candidates を含み、
      // null は resolve の前に出ている (従来どおり)
      expect(elapsed).toBeGreaterThanOrEqual(1_400);
      const sdp = peer.pc.localDescription!.sdp;
      expect([
        sdpCandidateTypes(sdp).includes("relay"),
        hasEndOfCandidates(sdp),
      ]).toEqual([true, true]);
      expect(peer.trickled.some(({ afterResolve }) => afterResolve)).toBe(
        false,
      );
    } finally {
      clearTimeout(releasing);
      await peer.pc.close();
      await turn.close();
    }
  }, 20_000);

  test("(standard) 2.2: a relay-only peer connects through the relay that trickled after the description, and data flows", async () => {
    // Arrange: offerer は relay だけを使い、その TURN を保留する。DataChannel を 1 つ作る
    const pair = await createTricklePair({
      offerer: { iceTransportPolicy: "relay" },
    });
    const channel = pair.offerer.pc.createDataChannel("acceptance");
    const received = new Promise<string>((resolve) => {
      pair.answerer.pc.ondatachannel = ({ channel: remote }) => {
        remote.onmessage = ({ data }) => resolve(String(data));
      };
    });
    try {
      // Act: candidate の無い description を交換し、その後に TURN を通す
      await exchangeTrickle(pair);
      expect(sdpCandidateTypes(pair.offerer.pc.localDescription!.sdp)).toEqual(
        [],
      );
      pair.turn.release();

      // Assert: resolve 後に trickle した relay で両者が接続し、データが届く
      await vi.waitFor(() => expect(channel.readyState).toBe("open"), {
        timeout: 10_000,
      });
      channel.send("over the late relay");
      await expect(received).resolves.toBe("over the late relay");
      expect(
        pair.offerer.trickled.find(({ type }) => type === "relay")
          ?.afterResolve,
      ).toBe(true);
    } finally {
      await pair.close();
    }
  }, 20_000);
});
