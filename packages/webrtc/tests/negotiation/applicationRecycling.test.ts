import { describe, expect, test } from "vitest";

import type { RTCPeerConnection } from "../../src";
import { createLoopbackPeer } from "../transport/iceConnectionStateUtils";
import { waitUntil } from "../utils";
import { rejectApplicationSection } from "./harness/negotiationTransactionUtils";

/** `kind:port===0:mid` of every m-line. */
const mLines = (sdp: string) =>
  [...sdp.matchAll(/^m=(\w+) (\d+)[\s\S]*?^a=mid:(\S+)/gm)].map(
    ([, kind, port, mid]) => ({ kind, rejected: port === "0", mid }),
  );

/** Arrange: DataChannel だけを answer で拒否された offerer と、その answerer。 */
async function arrangeRejected() {
  const offerer = createLoopbackPeer();
  const answerer = createLoopbackPeer();
  offerer.addTransceiver("audio");
  const channel = offerer.createDataChannel("recycled");
  await offerer.setLocalDescription(await offerer.createOffer());
  await answerer.setRemoteDescription(offerer.localDescription!);
  const { sdp } = await answerer.createAnswer();
  await answerer.setLocalDescription({
    type: "answer",
    sdp: rejectApplicationSection(sdp).replace(
      /^(a=group:BUNDLE \S+).*$/m,
      "$1",
    ),
  });
  await offerer.setRemoteDescription(answerer.localDescription!);
  return { offerer, answerer, channel };
}

async function negotiate(
  offerer: RTCPeerConnection,
  answerer: RTCPeerConnection,
) {
  await answerer.setRemoteDescription(offerer.localDescription!);
  await answerer.setLocalDescription(await answerer.createAnswer());
  await offerer.setRemoteDescription(answerer.localDescription!);
}

// RFC 9429 5.2.2: a rejected m-line is recycled at its index with a new MID.
describe("recycling a rejected m=application", () => {
  test.each([1, 2, 3])(
    "m=application の拒否後に createOffer() を繰り返しても、同じ位置と MID を 1 本だけ offer する (%i 回)",
    async (times) => {
      // Arrange: 位置 1 の m=application が拒否された session
      const { offerer, answerer, channel } = await arrangeRejected();
      try {
        const [, before] = mLines(offerer.localDescription!.sdp);

        // Act: createOffer() を繰り返し、最後の offer で交渉する
        const offers: { type: "offer"; sdp: string }[] = [];
        for (let i = 0; i < times; i++)
          offers.push((await offerer.createOffer()) as never);
        await offerer.setLocalDescription(offers.at(-1)!);

        // Assert: どの offer も application は位置 1 の 1 本で、新しい MID を持つ
        for (const { sdp } of offers) {
          const lines = mLines(sdp);
          expect(lines.map(({ kind }) => kind)).toEqual([
            "audio",
            "application",
          ]);
          expect(lines[1].rejected).toBe(false);
          expect(lines[1].mid).not.toBe(before.mid);
          expect(lines).toEqual(mLines(offers[0].sdp));
        }

        // Act: answer を適用する
        await negotiate(offerer, answerer);

        // Assert: DataChannel が開く
        await waitUntil(
          () => channel.readyState === "open",
          "DataChannel did not open",
        );
      } finally {
        await Promise.all([offerer.close(), answerer.close()]);
      }
    },
  );

  test("適用中の offer と rollback の後でも m=application は 1 本のまま", async () => {
    // Arrange: 拒否された位置を再利用する offer を適用した offerer
    const { offerer, answerer, channel } = await arrangeRejected();
    try {
      await offerer.setLocalDescription(await offerer.createOffer());

      // Act: have-local-offer のまま作り直す
      const pending = mLines((await offerer.createOffer()).sdp);

      // Assert: 適用中の offer と同じ m-line になる
      expect(pending).toEqual(mLines(offerer.localDescription!.sdp));
      expect(pending).toHaveLength(2);

      // Act: rollback してから 2 回作り、最後の offer で交渉する
      await offerer.setLocalDescription({ type: "rollback" });
      await offerer.createOffer();
      await offerer.setLocalDescription(await offerer.createOffer());

      // Assert: application は位置 1 の 1 本だけ
      const lines = mLines(offerer.localDescription!.sdp);
      expect(lines.map(({ kind }) => kind)).toEqual(["audio", "application"]);
      expect(lines[1].rejected).toBe(false);

      // Act: answer を適用する
      await negotiate(offerer, answerer);

      // Assert: DataChannel が開く
      await waitUntil(
        () => channel.readyState === "open",
        "DataChannel did not open",
      );
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });
});
