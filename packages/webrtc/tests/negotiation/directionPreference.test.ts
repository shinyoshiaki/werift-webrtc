import { describe, expect, test } from "vitest";
import type { RTCPeerConnection } from "../../src";
import { MediaStreamTrack, RtpHeader, RtpPacket } from "../../src";
import {
  createLoopbackPeer,
  waitForConnected,
} from "../transport/iceConnectionStateUtils";
import { waitUntil } from "../utils";

/** Arrange: audio を送る peer と受ける peer。`packets()` は受けた RTP の数。 */
function arrangePeers() {
  const sender = createLoopbackPeer();
  const receiver = createLoopbackPeer();
  const track = new MediaStreamTrack({ kind: "audio" });
  let packets = 0;
  receiver.onTrack.subscribe((remote) =>
    remote.onReceiveRtp.subscribe(() => {
      packets++;
    }),
  );
  return { sender, receiver, track, packets: () => packets };
}
type Peers = ReturnType<typeof arrangePeers>;

/** Act: `track` へ RTP を書き続け、受信側に届くまで待つ。 */
async function sendUntilReceived({ track, packets }: Peers) {
  let sequenceNumber = 1;
  const before = packets();
  const timer = setInterval(() => {
    const header = new RtpHeader({
      sequenceNumber: sequenceNumber++,
      timestamp: sequenceNumber * 960,
    });
    track.writeRtp(new RtpPacket(header, Buffer.from("rtp")).serialize());
  }, 20);
  try {
    await waitUntil(() => packets() > before, "RTP was not received");
  } finally {
    clearInterval(timer);
  }
}

async function exchange(
  offerer: RTCPeerConnection,
  answerer: RTCPeerConnection,
  hooks: { beforeAnswer?: () => void; afterCreateAnswer?: () => void } = {},
) {
  await offerer.setLocalDescription(await offerer.createOffer());
  hooks.beforeAnswer?.();
  await answerer.setRemoteDescription(offerer.localDescription!);
  const answer = await answerer.createAnswer();
  hooks.afterCreateAnswer?.();
  await answerer.setLocalDescription(answer);
  await offerer.setRemoteDescription(answerer.localDescription!);
}

// W3C webrtc-pc 5.4: `direction` takes effect with the next negotiation only.
describe("a direction set while a negotiation is pending", () => {
  test.each([
    {
      name: "the offerer keeps receiving what the answer negotiated",
      negotiate: async ({ sender, receiver, track }: Peers) => {
        const transceiver = receiver.addTransceiver("audio", {
          direction: "recvonly",
        });
        await exchange(receiver, sender, {
          beforeAnswer: () => {
            transceiver.direction = "inactive";
            sender.addTrack(track);
          },
        });
      },
    },
    {
      name: "the answerer keeps receiving what its answer negotiated",
      negotiate: async ({ sender, receiver, track }: Peers) => {
        sender.addTrack(track);
        await exchange(sender, receiver, {
          afterCreateAnswer: () => {
            receiver.getTransceivers()[0].direction = "inactive";
          },
        });
      },
    },
  ])("$name", async ({ negotiate }) => {
    // Arrange: 送信側と受信側
    const peers = arrangePeers();
    const { sender, receiver } = peers;
    try {
      // Act: 受信側の direction を途中で inactive に変えながら交渉する
      await negotiate(peers);
      await waitForConnected(sender, receiver);

      // Assert: 交渉済みの方向は recvonly のまま
      const [transceiver] = receiver.getTransceivers();
      expect(transceiver.direction).toBe("inactive");
      expect(transceiver.currentDirection).toBe("recvonly");

      // Act / Assert: RTP が届く
      await sendUntilReceived(peers);
    } finally {
      await Promise.all([sender.close(), receiver.close()]);
    }
  });

  test("recvonly set after an inactive answer receives once it is renegotiated", async () => {
    // Arrange: 受信側が inactive と answer し、その後で recvonly を希望した session
    const peers = arrangePeers();
    const { sender, receiver, track } = peers;
    try {
      sender.addTrack(track);
      sender.createDataChannel("keep");
      await sender.setLocalDescription(await sender.createOffer());
      await receiver.setRemoteDescription(sender.localDescription!);
      const [transceiver] = receiver.getTransceivers();
      transceiver.direction = "inactive";
      await receiver.setLocalDescription(await receiver.createAnswer());
      await sender.setRemoteDescription(receiver.localDescription!);
      await waitForConnected(sender, receiver);
      transceiver.direction = "recvonly";

      // Assert: 交渉するまで inactive のまま
      expect(transceiver.currentDirection).toBe("inactive");

      // Act: 再交渉する
      await exchange(receiver, sender);

      // Assert: recvonly になり、RTP が届く
      expect(transceiver.currentDirection).toBe("recvonly");
      await sendUntilReceived(peers);
    } finally {
      await Promise.all([sender.close(), receiver.close()]);
    }
  });
});
