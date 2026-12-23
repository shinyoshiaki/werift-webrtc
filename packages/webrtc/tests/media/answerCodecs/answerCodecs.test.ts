import { afterEach, vi } from "vitest";
import { MediaStreamTrack } from "../../../src";
import { setTrackSourceCodecs } from "../../../src/media/track";
import {
  exemptFromContinuation,
  expectSessionContinues,
} from "../../negotiation/harness/negotiationTransactionUtils";
import {
  ADDED_PT,
  ADDED_RTX_PT,
  addCodecs,
  captureSentPayloadTypes,
  closeAll,
  H264_FMTP,
  h264,
  keepWriting,
  mimeTypes,
  negotiate,
  outboundCodec,
  receivePayloadTypes,
  removePayloadTypes,
  rtx,
  VP8_PT,
  VP8_RTX_PT,
  videoPeer,
  vp8,
  waitConnected,
  waitUntil,
} from "./answerCodecsUtils";

/** The H264 (and its RTX) a munged offer / answer adds, as the WPT does. */
const addedH264 = [
  { payloadType: ADDED_PT, rtpmap: "H264/90000", fmtp: H264_FMTP },
  { payloadType: ADDED_RTX_PT, rtpmap: "rtx/90000", fmtp: `apt=${ADDED_PT}` },
];

