import { afterEach, vi } from "vitest";
import { MediaStreamTrack, useH264, useVP8 } from "../../../src";
import { setTrackSourceCodecs } from "../../../src/media/track";
import {
  exemptFromContinuation,
  expectSessionContinues,
} from "../../negotiation/harness/negotiationTransactionUtils";
import {
  ADDED_PT,
  ADDED_RTX_PT,
  addCodecs,
  addFeedback,
  captureSentPayloadTypes,
  closeAll,
  H264_FMTP,
  H264_PT,
  h264,
  keepWriting,
  mimeTypes,
  negotiate,
  outboundCodec,
  receivePayloadTypes,
  removePayloadTypes,
  renameCodec,
  rtx,
  sendFormatEpochOf,
  VP8_PT,
  VP8_RTX_PT,
  videoPeer,
  videoTransceiverPeer,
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

  describe("送信できない追加 codec は採用せず、offer と共通の VP8 で送信する", () => {
    const cases = [
      {
        name: "H264 を構成していない",
        pc1: () => videoPeer([vp8()]),
        fmtp: H264_FMTP,
      },
      {
        name: "track source が VP8 に固定されている",
        pc1: () => videoPeer([vp8(), h264()], [vp8()]),
        fmtp: H264_FMTP,
      },
      {
        name: "answer の H264 の profile が構成と非互換 (High と Constrained Baseline)",
        pc1: () =>
          videoPeer([
            vp8(),
            h264("profile-level-id=640c1f;packetization-mode=1"),
          ]),
        fmtp: H264_FMTP,
      },
      {
        name: "answer の H264 の packetization-mode が構成と非互換",
        pc1: () => videoPeer([vp8(), h264()]),
        fmtp: "profile-level-id=42e01f;packetization-mode=0",
      },
    ];
    test.each(cases)("$name", async ({ pc1: createPc1, fmtp }) => {
      // Arrange: pc1 は VP8 だけを offer し、pc1 に届く answer の先頭に H264 を足す
      const pc1 = createPc1();
      const pc2 = videoPeer();
      pc1.transceiver.setCodecPreferences(vp8Only);
      const { apply } = await negotiate(pc1.pc, pc2.pc, {
        mungeAnswer: (sdp) =>
          addCodecs(sdp, 0, [
            { payloadType: ADDED_PT, rtpmap: "H264/90000", fmtp },
          ]),
      });

      // Act: answer を適用する
      await apply();

      // Assert: 送信も受信も VP8 で、[[SendCodecs]] に H264 は入らない
      expect(mimeTypes(pc1.transceiver.sendCodecs)).toEqual(["video/vp8"]);
      expect(mimeTypes(pc1.transceiver.codecs)).toEqual(["video/vp8"]);
      expect(pc1.transceiver.sender.codec?.mimeType).toBe("video/VP8");
      expect(mimeTypes(pc1.transceiver.sender.getParameters().codecs)).toEqual([
        "video/vp8",
      ]);
      await expectSessionContinues(pc1.pc, pc2.pc);
      await closeAll(pc1.pc, pc2.pc);
    });
  });

  test("offer と共通の codec がない answer (WPT additional-codecs) を受け入れて H264 で送信し、受信経路は登録しない", {
    timeout: 20_000,
  }, async () => {
    // Arrange: pc1 は VP8 だけを offer し、pc1 に届く answer を (WPT と同じく) H264 だけにする。
    // pc2 は自分の answer どおり VP8 で送る
    const pc1 = videoPeer();
    const pc2 = videoPeer();
    pc1.transceiver.setCodecPreferences(vp8Only);
    const sent = captureSentPayloadTypes(pc1.transceiver);
    const pc2Sent = captureSentPayloadTypes(pc2.transceiver);
    let pc1Received = 0;
    pc1.pc.onTrack.subscribe((track) =>
      track.onReceiveRtp.subscribe(() => pc1Received++),
    );
    const { apply } = await negotiate(pc1.pc, pc2.pc, {
      mungeAnswer: (sdp) =>
        removePayloadTypes(addCodecs(sdp, 0, addedH264.slice(0, 1)), [VP8_PT]),
    });

    // Act: H264 だけの answer を適用し、両方向に RTP を流す
    await apply();
    const stops = [keepWriting(pc1.track), keepWriting(pc2.track)];
    await waitConnected(pc1.pc, pc2.pc);
    await waitUntil(() => sent.length > 5 && pc2Sent.length > 5);
    stops.forEach((stop) => stop());

    // Assert: pc1 は H264 で送信する
    expect(mimeTypes(pc1.transceiver.sendCodecs)).toEqual(["video/h264"]);
    expect(new Set(sent)).toEqual(new Set([ADDED_PT]));
    expect(await outboundCodec(pc1.pc)).toMatchObject({
      mimeType: "video/H264",
    });
    expect(pc1.transceiver.currentDirection).toBe("sendrecv");
    // Assert: pc1 は受信 codec も受信経路も持たず、pc2 が送る VP8 は pc1 の track に届かない
    expect(pc1.transceiver.codecs).toEqual([]);
    expect(receivePayloadTypes(pc1.transceiver)).toEqual([]);
    expect(new Set(pc2Sent)).toEqual(new Set([VP8_PT]));
    expect(pc1Received).toBe(0);
    await expectSessionContinues(pc1.pc, pc2.pc);
    await closeAll(pc1.pc, pc2.pc);
  });

  test("構成済みの codec と MIME が 1 つも一致しない answer は InvalidAccessError で、状態を変えずに正しい answer で接続できる (#705)", async () => {
    // Arrange: pc1 に届く answer の VP8 を未知の codec に置き換える
    const pc1 = videoPeer([vp8()]);
    const pc2 = videoPeer([vp8()]);
    const { answer } = await negotiate(pc1.pc, pc2.pc);
    const offered = pc1.transceiver.pendingLocalOfferCodecs;

    // Act: 不正な answer を適用する
    const act = pc1.pc.setRemoteDescription({
      type: "answer",
      sdp: renameCodec(answer, "VP8"),
    });

    // Assert: InvalidAccessError で、signaling state・offer の codec・送信 codec は変わらない
    await expect(act).rejects.toMatchObject({ name: "InvalidAccessError" });
    expect(pc1.pc.signalingState).toBe("have-local-offer");
    expect(pc1.pc.remoteDescription).toBeNull();
    expect(pc1.transceiver.pendingLocalOfferCodecs).toBe(offered);
    expect(pc1.transceiver.sender.getParameters().codecs).toEqual([]);
    // Assert: 正しい answer で交渉を続けられる
    await pc1.pc.setRemoteDescription({ type: "answer", sdp: answer });
    await expectSessionContinues(pc1.pc, pc2.pc);
    await closeAll(pc1.pc, pc2.pc);
  });

  test("source が VP8 に固定された track で H264 だけの answer は NotSupportedError で、状態を変えずに正しい answer で接続できる", async () => {
    // Arrange: pc1 は VP8 に固定された track を送り、pc1 に届く answer を H264 だけにする
    const pc1 = videoPeer([vp8(), h264()], [vp8()]);
    const pc2 = videoPeer();
    const { answer } = await negotiate(pc1.pc, pc2.pc);
    const h264Only = renameCodec(
      addCodecs(answer, 0, addedH264.slice(0, 1)),
      "VP8",
    );

    // Act: H264 だけの answer を適用する
    const act = pc1.pc.setRemoteDescription({ type: "answer", sdp: h264Only });

    // Assert: NotSupportedError で、signaling state と送信 codec は変わらない
    await expect(act).rejects.toMatchObject({ name: "NotSupportedError" });
    expect(pc1.pc.signalingState).toBe("have-local-offer");
    expect(pc1.transceiver.sender.getParameters().codecs).toEqual([]);
    // Assert: 正しい answer で交渉を続けられる
    await pc1.pc.setRemoteDescription({ type: "answer", sdp: answer });
    expect(pc1.transceiver.sender.codec?.mimeType).toBe("video/VP8");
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

  test("H264 を追加した pranswer の rollback で、送信 codec・[[SendCodecs]]・offer の codec が交渉前に戻る", async () => {
    // Arrange: 接続済みの VP8 セッションで、pc1 が再 offer し H264 を足した pranswer を適用する
    const pc1 = videoPeer();
    const pc2 = videoPeer();
    pc1.transceiver.setCodecPreferences(vp8Only);
    await (await negotiate(pc1.pc, pc2.pc)).apply();
    const before = {
      epoch: sendFormatEpochOf(pc1.transceiver),
      sendCodec: pc1.transceiver.sender.codec,
      parameters: pc1.transceiver.sender.getParameters().codecs,
      sendCodecs: pc1.transceiver.sendCodecs,
      codecs: pc1.transceiver.codecs,
    };
    await pc1.pc.setLocalDescription(await pc1.pc.createOffer());
    const offered = pc1.transceiver.pendingLocalOfferCodecs;
    await pc2.pc.setRemoteDescription(pc1.pc.localDescription!);
    const answer = (await pc2.pc.createAnswer()).sdp;
    await pc1.pc.setRemoteDescription({
      type: "pranswer",
      sdp: addCodecs(answer, 0, addedH264),
    });
    // Assert: 確定済みセッションの送信形式は pranswer では変わらない (確定は最終 answer)。
    // 送信 codec・send format epoch はそのままで、交渉結果 (transceiver.sendCodecs) だけが H264 を先頭にする
    expect(pc1.transceiver.sender.codec).toBe(before.sendCodec);
    expect(sendFormatEpochOf(pc1.transceiver)).toBe(before.epoch);
    expect(mimeTypes(pc1.transceiver.sendCodecs)[0]).toBe("video/h264");

    // Act: pranswer を rollback する
    await pc1.pc.setRemoteDescription({ type: "rollback" });

    // Assert: rollback は再 offer ごと戻し、送信 codec・[[SendCodecs]]・送受信 codec は交渉前の値になる
    expect(pc1.pc.signalingState).toBe("stable");
    expect(pc1.transceiver.sender.codec).toBe(before.sendCodec);
    expect(sendFormatEpochOf(pc1.transceiver)).toBe(before.epoch);
    expect(pc1.transceiver.sender.getParameters().codecs).toEqual(
      before.parameters,
    );
    expect(pc1.transceiver.sendCodecs).toEqual(before.sendCodecs);
    expect(pc1.transceiver.codecs).toEqual(before.codecs);
    expect(offered).toBeDefined();
    expect(pc1.transceiver.pendingLocalOfferCodecs).toBeUndefined();
    // Assert: pc2 も rollback して、交渉を続けられる
    await pc2.pc.setRemoteDescription({ type: "rollback" });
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
  const baseline = "profile-level-id=42e01f;packetization-mode=1";
  const high = "profile-level-id=640c1f;packetization-mode=1";
  const h264Of = (fmtp: string, payloadType?: number) =>
    h264(fmtp, payloadType);

  test("構成・offer が Constrained Baseline だけで answer が High だけなら、送受信できる format がないので拒否する", async () => {
    // Arrange: pc1 は Baseline の H264 だけを構成して offer し、pc1 に届く answer の H264 を High にする
    const pc1 = videoPeer([h264Of(baseline)]);
    const pc2 = videoPeer([h264Of(baseline)]);
    const { apply } = await negotiate(pc1.pc, pc2.pc, {
      mungeAnswer: (sdp) => sdp.replace(baseline, high),
    });

    const sendCodecsBefore = pc1.transceiver.sendCodecs;

    // Act: answer を適用する
    const act = apply();

    // Assert: 同じ MIME でも送信も受信もできない形式 (High) だけの answer は拒否し、offer の保留状態を変えない
    await expect(act).rejects.toMatchObject({ name: "InvalidAccessError" });
    expect(pc1.pc.signalingState).toBe("have-local-offer");
    expect(pc1.transceiver.sendCodecs).toBe(sendCodecsBefore);
    expect(pc1.transceiver.sender.getParameters().codecs).toEqual([]);
    exemptFromContinuation(pc1.pc, "the answer was rejected");
    await closeAll(pc1.pc, pc2.pc);
  });

  test("Baseline を offer し、構成済みの High を answer が先頭に足したら High で送信する", async () => {
    // Arrange: pc1 は Baseline と High を構成するが、offer は Baseline だけ (preferences)
    const pc1 = videoPeer([h264Of(baseline), h264Of(high, 100)]);
    const pc2 = videoPeer([h264Of(baseline)]);
    pc1.transceiver.setCodecPreferences([
      { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: baseline },
    ]);
    const { apply } = await negotiate(pc1.pc, pc2.pc, {
      mungeAnswer: (sdp) =>
        addCodecs(sdp, 0, [
          { payloadType: ADDED_PT, rtpmap: "H264/90000", fmtp: high },
        ]),
    });

    // Act: answer を適用する
    await apply();

    // Assert: 送信は answer の優先順で High、受信は offer した Baseline だけ
    expect(pc1.transceiver.sender.codec?.payloadType).toBe(ADDED_PT);
    expect(pc1.transceiver.sendCodecs.map((c) => c.parameters)).toEqual(
      expect.arrayContaining([high]),
    );
    expect(pc1.transceiver.codecs.map((c) => c.parameters)).toEqual([baseline]);
    await closeAll(pc1.pc, pc2.pc);
  });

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

  describe("受信専用 (direction: recvonly) に構成した codec は送信しない", () => {
    /** VP8 (`all`) と、受信専用の H264 を構成した peer。 */
    const recvonlyH264Codecs = () => [
      vp8(),
      useH264({
        payloadType: H264_PT,
        parameters: H264_FMTP,
        direction: "recvonly",
      }),
    ];
    const h264First = [
      { mimeType: "video/H264", clockRate: 90000 },
      { mimeType: "video/VP8", clockRate: 90000 },
    ];

    test("sendonly の offer (VP8 だけ) に answer が H264 を先頭に足しても、送信は VP8 のまま", async () => {
      // Arrange: pc1 は source 制約のない track を sendonly で送る。既存の方向フィルターで offer は VP8 だけになる
      const { pc: pc1, transceiver } = videoTransceiverPeer(
        recvonlyH264Codecs(),
        "sendonly",
      );
      const pc2 = videoPeer();
      const { apply, answer } = await negotiate(pc1, pc2.pc, {
        // pc1 に届く answer の先頭に、pc1 が受信専用に構成した H264 を足す
        mungeAnswer: (sdp) =>
          addCodecs(sdp, 0, [
            { payloadType: H264_PT, rtpmap: "H264/90000", fmtp: H264_FMTP },
          ]),
      });
      expect(answer).toMatch(new RegExp(`m=video \\d+ \\S+ ${H264_PT} `));

      // Act: answer を適用する
      await apply();

      // Assert: 送信 codec・[[SendCodecs]] の先頭は VP8 で、受信専用の H264 は送信集合に入らない
      expect(transceiver.sender.codec?.mimeType).toBe("video/VP8");
      expect(mimeTypes(transceiver.sendCodecs)).toEqual(["video/vp8"]);
      expect(mimeTypes(transceiver.sender.getParameters().codecs)).toEqual([
        "video/vp8",
      ]);
      await expectSessionContinues(pc1, pc2.pc);
      await closeAll(pc1, pc2.pc);
    });

    test("sendrecv で H264 を先頭にした answer は、H264 を受信し VP8 で送信する", async () => {
      // Arrange: sendrecv の offer は受信専用の H264 も含む。pc2 は H264 を優先して answer する
      const pc1 = videoPeer(recvonlyH264Codecs());
      const pc2 = videoPeer();
      pc2.transceiver.setCodecPreferences(h264First);
      const { apply } = await negotiate(pc1.pc, pc2.pc);

      // Act: answer を適用する
      await apply();

      // Assert: 受信は answer の順で H264 と VP8、送信は送信可能な VP8 だけ
      expect(mimeTypes(pc1.transceiver.codecs)).toEqual([
        "video/h264",
        "video/vp8",
      ]);
      expect(mimeTypes(pc1.transceiver.sendCodecs)).toEqual(["video/vp8"]);
      expect(pc1.transceiver.sender.codec?.mimeType).toBe("video/VP8");
      await expectSessionContinues(pc1.pc, pc2.pc);
      await closeAll(pc1.pc, pc2.pc);
    });

    test("受信専用の H264 だけの answer は受け入れて H264 を受信し、送信 codec は持たない", async () => {
      // Arrange: sendrecv の offer (VP8 と受信専用の H264) に、H264 だけの answer を返す
      const pc1 = videoPeer(recvonlyH264Codecs());
      const pc2 = videoPeer();
      const { apply } = await negotiate(pc1.pc, pc2.pc, {
        mungeAnswer: (sdp) => removePayloadTypes(sdp, [VP8_PT]),
      });

      // Act: answer を適用する
      await apply();

      // Assert: 受信は H264 だけで、送信集合と [[SendCodecs]] は空、sender は送信 codec を持たない
      expect(pc1.pc.signalingState).toBe("stable");
      expect(mimeTypes(pc1.transceiver.codecs)).toEqual(["video/h264"]);
      expect(pc1.transceiver.sendCodecs).toEqual([]);
      expect(pc1.transceiver.sender.getParameters().codecs).toEqual([]);
      expect(pc1.transceiver.sender.codec).toBeUndefined();
      exemptFromContinuation(pc1.pc, "the answer left nothing to send");
      await closeAll(pc1.pc, pc2.pc);
    });
  });

  test("RTCP feedback は構成と answer の積集合で、送信集合にも受信集合にも answer だけの feedback は残らない", async () => {
    // Arrange: pc1 の VP8 は feedback なしで、pc1 に届く answer が nack と transport-cc を指定する
    const noFeedback = useVP8({ payloadType: VP8_PT });
    noFeedback.rtcpFeedback = [];
    const pc1 = videoPeer([noFeedback]);
    const pc2 = videoPeer([vp8()]);
    const { apply } = await negotiate(pc1.pc, pc2.pc, {
      mungeAnswer: (sdp) => addFeedback(sdp, VP8_PT, ["nack", "transport-cc"]),
    });

    // Act: answer を適用する
    await apply();

    // Assert: 構成にない feedback は send / receive のどちらにも入らない
    expect(pc1.transceiver.sendCodecs[0].rtcpFeedback).toEqual([]);
    expect(pc1.transceiver.codecs[0].rtcpFeedback).toEqual([]);
    await expectSessionContinues(pc1.pc, pc2.pc);
    await closeAll(pc1.pc, pc2.pc);
  });
});
