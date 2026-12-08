import { describe, expect, test } from "vitest";

import { SDP_PARSE_LIMITS, SessionDescription } from "../../src";
import {
  awaitMessage,
  connectPeerConnections,
  createLocalPeerConnection,
} from "../utils";
import {
  buildFingerprintAmplificationSdp,
  buildManyMediaFeedbackSdp,
  buildRtcpFbStarAttackSdp,
  chromeM131Offer,
  firefox133Offer,
  runAttackOffersInSmallHeapChild,
} from "./sdpLimitsUtils";

/**
 * Acceptance test of ticket 8c87acb9 (SEC-05): one offer with N `a=rtpmap`
 * lines × N `a=rtcp-fb:*` lines used to abort the process out of heap in
 * `setRemoteDescription()`; now it is rejected or parsed within bounds, the
 * process survives, and the same RTCPeerConnection keeps working. Real
 * RTCPeerConnections, and a child process with a 256 MB heap.
 */
describe("acceptance: one malicious offer no longer kills the process", () => {
  test("1章: ヒープ 256 MB のプロセスに攻撃 offer (N=12,000) を渡しても、プロセスは終了せず各 offer の結果が返る", {
    timeout: 120_000,
  }, async () => {
    // Act: 修正前は 1 通目でヒープを使い切り、exit 134 で終了した。
    const { exitCode, offers } = await runAttackOffersInSmallHeapChild(12_000);

    // Assert: プロセスは最後の offer まで進んで正常終了する。
    expect(exitCode).toBe(0);
    expect(offers.map(({ name }) => name)).toEqual([
      "identical",
      "conflicting",
      "manyMedia",
      "fingerprints",
      "done",
    ]);
    // Assert: 同じ rtpmap の重複だけの offer は上限内で受け付け、残りは OperationError で拒否する。
    expect(offers.map(({ result }) => result).slice(0, 4)).toEqual([
      "resolved",
      "rejected OperationError",
      "rejected OperationError",
      "rejected OperationError",
    ]);
  });

  test("6章: 攻撃 offer を reject した同じ RTCPeerConnection で、そのあと offer / answer して DataChannel で通信できる", async () => {
    // Arrange
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUncaught);
    const offerer = createLocalPeerConnection();
    const answerer = createLocalPeerConnection();
    try {
      // Act: 攻撃 offer を 1 通ずつ setRemoteDescription に渡す。
      for (const sdp of [
        buildRtcpFbStarAttackSdp(12_000, { conflictingCodecNames: true }),
        buildManyMediaFeedbackSdp(SDP_PARSE_LIMITS.maxSdpBytes),
        buildFingerprintAmplificationSdp(8000, 8000),
      ]) {
        await expect(
          answerer.setRemoteDescription({ type: "offer", sdp }),
        ).rejects.toMatchObject({ name: "OperationError" });
      }

      // Assert: 拒否した offer は negotiation の状態を何も変えていない。
      expect(answerer.signalingState).toBe("stable");
      expect(answerer.remoteDescription).toBeNull();

      // Act: 正常な offer / answer で接続し、DataChannel でメッセージを送る。
      await connectPeerConnections(offerer, answerer);
      const received = new Promise<string>((resolve) => {
        answerer.ondatachannel = ({ channel }) => {
          awaitMessage(channel).then((data) => resolve(data.toString()));
        };
      });
      const channel = offerer.createDataChannel("after-attack");
      await new Promise<void>((resolve) => {
        channel.onopen = () => resolve();
      });
      channel.send("hello");

      // Assert: メッセージが届き、捕捉されない例外は起きていない。
      expect(await received).toBe("hello");
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUncaught);
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });

  test.each([
    { browser: "Chrome", sdp: chromeM131Offer },
    { browser: "Firefox", sdp: firefox133Offer },
  ])(
    "6章: $browser の実際の offer は上限の後も受け付けられ、werift が answer を返せる",
    async ({ sdp }) => {
      // Arrange
      const answerer = createLocalPeerConnection();
      try {
        // Act: ブラウザの offer を受けて answer を作る。
        await answerer.setRemoteDescription({ type: "offer", sdp });
        await answerer.setLocalDescription(await answerer.createAnswer());

        // Assert: answer は audio と video の両方で codec を選んでいる。
        const answer = SessionDescription.parse(answerer.localDescription!.sdp);
        expect(answer.media.map((m) => m.kind)).toEqual(["audio", "video"]);
        expect(answer.media.every((m) => m.rtp.codecs.length > 0)).toBe(true);
      } finally {
        await answerer.close();
      }
    },
  );
});