const vp8Only = [{ mimeType: "video/VP8", clockRate: 90000 }];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("remote answer codecs: send codecs the answer added, receive codecs of the offer", () => {
  test("answer が先頭に追加した送信可能な H264 で送信し、受信は offer の VP8 に留める", async () => {
    // Arrange: pc1 は VP8 だけを offer する (preferences)。pc2 は H264 を優先して answer する
    const pc1 = videoPeer([
      vp8(),
      rtx(VP8_RTX_PT, VP8_PT),
      h264(),
      rtx(99, 98),
    ]);
    const pc2 = videoPeer([
      vp8(),
      rtx(VP8_RTX_PT, VP8_PT),
      h264(),
      rtx(99, 98),
    ]);
    pc1.transceiver.setCodecPreferences(vp8Only);
    pc2.transceiver.setCodecPreferences([
      { mimeType: "video/H264", clockRate: 90000 },
      { mimeType: "video/VP8", clockRate: 90000 },
    ]);
    const sent = captureSentPayloadTypes(pc1.transceiver);
    const { apply, answer } = await negotiate(pc1.pc, pc2.pc, {
      // pc2 が受け取る offer にだけ H264 (PT 63) と RTX を足す
      mungeOffer: (sdp) => addCodecs(sdp, 0, addedH264, "last"),
    });
    expect(answer).toMatch(/m=video \d+ \S+ 63 /);

    // Act: answer を適用し、両方向に RTP を流す
    await apply();
    const stops = [keepWriting(pc1.track), keepWriting(pc2.track)];
    await waitConnected(pc1.pc, pc2.pc);
    await waitUntil(() => sent.includes(ADDED_PT));
    stops.forEach((stop) => stop());

    // Assert: 送信は answer の優先順で H264、RTX は H264 の RTX
    expect(mimeTypes(pc1.transceiver.sendCodecs)[0]).toBe("video/h264");
    const parameters = pc1.transceiver.sender.getParameters();
    expect(parameters.codecs[0]).toEqual({
      payloadType: ADDED_PT,
      mimeType: "video/H264",
      clockRate: 90000,
      sdpFmtpLine: H264_FMTP,
    });
    expect(parameters.codecs.map((codec) => codec.payloadType)).toEqual(
      expect.arrayContaining([ADDED_PT, ADDED_RTX_PT, VP8_PT, VP8_RTX_PT]),
    );
    expect(pc1.transceiver.sender.snapshotSendParams().rtxPayloadType).toBe(
      ADDED_RTX_PT,
    );
    expect(sent.filter((pt) => pt !== ADDED_PT)).toEqual([]);
    expect(await outboundCodec(pc1.pc)).toMatchObject({
      mimeType: "video/H264",
      payloadType: ADDED_PT,
    });
    // Assert: 受信は offer した VP8 とその RTX だけで、H264 の PT は登録しない
    expect(mimeTypes(pc1.transceiver.codecs)).toEqual([
      "video/vp8",
      "video/rtx",
    ]);
    expect(receivePayloadTypes(pc1.transceiver)).toEqual([VP8_PT, VP8_RTX_PT]);
    await expectSessionContinues(pc1.pc, pc2.pc);
    await closeAll(pc1.pc, pc2.pc);
  });

  test("pranswer が追加した H264 は pranswer の間だけ送信 codec になり、追加のない answer で VP8 に戻る", async () => {
    // Arrange: pc1 は VP8 だけを offer し、pc1 に届く pranswer の先頭に H264 を足す
    const pc1 = videoPeer();
    const pc2 = videoPeer();
    pc1.transceiver.setCodecPreferences(vp8Only);
    await pc1.pc.setLocalDescription(await pc1.pc.createOffer());
    await pc2.pc.setRemoteDescription(pc1.pc.localDescription!);
    const answer = (await pc2.pc.createAnswer()).sdp;
    await pc2.pc.setLocalDescription({ type: "pranswer", sdp: answer });

    // Act: H264 を足した pranswer を適用する
    await pc1.pc.setRemoteDescription({
      type: "pranswer",
      sdp: addCodecs(answer, 0, addedH264),
    });

    // Assert: pranswer の間は H264 で送信し、受信は VP8 だけ
    expect(pc1.transceiver.sender.codec?.mimeType).toBe("video/H264");
    expect(pc1.transceiver.sender.getParameters().codecs[0].mimeType).toBe(
      "video/H264",
    );
    expect(mimeTypes(pc1.transceiver.codecs)).toEqual(["video/vp8"]);
    expect(receivePayloadTypes(pc1.transceiver)).not.toContain(ADDED_PT);

    // Act: H264 のない最終 answer を適用する
    await pc2.pc.setLocalDescription({ type: "answer", sdp: answer });
    await pc1.pc.setRemoteDescription({ type: "answer", sdp: answer });

    // Assert: 送信 codec と [[SendCodecs]] は VP8 に戻る
    expect(pc1.transceiver.sender.codec?.mimeType).toBe("video/VP8");
    expect(mimeTypes(pc1.transceiver.sendCodecs)).toEqual(["video/vp8"]);
    expect(mimeTypes(pc1.transceiver.sender.getParameters().codecs)).toEqual([
      "video/vp8",
    ]);
    await expectSessionContinues(pc1.pc, pc2.pc);
    await closeAll(pc1.pc, pc2.pc);
  });

  test("H264 で送信中のセッションの再 offer は受信集合を基準にし、H264 の PT を別 codec に使わない", async () => {
    // Arrange: answer が追加した H264 で送信しているセッション
    const pc1 = videoPeer();
    const pc2 = videoPeer();
    pc1.transceiver.setCodecPreferences(vp8Only);
    await (
      await negotiate(pc1.pc, pc2.pc, {
        mungeAnswer: (sdp) => addCodecs(sdp, 0, addedH264),
      })
    ).apply();
    expect(pc1.transceiver.sender.codec?.mimeType).toBe("video/H264");

    // Act: pc1 が再 offer を作る
    const offer = await pc1.pc.createOffer();

    // Assert: 再 offer は VP8 だけで、送信中の H264 の PT 63 / 62 を他の codec に割り当てない
    expect(offer.sdp).toMatch(/a=rtpmap:96 VP8\/90000/);
    expect(offer.sdp).not.toMatch(/a=rtpmap:6[23] /);
    exemptFromContinuation(
      pc1.pc,
      "the remote answer listed a codec pc2 never negotiated; the re-offer itself is the check",
    );
    await closeAll(pc1.pc, pc2.pc);
  });

  test("BUNDLE: 追加 codec の PT が別 m-line の受信 PT と同じでも、その m-line の受信 routing は変わらない", async () => {
    // Arrange: m-line 0 は VP8 (96)、m-line 1 は H264 (98) だけを offer する
    const pc1 = videoPeer();
    const pc2 = videoPeer();
    const second1 = pc1.pc.addTransceiver("video", { direction: "sendrecv" });
    const second2Track = pc2.track.clone();
    pc2.pc.addTrack(second2Track);
    pc1.transceiver.setCodecPreferences(vp8Only);
    second1.setCodecPreferences([{ mimeType: "video/H264", clockRate: 90000 }]);
    const { apply } = await negotiate(pc1.pc, pc2.pc, {
      // m-line 0 の answer に、m-line 1 の H264 と同じ PT 98 の H264 を足す
      mungeAnswer: (sdp) =>
        addCodecs(sdp, 0, [
          { payloadType: 98, rtpmap: "H264/90000", fmtp: H264_FMTP },
        ]),
    });

    // Act: answer を適用する
    await apply();

    // Assert: m-line 0 は H264 で送信するが受信は VP8 だけ、m-line 1 の受信 PT は 98 のまま
    expect(pc1.transceiver.sender.codec?.payloadType).toBe(98);
    expect(receivePayloadTypes(pc1.transceiver)).toEqual([VP8_PT]);
    expect(receivePayloadTypes(second1)).toEqual([98]);
    expect(mimeTypes(second1.codecs)).toEqual(["video/h264"]);
    await expectSessionContinues(pc1.pc, pc2.pc);
    await closeAll(pc1.pc, pc2.pc);
  });
});

