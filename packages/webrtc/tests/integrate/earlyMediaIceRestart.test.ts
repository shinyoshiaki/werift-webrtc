import { setTimeout } from "timers/promises";
import { MediaStreamTrack, RTCPeerConnection } from "../../src";
import { nextTestRtpPacket } from "../negotiation/harness/negotiationTransactionUtils";
import { holdPeerAuthentication } from "./warpArrange";

/** Arrange: `earlyMediaPolicy: "buffer"` の peer。 */
const createPeer = () =>
  new RTCPeerConnection({
    iceServers: [],
    iceUseDefaultStunServer: false,
    warp: { earlyMediaPolicy: "buffer" },
  });

/** offerer が offer し、answerer の answer で確定する。 */
async function negotiate(
  offerer: RTCPeerConnection,
  answerer: RTCPeerConnection,
  options = {},
) {
  await offerer.setLocalDescription(await offerer.createOffer(options));
  await answerer.setRemoteDescription(offerer.localDescription!);
  await answerer.setLocalDescription(await answerer.createAnswer());
  await offerer.setRemoteDescription(answerer.localDescription!);
}

// ICE restart は DTLS association を引き継ぐので、新しい世代の pair で届く RTP は
// handshake の完了前でも `"buffer"` の対象になる。
describe('warp.earlyMediaPolicy "buffer" and an ICE restart', () => {
  test.each([{ restarts: "sender" }, { restarts: "receiver" }] as const)(
    "RTP that arrives after an ICE restart and before DTLS connects is delivered ($restarts restarts)",
    async ({ restarts }) => {
      // Arrange: 受信側だけ相手の認証を保留した、片方向の audio session
      const sender = createPeer();
      const receiver = createPeer();
      const track = new MediaStreamTrack({ kind: "audio" });
      sender.addTransceiver(track, { direction: "sendonly" });
      const received: string[] = [];
      let release: (() => void) | undefined;
      try {
        await sender.setLocalDescription(await sender.createOffer());
        await receiver.setRemoteDescription(sender.localDescription!);
        const [{ dtlsTransport: receiving, receiver: rtpReceiver }] =
          receiver.getTransceivers();
        ({ release } = holdPeerAuthentication(receiving));
        rtpReceiver.track.onReceiveRtp.subscribe((packet) => {
          received.push(packet.payload.toString());
        });
        await receiver.setLocalDescription(await receiver.createAnswer());
        await sender.setRemoteDescription(receiver.localDescription!);
        const [{ dtlsTransport: sending }] = sender.getTransceivers();
        await vi.waitFor(() => expect(sending.state).toBe("connected"), 5_000);

        // Act: 認証の保留中に ICE を restart し、新しい世代の接続後に RTP を送る
        await (restarts === "sender"
          ? negotiate(sender, receiver, { iceRestart: true })
          : negotiate(receiver, sender, { iceRestart: true }));
        await vi.waitFor(() => {
          for (const { iceTransport } of [sending, receiving]) {
            expect(iceTransport.state).toBe("connected");
          }
        }, 5_000);
        const texts = ["after-0", "after-1", "after-2"];
        for (const text of texts) {
          track.writeRtp(nextTestRtpPacket(track, text));
        }
        await setTimeout(100);

        // Assert: 認証前なので、まだ上位へは届かない
        expect(receiving.state).toBe("connecting");
        expect(received).toEqual([]);

        // Act: 認証を完了させる
        release();

        // Assert: restart 後に届いた RTP がすべて順に届く
        await vi.waitFor(() => expect(received).toEqual(texts), 5_000);
        expect(receiving.state).toBe("connected");
      } finally {
        release?.();
        await Promise.all([sender.close(), receiver.close()]);
      }
    },
    30_000,
  );
});
