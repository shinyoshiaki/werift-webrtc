import { describe, expect, test } from "vitest";
import type { RTCPeerConnection, RTCRtpTransceiver } from "../../src";
import { MediaStreamTrack } from "../../src";
import { createLoopbackPeer } from "../transport/iceConnectionStateUtils";
import { waitUntil } from "../utils";
import {
  assertNegotiationInvariants,
  nextTestRtpPacket,
} from "./harness/negotiationTransactionUtils";

/** Arrange: `receiver` に video の m-line を足し、`sender` の video を割り当てる。 */
function addVideo(receiver: RTCPeerConnection) {
  const track = new MediaStreamTrack({ kind: "video" });
  const transceiver = receiver.addTransceiver("video", {
    direction: "recvonly",
  });
  const payloads = new Set<string>();
  transceiver.onTrack.subscribe((remote) =>
    remote.onReceiveRtp.subscribe((rtp) => {
      payloads.add(rtp.payload.toString());
    }),
  );
  return { track, transceiver, payloads };
}

async function offerTo(
  receiver: RTCPeerConnection,
  sender: RTCPeerConnection,
  track: MediaStreamTrack,
) {
  await receiver.setLocalDescription(await receiver.createOffer());
  await sender.setRemoteDescription(receiver.localDescription!);
  return sender.addTrack(track);
}

async function reply(
  receiver: RTCPeerConnection,
  sender: RTCPeerConnection,
  type: "pranswer" | "answer",
) {
  const { sdp } = await sender.createAnswer();
  await sender.setLocalDescription({ type, sdp });
  await receiver.setRemoteDescription(sender.localDescription!);
}

type Video = ReturnType<typeof addVideo> & { transceiver: RTCRtpTransceiver };

/** Act: 各 track へ別の内容の RTP を書き続け、それぞれの受信側に届くまで待つ。 */
async function deliver(videos: Video[], round: string) {
  const timer = setInterval(() => {
    for (const [i, { track }] of videos.entries()) {
      track.writeRtp(nextTestRtpPacket(track, `${round}-${i}`));
    }
  }, 20);
  try {
    await waitUntil(
      () => videos.every(({ payloads }, i) => payloads.has(`${round}-${i}`)),
      `RTP of ${round} was not received`,
    );
  } finally {
    clearInterval(timer);
  }
}

// RFC 3550 section 8: SSRC は RTP session ごとに一意。BUNDLE しない m-line は別の session。
describe("two m-lines without BUNDLE that use one SSRC", () => {
  test.each(["answer", "rollback"] as const)(
    "a pranswer keeps the current RTP and routes the SSRC in both sessions, and each m-line receives its own RTP after the %s",
    async (finish) => {
      // Arrange: 1 本目の video を交渉済みの session と、同じ SSRC で送る 2 本目
      const receiver = createLoopbackPeer({ bundlePolicy: "disable" });
      const sender = createLoopbackPeer({ bundlePolicy: "disable" });
      const first = addVideo(receiver);
      const firstSender = await offerTo(receiver, sender, first.track);
      await reply(receiver, sender, "answer");
      await deliver([first], "first");
      const second = addVideo(receiver);
      const secondSender = await offerTo(receiver, sender, second.track);
      (secondSender as { ssrc: number }).ssrc = firstSender.ssrc;

      // Act: 2 本目に同じ SSRC を割り当てた pranswer を適用し、1 本目へ送る
      // (再交渉で増えた transport は、確定 answer まで接続を始めない)
      await reply(receiver, sender, "pranswer");
      await deliver([first], "pranswer");

      // Assert: 2 本は別の transport を使い、SSRC の経路はそれぞれ自分の receiver を指す
      expect(second.transceiver.dtlsTransport).not.toBe(
        first.transceiver.dtlsTransport,
      );
      assertNegotiationInvariants(receiver);

      // Act: 交渉を確定するか取り消し、残る m-line へ送る
      if (finish === "answer") await reply(receiver, sender, "answer");
      else await receiver.setLocalDescription({ type: "rollback" } as never);
      const kept = finish === "answer" ? [first, second] : [first];
      await deliver(kept, finish);

      // Assert: 残る m-line に自分の RTP が届き (deliver)、どの RTP も、もう一方の m-line には届いていない
      expect([...first.payloads].filter((p) => p.endsWith("-1"))).toEqual([]);
      expect([...second.payloads].filter((p) => p.endsWith("-0"))).toEqual([]);
      assertNegotiationInvariants(receiver);
      await Promise.all([receiver.close(), sender.close()]);
    },
  );
});