describe("RTCRtpSender.getParameters().codecs ([[SendCodecs]])", () => {
  test("answer / pranswer の適用前は空で、適用後は W3C の RTCRtpCodecParameters 辞書になる", async () => {
    // Arrange
    const pc1 = videoPeer([vp8(), rtx(VP8_RTX_PT, VP8_PT)]);
    const pc2 = videoPeer([vp8(), rtx(VP8_RTX_PT, VP8_PT)]);
    const codecsOf = (peer: typeof pc1) =>
      peer.transceiver.sender.getParameters().codecs;
    const seen: unknown[][] = [codecsOf(pc1)];

    // Act: createOffer / sLD(offer) / sRD(offer) / createAnswer のそれぞれで記録する
    const offer = await pc1.pc.createOffer();
    seen.push(codecsOf(pc1));
    await pc1.pc.setLocalDescription(offer);
    seen.push(codecsOf(pc1));
    await pc2.pc.setRemoteDescription(offer);
    seen.push(codecsOf(pc2));
    const answer = await pc2.pc.createAnswer();
    seen.push(codecsOf(pc2));

    // Assert: answer を適用するまでは常に空
    expect(seen).toEqual([[], [], [], [], []]);

    // Act: 両方で answer を適用する
    await pc2.pc.setLocalDescription(answer);
    await pc1.pc.setRemoteDescription(answer);

    // Assert: 辞書の形で、rtcpFeedback などの内部フィールドを含まない
    for (const peer of [pc1, pc2]) {
      expect(codecsOf(peer)).toEqual([
        { payloadType: VP8_PT, mimeType: "video/VP8", clockRate: 90000 },
        {
          payloadType: VP8_RTX_PT,
          mimeType: "video/rtx",
          clockRate: 90000,
          sdpFmtpLine: `apt=${VP8_PT}`,
        },
      ]);
    }
    await expectSessionContinues(pc1.pc, pc2.pc);
    await closeAll(pc1.pc, pc2.pc);
  });

  test("返り値を書き換えても sender の状態は変わらない", async () => {
    // Arrange
    const pc1 = videoPeer([vp8()]);
    const pc2 = videoPeer([vp8()]);
    await (await negotiate(pc1.pc, pc2.pc)).apply();
    const parameters = pc1.transceiver.sender.getParameters();

    // Act: 返り値の配列と要素を書き換える
    parameters.codecs[0].mimeType = "video/modified";
    parameters.codecs.push({
      payloadType: 1,
      mimeType: "video/x",
      clockRate: 1,
    });

    // Assert: 次の getParameters() と送信 codec は元のまま
    expect(pc1.transceiver.sender.getParameters().codecs).toEqual([
      { payloadType: VP8_PT, mimeType: "video/VP8", clockRate: 90000 },
    ]);
    expect(pc1.transceiver.sender.codec?.mimeType).toBe("video/VP8");
    expect(pc1.transceiver.sender.getParameters()).not.toBe(parameters);
    await expectSessionContinues(pc1.pc, pc2.pc);
    await closeAll(pc1.pc, pc2.pc);
  });
});

