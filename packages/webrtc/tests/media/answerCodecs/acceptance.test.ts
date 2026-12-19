import { describe, expect, test } from "vitest";
import { expectSessionContinues } from "../../negotiation/harness/negotiationTransactionUtils";
import {
  ADDED_H264_CODECS,
  ADDED_PT,
  ADDED_RTX_PT,
  addCodecs,
  captureSentPayloadTypes,
  closeAll,
  H264_BASELINE_FMTP,
  H264_FMTP,
  H264_HIGH_FMTP,
  h264,
  keepWriting,
  mimeTypes,
  negotiate,
  outboundCodec,
  receivePayloadTypes,
  removePayloadTypes,
  renameCodec,
  rtx,
  VP8_ONLY_PREFERENCES,
  VP8_PT,
  VP8_RTX_PT,
  videoPeer,
  vp8,
  waitConnected,
  waitUntil,
} from "./answerCodecsUtils";

/**
 * Acceptance test of ticket c48b65ca: the offerer sends an answer-added
 * sendable H264 while receiving only the offered VP8, accepts an answer
 * without a common codec when sendable, and rejects unsendable / unsupported
 * answers without changing state (3.1, 3.2, 7章). Real werift peers; only the
 * wire SDP is rewritten as WPT `additional-codecs.html` does.
 */
const finish = async (pc1: videoPeerResult, pc2: videoPeerResult) => {
  await expectSessionContinues(pc1.pc, pc2.pc);
  await closeAll(pc1.pc, pc2.pc);
};
type videoPeerResult = ReturnType<typeof videoPeer>;

