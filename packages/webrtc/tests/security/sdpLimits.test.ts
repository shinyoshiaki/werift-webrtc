import { execFile } from "node:child_process";
import { join } from "node:path";

import {
  RTCPeerConnection,
  RTCRtpCodecParameters,
  SDP_PARSE_LIMITS,
  useOPUS,
  useVP8,
} from "../../src";
import {
  awaitMessage,
  connectPeerConnections,
  createLocalPeerConnection,
} from "../utils";
import {
  buildFingerprintAmplificationSdp,
  buildManyMediaFeedbackSdp,
  buildRtcpFbStarAttackSdp,
  createAutoPayloadAudioRed,
  createAutoPayloadVp8RtxCodecs,
  negotiateBetweenTwoWerifts,
} from "./sdpLimitsUtils";

describe("SEC-05 SDP parse limits through RTCPeerConnection", () => {
  test("攻撃 offer の setRemoteDescription は reject し、その後に同じ pc で offer / answer して通信できる", async () => {
    // Arrange
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUncaught);
    const offerer = createLocalPeerConnection();
    const answerer = createLocalPeerConnection();
    try {
      // Act: 内容の違う同 PT の rtpmap と rtcp-fb:* の PoC、feedback 総数の上限を超える offer
      const attacks = [
        buildRtcpFbStarAttackSdp(12_000, { conflictingCodecNames: true }),
        buildManyMediaFeedbackSdp(SDP_PARSE_LIMITS.maxSdpBytes),
      ];
      for (const sdp of attacks) {
        await expect(
          answerer.setRemoteDescription({ type: "offer", sdp }),
        ).rejects.toMatchObject({ name: "OperationError" });
        // Assert: 拒否した proposal は何も変えない
        expect(answerer.signalingState).toBe("stable");
        expect(answerer.remoteDescription).toBeNull();
        expect(answerer.getTransceivers()).toHaveLength(0);
      }

      // Act: 正常な offer / answer で接続し、新しい DataChannel でメッセージを送る
      await connectPeerConnections(offerer, answerer);
      const received = new Promise<string>((resolve) => {
        answerer.ondatachannel = ({ channel }) => {
          if (channel.label !== "after-attack") return;
          awaitMessage(channel).then((data) => resolve(data.toString()));
        };
      });
      const channel = offerer.createDataChannel("after-attack");
      await new Promise<void>((resolve) => {
        channel.onopen = () => resolve();
      });
      channel.send("hello");

      // Assert: 接続でき、メッセージが届き、捕捉されない例外も起きていない
      expect(answerer.connectionState).toBe("connected");
      expect(await received).toBe("hello");
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUncaught);
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });

  test("ヒープ 256 MB の子プロセスで攻撃 offer (N=12,000) を渡してもプロセスは終了しない", {
    timeout: 120_000,
  }, async () => {
    // Arrange
    const register = join(__dirname, "../../../../tools/node-ts/register.mjs");
    const child = join(__dirname, "sdpLimitsChild.ts");

    // Act: 修正前はこの offer 1 通でヒープを使い切って abort (exit 134) した
    const { code, stdout } = await new Promise<{
      code: number | null;
      stdout: string;
    }>((resolve) => {
      execFile(
        process.execPath,
        [
          "--max-old-space-size=256",
          "--no-warnings",
          "--import",
          register,
          child,
          "12000",
        ],
        { timeout: 110_000, maxBuffer: 1024 * 1024 },
        (error, stdout) =>
          resolve({
            code: error ? ((error as { code?: number }).code ?? 1) : 0,
            stdout,
          }),
      );
    });

    // Assert: 正常終了し、各 offer の結果が出ている
    expect(code).toBe(0);
    const results = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { name: string; result?: string });
    expect(results.map((r) => r.name)).toEqual([
      "identical",
      "conflicting",
      "manyMedia",
      "fingerprints",
      "done",
    ]);
    // Assert: 内容の違う rtpmap の重複と feedback 総数の超過は reject
    expect(results[1].result).toBe("rejected OperationError");
    expect(results[2].result).toBe("rejected OperationError");
    // Assert: session の fingerprint × m-line の増幅も reject
    expect(results[3].result).toBe("rejected OperationError");
  });
});