describe("setCodecPreferences() with W3C RTCRtpCodec dictionaries", () => {
  test("rtcpFeedback も sdpFmtpLine もない辞書を受け付け、offer に反映する", async () => {
    // Arrange
    const pc = videoPeer();

    // Act: W3C の RTCRtpCodec 辞書だけを渡す
    pc.transceiver.setCodecPreferences([
      { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: H264_FMTP },
      { mimeType: "video/VP8", clockRate: 90000 },
    ]);
    const offer = await pc.pc.createOffer();

    // Assert: preferences は rtcpFeedback が空、sdpFmtpLine が parameters になり、offer の順に反映される
    expect(pc.transceiver.codecPreferences).toMatchObject([
      { mimeType: "video/H264", rtcpFeedback: [], parameters: H264_FMTP },
      { mimeType: "video/VP8", rtcpFeedback: [] },
    ]);
    expect(offer.sdp).toMatch(/m=video \d+ \S+ 98 96\r\n/);
    await pc.pc.close();
  });
});

describe("remote answer codecs: review findings", () => {
  test("track source は送信集合だけを絞り、answer の VP8 を受信できる", async () => {
    // Arrange: source のない track で VP8 / H264 を offer し、offer の後に H264 固定の track へ replaceTrack する。
    // pc2 は VP8 だけを sendonly で answer する
    const pc1 = videoPeer();
    const pc2 = videoPeer([vp8()]);
    pc2.transceiver.direction = "sendonly";
    await pc1.pc.setLocalDescription(await pc1.pc.createOffer());
    const h264Track = new MediaStreamTrack({ kind: "video" });
    setTrackSourceCodecs(h264Track, [h264()]);
    await pc1.transceiver.sender.replaceTrack(h264Track);
    await pc2.pc.setRemoteDescription(pc1.pc.localDescription!);
    await pc2.pc.setLocalDescription(await pc2.pc.createAnswer());

    // Act: answer を適用する
    await pc1.pc.setRemoteDescription(pc2.pc.localDescription!);

    // Assert: 拒否されず、受信は VP8、方向は recvonly
    expect(mimeTypes(pc1.transceiver.codecs)).toEqual(["video/vp8"]);
    expect(receivePayloadTypes(pc1.transceiver)).toEqual([VP8_PT]);
    expect(pc1.transceiver.currentDirection).toBe("recvonly");
    await closeAll(pc1.pc, pc2.pc);
  });

  test("再 offer の answer に offer と共通の codec がなければ、旧セッションの受信 PT と経路が消える", async () => {
    // Arrange: VP8 で接続済みのセッションを pc1 が再 offer し、answer を H264 だけにする
    const pc1 = videoPeer();
    const pc2 = videoPeer();
    pc1.transceiver.setCodecPreferences(vp8Only);
    await (await negotiate(pc1.pc, pc2.pc)).apply();
    const ssrc = pc2.transceiver.sender.ssrc;
    const router = (
      pc1.pc as unknown as { router: { ssrcTable: Record<number, unknown> } }
    ).router;
    expect(receivePayloadTypes(pc1.transceiver)).toContain(VP8_PT);

    // Act: 共通の codec がない answer を適用する
    const { apply } = await negotiate(pc1.pc, pc2.pc, {
      mungeAnswer: (sdp) =>
        removePayloadTypes(addCodecs(sdp, 0, addedH264.slice(0, 1)), [
          VP8_PT,
          VP8_RTX_PT,
        ]),
    });
    await apply();

    // Assert: 受信集合は空で、receiver の decode table と router の SSRC 経路も旧セッションのものを残さない
    expect(pc1.transceiver.codecs).toEqual([]);
    expect(receivePayloadTypes(pc1.transceiver)).toEqual([]);
    expect(router.ssrcTable[ssrc]).not.toBe(pc1.transceiver.receiver);
    exemptFromContinuation(pc1.pc, "the answer left nothing to receive");
    await closeAll(pc1.pc, pc2.pc);
  });
});