describe("acceptance: the offerer sends with a sendable codec the answer added", () => {
  test("3.1・3.4・7章: answer が先頭に追加した H264 で送信し、受信は offer の VP8 に留める", async () => {
    // Arrange: H264 を構成しつつ preferences で VP8 だけを offer する。
    const codecs = [vp8(), rtx(VP8_RTX_PT, VP8_PT), h264(), rtx(99, 98)];
    const pc1 = videoPeer(codecs);
    const pc2 = videoPeer(codecs);
    pc1.transceiver.setCodecPreferences(VP8_ONLY_PREFERENCES);
    pc2.transceiver.setCodecPreferences([
      { mimeType: "video/H264", clockRate: 90000 },
      { mimeType: "video/VP8", clockRate: 90000 },
    ]);
    const sent = captureSentPayloadTypes(pc1.transceiver);
    const { apply } = await negotiate(pc1.pc, pc2.pc, {
      mungeOffer: (sdp) => addCodecs(sdp, 0, ADDED_H264_CODECS, "last"),
    });

    // Act: answer を適用し、両方向に RTP を流す。
    await apply();
    const stops = [keepWriting(pc1.track), keepWriting(pc2.track)];
    await waitConnected(pc1.pc, pc2.pc);
    await waitUntil(() => sent.includes(ADDED_PT));
    stops.forEach((stop) => stop());

    // Assert: [[SendCodecs]]・実パケット・outbound-rtp は H264。
    expect(pc1.transceiver.sender.getParameters().codecs[0]).toEqual({
      payloadType: ADDED_PT,
      mimeType: "video/H264",
      clockRate: 90000,
      sdpFmtpLine: H264_FMTP,
    });
    expect([...new Set(sent)]).toEqual([ADDED_PT]);
    expect(await outboundCodec(pc1.pc)).toMatchObject({
      mimeType: "video/H264",
      payloadType: ADDED_PT,
    });
    // Assert: 受信は offer した VP8 と RTX だけ。
    expect([
      mimeTypes(pc1.transceiver.codecs),
      receivePayloadTypes(pc1.transceiver),
    ]).toEqual([
      ["video/vp8", "video/rtx"],
      [VP8_PT, VP8_RTX_PT],
    ]);
    await finish(pc1, pc2);
  });

  test("3.2・7章: offer と共通 codec がない H264 だけの answer を受け入れて送信し、受信経路は登録しない", async () => {
    // Arrange: PC1 の VP8 だけの offer に、H264 だけの answer を届ける。
    const pc1 = videoPeer();
    const pc2 = videoPeer();
    pc1.transceiver.setCodecPreferences(VP8_ONLY_PREFERENCES);
    const sent = captureSentPayloadTypes(pc1.transceiver);
    const pc2Sent = captureSentPayloadTypes(pc2.transceiver);
    let received = 0;
    pc1.pc.onTrack.subscribe((t) => t.onReceiveRtp.subscribe(() => received++));
    const { apply } = await negotiate(pc1.pc, pc2.pc, {
      mungeAnswer: (sdp) =>
        removePayloadTypes(addCodecs(sdp, 0, ADDED_H264_CODECS.slice(0, 1)), [
          VP8_PT,
        ]),
    });

    // Act: common codec のない answer を適用し、両方向に RTP を流す。
    await apply();
    const stops = [keepWriting(pc1.track), keepWriting(pc2.track)];
    await waitConnected(pc1.pc, pc2.pc);
    await waitUntil(() => sent.length > 5 && pc2Sent.length > 5);
    stops.forEach((stop) => stop());

    // Assert: PC1 は H264 で送信し、受信集合も受信経路も持たない。
    expect([
      mimeTypes(pc1.transceiver.sendCodecs),
      [...new Set(sent)],
      [...new Set(pc2Sent)],
    ]).toEqual([["video/h264"], [ADDED_PT], [VP8_PT]]);
    expect([
      pc1.transceiver.codecs,
      receivePayloadTypes(pc1.transceiver),
      received,
    ]).toEqual([[], [], 0]);
    await closeAll(pc1.pc, pc2.pc);
  });

  test.each([
    { mode: "未構成", pc1: () => videoPeer([vp8()]) },
    {
      mode: "H264 profile 非互換",
      pc1: () => videoPeer([vp8(), h264(H264_HIGH_FMTP)]),
    },
    {
      mode: "track source が VP8 固定",
      pc1: () => videoPeer([vp8(), h264()], [vp8()]),
    },
  ])(
    "($mode) 3.1・7章: 送信できない追加 H264 は採用せず、共通の VP8 で送信する",
    async ({ pc1: createPc1 }) => {
      // Arrange: VP8 だけの offer に、H264 を先頭に足した answer を届ける。
      const pc1 = createPc1();
      const pc2 = videoPeer();
      pc1.transceiver.setCodecPreferences(VP8_ONLY_PREFERENCES);
      const { apply } = await negotiate(pc1.pc, pc2.pc, {
        mungeAnswer: (sdp) =>
          addCodecs(sdp, 0, [
            {
              payloadType: ADDED_PT,
              rtpmap: "H264/90000",
              fmtp: H264_BASELINE_FMTP,
            },
          ]),
      });

      // Act: answer を適用する。
      await apply();

      // Assert: 送信・受信とも VP8 で、[[SendCodecs]] に H264 は入らない。
      expect([
        mimeTypes(pc1.transceiver.sendCodecs),
        mimeTypes(pc1.transceiver.codecs),
        mimeTypes(pc1.transceiver.sender.getParameters().codecs),
      ]).toEqual([["video/vp8"], ["video/vp8"], ["video/vp8"]]);
      await finish(pc1, pc2);
    },
  );

  test.each([
    { mode: "MIME が一致しない", error: "InvalidAccessError" },
    { mode: "H264 format が非互換だけ", error: "InvalidAccessError" },
    { mode: "source 制約で送れない", error: "NotSupportedError" },
  ])(
    "($mode) 3.2・7章: 受け入れられない answer は $error で拒否し、状態を変えずに正しい answer で続行できる",
    async ({ mode, error }) => {
      // Arrange: モードごとに送受信できる codec がない answer を作る。
      const h264Only = mode === "H264 format が非互換だけ";
      const pc1 = h264Only
        ? videoPeer([h264(H264_BASELINE_FMTP)])
        : mode === "source 制約で送れない"
          ? videoPeer([vp8(), h264()], [vp8()])
          : videoPeer([vp8()]);
      const pc2 = videoPeer(h264Only ? [h264(H264_BASELINE_FMTP)] : undefined);
      if (!h264Only) pc1.transceiver.setCodecPreferences(VP8_ONLY_PREFERENCES);
      const { answer } = await negotiate(pc1.pc, pc2.pc);
      const offered = pc1.transceiver.pendingLocalOfferCodecs;
      const invalid = h264Only
        ? answer.replace(H264_BASELINE_FMTP, H264_HIGH_FMTP)
        : renameCodec(
            addCodecs(answer, 0, ADDED_H264_CODECS.slice(0, 1)),
            "VP8",
          );

      // Act: 不正な answer を適用する。
      const act = pc1.pc.setRemoteDescription({ type: "answer", sdp: invalid });

      // Assert: 期待したエラーで、signaling state と offer の codec は変わらない。
      await expect(act).rejects.toMatchObject({ name: error });
      expect([
        pc1.pc.signalingState,
        pc1.transceiver.pendingLocalOfferCodecs === offered,
        pc1.transceiver.sender.getParameters().codecs,
      ]).toEqual(["have-local-offer", true, []]);
      // Assert: 正しい answer で交渉を続けられる。
      await pc1.pc.setRemoteDescription({ type: "answer", sdp: answer });
      expect(pc1.transceiver.sender.codec?.mimeType).toBe(
        h264Only ? "video/H264" : "video/VP8",
      );
      await finish(pc1, pc2);
    },
  );
});