describe("SEC-05 own descriptions stay within SDP_PARSE_LIMITS", () => {
  const payloadTypesOf = (media: {
    rtp: { codecs: { payloadType: number }[] };
  }) => media.rtp.codecs.map((codec) => codec.payloadType);

  test("PT を明示しない codec が 33 個以上でも offer / answer が通り、PT は 0〜127 で重複しない", async () => {
    // Arrange: audio 1 + video 40 = 41 個 (修正前の割り当ては 96 + i で 128 以上を書いた)
    const codecs = {
      audio: [useOPUS()],
      video: createAutoPayloadVp8RtxCodecs(40),
    };

    // Act: 自分の offer を setLocalDescription し、相手の werift と answer まで進める
    const { offer, answer } = await negotiateBetweenTwoWerifts(codecs);

    // Assert: 全 codec が offer に載り、PT は 7 bit で audio / video を通して重複しない
    const offered = offer.media.flatMap(payloadTypesOf);
    expect(offered).toHaveLength(41);
    expect(offered.every((pt) => pt >= 0 && pt <= 127)).toBe(true);
    expect(new Set(offered).size).toBe(41);
    // Assert: 33 個目までは従来どおり 96 + i (既定構成の SDP は変わらない)
    expect(offered.slice(0, 32)).toEqual(
      [...Array(32).keys()].map((i) => 96 + i),
    );
    // Assert: 各 RTX の apt は直前の VP8 の PT を指す
    const video = offer.media[1].rtp.codecs;
    for (let i = 1; i < video.length; i += 2) {
      expect(video[i].parameters).toBe(`apt=${video[i - 1].payloadType}`);
    }
    // Assert: answer も同じ codec を受け入れる
    expect(answer.media[1].rtp.codecs).toHaveLength(40);
  });

  test("audio RED が 2 つあっても PT が重複せず、それぞれ直後の codec を冗長化先にする", async () => {
    // Arrange: 修正前はどちらの RED も PT 63 になり、2 つ目は解析で失われた
    const codecs = {
      audio: [
        createAutoPayloadAudioRed(),
        useOPUS(),
        createAutoPayloadAudioRed(),
        useOPUS({ parameters: "stereo=1" }),
      ],
    };

    // Act
    const { offer } = await negotiateBetweenTwoWerifts(codecs);

    // Assert: 4 codec が別々の PT で載り、RED の fmtp は直後の opus を指す
    const audio = offer.media[0].rtp.codecs;
    expect(audio.map((codec) => codec.name.toLowerCase())).toEqual([
      "red",
      "opus",
      "red",
      "opus",
    ]);
    expect(new Set(payloadTypesOf(offer.media[0])).size).toBe(4);
    expect(audio[0].payloadType).toBe(63);
    expect(audio[0].parameters).toBe(
      `${audio[1].payloadType}/${audio[1].payloadType}`,
    );
    expect(audio[2].parameters).toBe(
      `${audio[3].payloadType}/${audio[3].payloadType}`,
    );
  });

  test("PT を明示しない codec は 61 個まで構成でき、62 個目で RangeError になる", () => {
    // Act / Assert: 空き PT (96〜127 と 35〜63) をちょうど使い切る構成は作れる
    expect(
      () =>
        new RTCPeerConnection({
          codecs: { video: createAutoPayloadVp8RtxCodecs(61) },
        }),
    ).not.toThrow();
    // Act / Assert: 空きがなければ SDP を書く前の構成時点で拒否する
    expect(
      () =>
        new RTCPeerConnection({
          codecs: { video: createAutoPayloadVp8RtxCodecs(62) },
        }),
    ).toThrow(RangeError);
  });

  test("明示した PT が 0〜63 / 96〜127 の整数でなければ RangeError、同じ kind の別 codec と重なれば TypeError", () => {
    // Act / Assert: 7 bit を超える PT、非整数、rtcp-mux で使えない 64〜95 (RFC 5761 §4) は構成時に拒否する
    for (const payloadType of [128, -1, 96.5, 64, 95]) {
      expect(
        () =>
          new RTCPeerConnection({
            codecs: { video: [useVP8({ payloadType })] },
          }),
      ).toThrow(RangeError);
    }
    // Act / Assert: 境界の 63 と 96 は構成できる
    for (const payloadType of [63, 96]) {
      expect(
        () =>
          new RTCPeerConnection({
            codecs: { video: [useVP8({ payloadType })] },
          }),
      ).not.toThrow();
    }
    // Act / Assert: 同じ PT を別の codec に明示すると自分の parser が拒否するので構成時に拒否する
    expect(
      () =>
        new RTCPeerConnection({
          codecs: {
            video: [
              useVP8({ payloadType: 100 }),
              new RTCRtpCodecParameters({
                mimeType: "video/H264",
                clockRate: 90000,
                payloadType: 100,
              }),
            ],
          },
        }),
    ).toThrow(TypeError);
  });

  test("明示した PT と重なる自動割り当ては空いている PT に移る", async () => {
    // Arrange: 2 番目の codec の既定値 97 を 1 番目が明示している
    const codecs = {
      video: [
        useVP8({ payloadType: 97 }),
        new RTCRtpCodecParameters({ mimeType: "video/rtx", clockRate: 90000 }),
      ],
    };

    // Act
    const { offer } = await negotiateBetweenTwoWerifts(codecs);

    // Assert: RTX は 97 を避け、apt は明示した VP8 の 97 を指す
    const [vp8, rtx] = offer.media[0].rtp.codecs;
    expect(vp8.payloadType).toBe(97);
    expect(rtx.payloadType).not.toBe(97);
    expect(rtx.parameters).toBe("apt=97");
  });

  test("session の fingerprint を上限より多く持つ offer は setRemoteDescription で reject する", async () => {
    // Arrange
    const pc = new RTCPeerConnection({
      iceServers: [],
      iceUseDefaultStunServer: false,
    });
    try {
      // Act / Assert: 8000 × 8000 の増幅形は解析の段階で OperationError
      await expect(
        pc.setRemoteDescription({
          type: "offer",
          sdp: buildFingerprintAmplificationSdp(8000, 8000),
        }),
      ).rejects.toMatchObject({ name: "OperationError" });
      // Assert: negotiation の状態は変わらない
      expect(pc.signalingState).toBe("stable");
    } finally {
      await pc.close();
    }
  });

  test("規則に反する行を足した local offer の setLocalDescription は reject し、状態は変わらない", async () => {
    // Arrange: 自分の offer の末尾 (video m-line) に 7 bit を超える PT の rtcp-fb を足す (SDP munging)
    const pc = new RTCPeerConnection({
      iceServers: [],
      iceUseDefaultStunServer: false,
    });
    try {
      pc.addTransceiver("video");
      const offer = await pc.createOffer();
      const munged = `${offer.sdp}a=rtcp-fb:200 nack\r\n`;

      // Act / Assert: 解析の段階で OperationError
      await expect(
        pc.setLocalDescription({ type: "offer", sdp: munged }),
      ).rejects.toMatchObject({ name: "OperationError" });
      // Assert: negotiation の状態は変わらない
      expect(pc.signalingState).toBe("stable");
      expect(pc.localDescription).toBeNull();
    } finally {
      await pc.close();
    }
  });

  test("96 + i が 127 を超える codec は 96〜127 の空き、次に 35〜63 の空きを順に使う", async () => {
    // Arrange: video 41 個 (96 + i は 40 個目で 136)。96〜127 は先頭 32 個が使う
    const codecs = { video: createAutoPayloadVp8RtxCodecs(41) };

    // Act
    const { offer } = await negotiateBetweenTwoWerifts(codecs);

    // Assert: 33 個目以降は 35 から順に割り当てる (64〜95 は使わない)
    const offered = offer.media[0].rtp.codecs.map((c) => c.payloadType);
    expect(offered.slice(32)).toEqual([35, 36, 37, 38, 39, 40, 41, 42, 43]);

    // Act: 2 番目の codec の既定値 97 を明示 PT が使い、96〜127 にも 35〜63 にも空きがある
    const { offer: fallback } = await negotiateBetweenTwoWerifts({
      video: [
        useVP8({ payloadType: 97 }),
        new RTCRtpCodecParameters({ mimeType: "video/rtx", clockRate: 90000 }),
      ],
    });

    // Assert: 96〜127 の空き (96) を 35〜63 より先に使う
    expect(fallback.media[0].rtp.codecs[1].payloadType).toBe(96);
  });

  test("同じ kind で同じ codec に同じ PT を明示しても構成できる", () => {
    // Act / Assert: 同じ rtpmap / fmtp なら parser は 1 行として扱えるので受け付ける
    expect(
      () =>
        new RTCPeerConnection({
          codecs: {
            video: [useVP8({ payloadType: 100 }), useVP8({ payloadType: 100 })],
          },
        }),
    ).not.toThrow();
  });
});
