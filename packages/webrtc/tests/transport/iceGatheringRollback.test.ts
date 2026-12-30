import type { RTCPeerConnection } from "../../src";
import {
  createSilentStunServer,
  createTricklePeer,
  gatheringComplete,
} from "./iceGatheringCompletionUtils";

describe("a first negotiation rolled back while it gathers", () => {
  const rows = (["rollback", "remote offer", "pranswer"] as const).flatMap(
    (how) =>
      (["max-bundle", "max-compat", "disable"] as const).map(
        (bundlePolicy) => ({ how, bundlePolicy }),
      ),
  );

  /** Arrange: 応答しない STUN のため、しばらく収集が終わらない audio + DataChannel の peer。 */
  function createSlowPeer(
    url: string,
    bundlePolicy: (typeof rows)[number]["bundlePolicy"],
  ) {
    const peer = createTricklePeer({
      bundlePolicy,
      iceServers: [{ urls: url }],
      iceStunGatherTimeout: 1,
    });
    peer.pc.addTransceiver("audio");
    peer.pc.createDataChannel("app");
    return peer;
  }

  /** Arrange: iceGatheringState の通知と、その時点の localDescription の有無を記録する。 */
  function recordGatheringStates(pc: RTCPeerConnection) {
    const states: string[] = [];
    pc.addEventListener("icegatheringstatechange", () => {
      states.push(
        `${pc.iceGatheringState}${pc.localDescription ? "" : " without localDescription"}`,
      );
    });
    return states;
  }

  test.each(rows)(
    "a rollback while the first offer gathers returns iceGatheringState to new ($how, $bundlePolicy)",
    async ({ how, bundlePolicy }) => {
      // Arrange: 収集が終わらない peer と、offer を出す相手
      const stun = await createSilentStunServer();
      const { pc, trickled, errors } = createSlowPeer(stun.url, bundlePolicy);
      const { pc: remote } = createTricklePeer({ bundlePolicy });
      remote.addTransceiver("audio");
      remote.createDataChannel("remote");
      try {
        await remote.setLocalDescription(await remote.createOffer());
        const states = recordGatheringStates(pc);
        if (how === "pranswer") {
          await pc.setRemoteDescription(remote.localDescription!);
          const { sdp } = await pc.createAnswer();
          await pc.setLocalDescription({ type: "pranswer", sdp });
        } else {
          await pc.setLocalDescription(await pc.createOffer());
        }
        expect(pc.iceGatheringState).toBe("gathering");
        expect(states).toEqual(["gathering"]);
        const announced = trickled.length;

        // Act: 収集中に取り消す (remote offer は暗黙の rollback)
        if (how === "remote offer") {
          await pc.setRemoteDescription(remote.localDescription!);
        } else if (how === "rollback") {
          await pc.setLocalDescription({ type: "rollback" });
        } else {
          await pc.setRemoteDescription({ type: "rollback" } as never);
        }

        // Assert: complete を経由せず new に戻り、取り消した収集の終わりも失敗も通知しない
        expect(pc.localDescription).toBeNull();
        expect(states).toEqual(["gathering", "new without localDescription"]);
        expect(pc.iceGatheringState).toBe("new");
        expect(trickled.slice(announced)).toEqual([]);
        expect(errors).toEqual([]);

        // Act: 次の description を適用し、収集を最後まで待つ
        await pc.setLocalDescription(
          how === "remote offer"
            ? await pc.createAnswer()
            : await pc.createOffer(),
        );
        await gatheringComplete(pc);

        // Assert: 新しい収集だけが gathering → complete と進み、null が 1 回だけ来る
        expect(states.slice(2)).toEqual(["gathering", "complete"]);
        expect(trickled.filter(({ type }) => type === null)).toHaveLength(1);
        expect(trickled.at(-1)!.type).toBeNull();
      } finally {
        await Promise.all([pc.close(), remote.close()]);
        await stun.close();
      }
    },
  );
});
