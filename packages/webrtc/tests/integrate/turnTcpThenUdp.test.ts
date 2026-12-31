import {
  bothSelected,
  createTurnGate,
  selectedRelayTransport,
} from "../../../ice/tests/ice/turnTcpFallbackUtils";
import {
  TURN_TEST_PASSWORD,
  TURN_TEST_USERNAME,
  turnAllocations,
  waitUntil,
} from "../../../ice/tests/utils";
import { RTCPeerConnection } from "../../src";

const connectionOf = (pc: RTCPeerConnection) =>
  pc.iceTransports[0].connection as never;

describe("iceTurnTcpFallbackDelayMs: TURN over TCP first, then over UDP", () => {
  test("blocking gathering returns with the TCP relay; the UDP relay is trickled, the connection moves to it and null comes once at the end", async () => {
    // Arrange: UDP がまだ通らない TURN server を使う relay 限定の offerer と、host だけの answerer
    const gate = await createTurnGate({
      udp: { mode: "silent" },
      tcp: { mode: "pass" },
    });
    const offerer = new RTCPeerConnection({
      iceServers: [
        {
          urls: `turn:127.0.0.1:${gate.address[1]}`,
          username: TURN_TEST_USERNAME,
          credential: TURN_TEST_PASSWORD,
        },
      ],
      iceTransportPolicy: "relay",
      iceGatheringCompletion: "blocking",
      iceTurnTcpFallbackDelayMs: 0,
    });
    const answerer = new RTCPeerConnection({
      iceServers: [],
      iceInterfaceAddresses: { udp4: "127.0.0.1" },
      iceGatheringCompletion: "blocking",
    });
    const trickled: (string | null)[] = [];
    offerer.onicecandidate = ({ candidate }) => {
      trickled.push(candidate?.candidate ?? null);
      if (candidate) void answerer.addIceCandidate(candidate);
    };
    const received: string[] = [];
    answerer.onDataChannel.subscribe((channel) => {
      channel.onMessage.subscribe((data) => received.push(data.toString()));
    });
    try {
      const channel = offerer.createDataChannel("dc");

      // Act: TCP だけが通る状態で offer / answer を交換する
      const startedAt = Date.now();
      await offerer.setLocalDescription(await offerer.createOffer());
      const elapsed = Date.now() - startedAt;

      // Assert: UDP の失敗を待たずに TCP の relay 入りの SDP ができ、gathering は続いている
      expect(elapsed).toBeLessThan(3_000);
      const { sdp } = offerer.localDescription!;
      expect(sdp.match(/^a=candidate:.* typ relay/gm)).toHaveLength(1);
      expect(sdp).not.toContain("a=end-of-candidates");
      expect(offerer.iceGatheringState).toBe("gathering");
      expect(trickled).not.toContain(null);

      // Act: 接続し、TCP の relay でデータを送る
      await answerer.setRemoteDescription(offerer.localDescription!);
      await answerer.setLocalDescription(await answerer.createAnswer());
      await offerer.setRemoteDescription(answerer.localDescription!);
      await waitUntil(() => channel.readyState === "open");
      const agents = [connectionOf(offerer), connectionOf(answerer)] as const;
      expect(bothSelected(...agents, "tcp")).toBe(true);
      channel.send("over tcp");
      // 切り替え後に TCP のデータが遅れて着くと controlled 側の選択が一度戻るので、到着を待つ
      await waitUntil(() => received.length === 1);

      // Act: UDP を通し、続いていた Allocate を成功させる
      gate.setUdp({ mode: "pass" });
      await waitUntil(() => selectedRelayTransport(agents[0]) === "udp");
      channel.send("over udp");
      await waitUntil(() => received.length === 2);

      // Assert: controlled 側は、相手が UDP で送ったデータを受けて同じペアへ移る
      await waitUntil(() => bothSelected(...agents, "udp"), 1_000);

      // Assert: データは両方届き、UDP の relay の後に null が 1 回だけ来る
      expect(received).toEqual(["over tcp", "over udp"]);
      expect(offerer.iceGatheringState).toBe("complete");
      expect(trickled.at(-1)).toBeNull();
      expect(trickled.filter((candidate) => candidate === null)).toHaveLength(
        1,
      );
      expect(new Set(trickled).size).toBe(3);
      expect(turnAllocations(agents[0])).toHaveLength(2);

      // Act: 接続を閉じる
      await offerer.close();

      // Assert: server の allocation は 2 つとも解放される
      await waitUntil(() => gate.allocations() === 0, 2_000);
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
      await gate.close();
    }
  }, 20_000);
});
