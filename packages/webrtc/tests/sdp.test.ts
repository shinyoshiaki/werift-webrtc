import {
  codecParametersFromString,
  codecParametersToString,
  descriptionIceOptions,
  GroupDescription,
  MediaDescription,
  parseIceOptions,
  rtcpAttributeFromSdp,
  rtcpAttributeToSdp,
  SDP_PARSE_LIMITS,
  SessionDescription,
} from "../src";
import { buildAudioSdp, rtcpLines } from "./sdpUtils";
import {
  buildAllPayloadTypesSdpWithoutRtcpMux,
  buildFingerprintAmplificationSdp,
  buildManyMediaFeedbackSdp,
  buildManySsrcSdp,
  buildOneMLineSdp,
  buildRtcpFbStarAttackSdp,
  chromeM131Offer,
  codecsOfDescription,
  expectedCodecsFromSdpTextOracle,
  firefox133Offer,
} from "./security/sdpLimitsUtils";

describe("sdp", () => {
  test("rtx", () => {
    const sdp = new SessionDescription();
    const media = new MediaDescription("video", 9, "UDP/TLS/RTP/SAVPF", [98]);
    media.ssrcGroup = [new GroupDescription("FID", ["ssrc", "rtx"])];
    sdp.media.push(media);

    const str = sdp.string;
    expect(SessionDescription.parse(str).media[0].ssrcGroup).toEqual([
      new GroupDescription("FID", ["ssrc", "rtx"]),
    ]);
  });

  describe("codecParametersFromString", () => {
    test("h264 parameters", () => {
      const params = codecParametersFromString(
        "packetization-mode:0;profile-level-id:42001f;level-asymmetry-allowed:0",
      );
      expect(params).toEqual({
        "level-asymmetry-allowed": 0,
        "packetization-mode": 0,
        "profile-level-id": "42001f",
      });
    });

    test("empty input does not create an empty parameter key", () => {
      expect(codecParametersFromString("")).toEqual({});
    });
  });

  describe("codecParametersToString", () => {
    test("keeps numeric zero and omits empty or undefined entries", () => {
      const parameters = codecParametersToString({
        "": "ignored",
        "packetization-mode": 0,
        ignored: undefined,
        "profile-level-id": "42e01f",
      });

      expect(parameters).toBe("packetization-mode=0;profile-level-id=42e01f");
      expect(codecParametersFromString(parameters!)["packetization-mode"]).toBe(
        0,
      );
    });
  });
});

describe("bundle-only", () => {
  // Firefox 157 の ICE restart offer の非tag m-line の形 (ticket 21a27c92 §2)。
  const offer = [
    "v=0",
    "o=- 1 2 IN IP4 0.0.0.0",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0 1",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "c=IN IP4 0.0.0.0",
    "a=mid:0",
    "a=rtpmap:96 VP8/90000",
    "m=video 0 UDP/TLS/RTP/SAVPF 96",
    "c=IN IP4 0.0.0.0",
    "a=bundle-only",
    "a=sendrecv",
    "a=mid:1",
    "a=rtpmap:96 VP8/90000",
    "",
  ].join("\r\n");

  test("a=bundle-only を読み、port 0 と一緒に書き戻す", () => {
    // Act: parse して文字列に戻す。
    const parsed = SessionDescription.parse(offer);
    const written = SessionDescription.parse(parsed.string);

    // Assert: 非tag だけが bundle-only で、書き戻しても port 0 + bundle-only のまま。
    expect(parsed.media.map((m) => [m.port, m.bundleOnly])).toEqual([
      [9, false],
      [0, true],
    ]);
    expect(written.media.map((m) => [m.port, m.bundleOnly])).toEqual([
      [9, false],
      [0, true],
    ]);
  });

  test("受け入れた bundle-only の m-line は内部の port に関わらず port 0 で書く", () => {
    // Arrange: BUNDLE に受け入れた状態 (SDPManager.acceptBundleOnlyMedia と同じ)。
    const parsed = SessionDescription.parse(offer);
    parsed.media[1].port = 9;
    parsed.media[1].acceptedBundleOnly = true;

    // Act: 文字列に戻す。
    const written = parsed.string;

    // Assert: 受け取ったときの m 行と a=bundle-only が残る。
    expect(written).toContain("m=video 0 UDP/TLS/RTP/SAVPF 96\r\n");
    expect(written).toContain("a=bundle-only\r\n");
  });
});

describe("ice-options", () => {
  test("parseIceOptions はスペース区切りのトークンに分解する", () => {
    // Act: 余分な空白や未指定を含む値を分解する
    const tokens = parseIceOptions("  trickle   ice2 ");
    const none = parseIceOptions(undefined);

    // Assert: 空トークンは含まない
    expect(tokens).toEqual(["trickle", "ice2"]);
    expect(none).toEqual([]);
  });

  test("descriptionIceOptions は session レベルの値を m-line に継承して集める", () => {
    // Arrange: session レベルにだけ ice2 を置いた SDP
    const sdp = [
      "v=0",
      "o=- 1 1 IN IP4 0.0.0.0",
      "s=-",
      "t=0 0",
      "a=ice-options:trickle ice2",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
      "c=IN IP4 0.0.0.0",
      "a=mid:0",
      "",
    ].join("\r\n");

    // Act: パースしてトークンを集める
    const description = SessionDescription.parse(sdp);

    // Assert: m-line も session の値を持ち、ice2 を判定できる
    expect(description.media[0].iceOptions).toBe("trickle ice2");
    expect(descriptionIceOptions(description)).toContain("ice2");
  });

  describe("a=rtcp (RFC 3605)", () => {
    test("アドレス省略形 a=rtcp:<port> をパースし、省略形のまま再シリアライズする", () => {
      // Arrange
      const sdp = buildAudioSdp({
        sessionHost: "192.0.2.10",
        mediaAttributes: ["a=rtcp:53020"],
      });

      // Act: パースして再シリアライズする
      const description = SessionDescription.parse(sdp);
      const media = description.media[0];
      const serialized = description.string;

      // Assert: port だけを持ち、host は継承値で埋めず undefined のまま
      expect(media.rtcpPort).toBe(53020);
      expect(media.rtcpHost).toBeUndefined();
      // Assert: アドレスを補わず a=rtcp:<port> のまま出力する
      expect(rtcpLines(serialized)).toEqual(["a=rtcp:53020"]);
    });

    test.each([
      ["IPv4", "a=rtcp:53020 IN IP4 192.0.2.1", "192.0.2.1"],
      ["IPv6", "a=rtcp:53020 IN IP6 2001:db8::1", "2001:db8::1"],
    ])("アドレス付き形式 (%s) を round trip する", (_, line, host) => {
      // Arrange
      const sdp = buildAudioSdp({
        sessionHost: "192.0.2.10",
        mediaAttributes: [line],
      });

      // Act: パースして再シリアライズする
      const description = SessionDescription.parse(sdp);
      const media = description.media[0];

      // Assert: port と host を保持し、同じ行を出力する
      expect(media.rtcpPort).toBe(53020);
      expect(media.rtcpHost).toBe(host);
      expect(rtcpLines(description.string)).toEqual([line]);
    });

    test.each([
      {
        name: "media-level の c= だけ",
        sessionHost: undefined,
        mediaHost: "192.0.2.20",
        expected: "192.0.2.20",
      },
      {
        name: "session-level の c= だけ",
        sessionHost: "192.0.2.10",
        mediaHost: undefined,
        expected: "192.0.2.10",
      },
      {
        name: "両方 (media-level が優先)",
        sessionHost: "192.0.2.10",
        mediaHost: "192.0.2.20",
        expected: "192.0.2.20",
      },
    ])(
      "省略時の有効 RTCP アドレスは c= から解決できる: $name",
      ({ sessionHost, mediaHost, expected }) => {
        // Arrange
        const sdp = buildAudioSdp({
          sessionHost,
          mediaHost,
          mediaAttributes: ["a=rtcp:53020"],
        });

        // Act: パースする
        const description = SessionDescription.parse(sdp);
        const media = description.media[0];

        // Assert: rtcpHost は undefined のまま、RFC 3605 の継承規則で有効アドレスが決まる
        expect(media.rtcpHost).toBeUndefined();
        expect(media.rtcpHost ?? media.host ?? description.host).toBe(expected);
      },
    );

    test("a=rtcp なしの a=rtcp-mux を保持する", () => {
      // Arrange
      const sdp = buildAudioSdp({
        sessionHost: "192.0.2.10",
        mediaAttributes: ["a=rtcp-mux"],
      });

      // Act: パースして再シリアライズする
      const description = SessionDescription.parse(sdp);
      const media = description.media[0];

      // Assert: rtcp-mux だけを持ち、再シリアライズ後も消えない
      expect(media.rtcpMux).toBe(true);
      expect(media.rtcpPort).toBeUndefined();
      expect(rtcpLines(description.string)).toEqual(["a=rtcp-mux"]);
    });

    test("werift が生成する a=rtcp:9 IN IP4 0.0.0.0 + a=rtcp-mux を round trip する", () => {
      // Arrange
      const sdp = buildAudioSdp({
        mediaHost: "0.0.0.0",
        mediaAttributes: ["a=rtcp:9 IN IP4 0.0.0.0", "a=rtcp-mux"],
      });

      // Act: パースして再シリアライズする
      const description = SessionDescription.parse(sdp);

      // Assert: 順序 (a=rtcp → a=rtcp-mux) も含めて同じ行を出力する
      expect(rtcpLines(description.string)).toEqual([
        "a=rtcp:9 IN IP4 0.0.0.0",
        "a=rtcp-mux",
      ]);
    });

    test.each([
      "",
      "abc",
      "0",
      "65536",
      "-1",
      "53020 IN",
      "53020 IN IP4",
      "53020 IN IP5 1.2.3.4",
      "53020 XX IP4 1.2.3.4",
      "53020 IN IP4 1.2.3.4 extra",
      "abc IN IP4 1.2.3.4",
    ])("malformed な a=rtcp:%j は行の内容を含むエラーになる", (value) => {
      // Arrange
      const sdp = buildAudioSdp({
        sessionHost: "192.0.2.10",
        mediaAttributes: [`a=rtcp:${value}`],
      });

      // Act / Assert: パースが a=rtcp の値を含むメッセージで失敗する
      expect(() => SessionDescription.parse(sdp)).toThrow(
        `invalid a=rtcp attribute: ${JSON.stringify(value)}`,
      );
    });

    test("rtcpAttributeFromSdp / rtcpAttributeToSdp は境界値の port を扱える", () => {
      // Act: 境界値をパースする
      const min = rtcpAttributeFromSdp("1");
      const max = rtcpAttributeFromSdp("65535 IN IP4 192.0.2.1");

      // Assert: 1 と 65535 は有効で、生成は入力と一致する
      expect(min).toEqual({ port: 1 });
      expect(max).toEqual({
        port: 65535,
        host: "192.0.2.1",
        addrType: "IP4",
      });
      expect(rtcpAttributeToSdp(min)).toBe("1");
      expect(rtcpAttributeToSdp(max)).toBe("65535 IN IP4 192.0.2.1");
    });

    test.each([
      "a=rtcp:53020 IN IP4 host.example.com",
      "a=rtcp:53020 IN IP6 host.example.com",
    ])("ホスト名を含む %s は addrtype を保ったまま round trip する", (line) => {
      // Arrange: ホスト名のアドレス付き a=rtcp を含む SDP
      const sdp = buildAudioSdp({
        sessionHost: "192.0.2.1",
        mediaAttributes: [line],
      });

      // Act: パースして再シリアライズする
      const serialized = SessionDescription.parse(sdp).string;

      // Assert: addrtype もアドレスも入力と同じ
      expect(rtcpLines(serialized)).toEqual([line]);
    });
  });
});

describe("a=rid restrictions (RFC 8851)", () => {
  const offer = [
    "v=0",
    "o=- 1 2 IN IP4 0.0.0.0",
    "s=-",
    "t=0 0",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "c=IN IP4 0.0.0.0",
    "a=mid:0",
    "a=rtpmap:96 VP8/90000",
    "a=rid:high send max-width=1280;max-height=720",
    "a=rid:low send",
    "a=simulcast:send high;low",
    "",
  ].join("\r\n");

  test("a=rid の方向と制約を分けて読み、書き戻すと元の行になる", () => {
    // Act: parse して文字列に戻す。
    const parsed = SessionDescription.parse(offer);
    const written = parsed.string;

    // Assert: 方向は send だけで、制約は restrictions に入り、制約のない RID には付かない。
    expect(
      parsed.media[0].simulcastParameters.map(
        ({ rid, direction, restrictions }) => ({
          rid,
          direction,
          restrictions,
        }),
      ),
    ).toEqual([
      {
        rid: "high",
        direction: "send",
        restrictions: "max-width=1280;max-height=720",
      },
      { rid: "low", direction: "send", restrictions: undefined },
    ]);
    // Assert: 書き戻した a=rid 行は元と同じ。
    expect(written).toContain(
      "a=rid:high send max-width=1280;max-height=720\r\n",
    );
    expect(written).toContain("a=rid:low send\r\n");
  });
});

describe("SDP_PARSE_LIMITS (SEC-05: a=rtpmap × a=rtcp-fb:*)", () => {
  const expectOperationError = (sdp: string, message: RegExp) => {
    let error: unknown;
    try {
      SessionDescription.parse(sdp);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe("OperationError");
    expect((error as DOMException).message).toMatch(message);
  };

  test("監査の PoC (同じ rtpmap 12,000 行 × rtcp-fb:* 12,000 行) を短時間・小さいヒープで上限内に正規化する", () => {
    // Arrange
    const sdp = buildRtcpFbStarAttackSdp(12_000);
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();

    // Act: 同じ内容の rtpmap の重複は 1 個の codec を更新するだけ (libwebrtc と同じ)
    const description = SessionDescription.parse(sdp);

    // Assert: codec 1 個に、互いに異なる feedback 12,000 個が 1 回ずつ付く
    const elapsed = performance.now() - started;
    const heapGrowth = process.memoryUsage().heapUsed - heapBefore;
    const codecs = description.media[0].rtp.codecs;
    expect(codecs).toHaveLength(1);
    expect(codecs[0].rtcpFeedback).toHaveLength(12_000);
    expect(heapGrowth).toBeLessThan(50 * 1024 * 1024);
    expect(elapsed).toBeLessThan(2_000);
  });

  test("同じ PT で encoding name の違う rtpmap の重複 (PoC の変形) は例外になる", () => {
    // Act / Assert: 2 行目の rtpmap で OperationError
    expectOperationError(
      buildRtcpFbStarAttackSdp(12_000, { conflictingCodecNames: true }),
      /Duplicate a=rtpmap for payload type 96 with a conflicting encoding name/,
    );
  });

  test("PT 0〜127 の 128 codec (rtcp-mux なし) に異なる rtcp-fb:* を 100 行書くと、各 codec に 100 個すべて付く", () => {
    // Act
    const description = SessionDescription.parse(
      buildAllPayloadTypesSdpWithoutRtcpMux(100),
    );

    // Assert: libwebrtc と同じく、異なる feedback は codec ごとの数で切り捨てない
    const codecs = description.media[0].rtp.codecs;
    expect(codecs).toHaveLength(128);
    for (const codec of codecs) {
      expect(codec.rtcpFeedback.map((fb) => fb.type)).toEqual(
        [...Array(100).keys()].map((i) => `f${i}`),
      );
    }
  });

  test("同じ rtcp-fb:* を 4 MiB 近く繰り返しても、128 codec の m-line を短時間で解析する", () => {
    // Arrange: 2 回目以降の同じ rtcp-fb:* は codec を走査せずに捨てる
    const base = buildAllPayloadTypesSdpWithoutRtcpMux(0);
    const repeats = Math.floor(
      (SDP_PARSE_LIMITS.maxSdpBytes - Buffer.byteLength(base)) /
        "a=rtcp-fb:* nack\r\n".length,
    );
    const sdp = base + "a=rtcp-fb:* nack\r\n".repeat(repeats);
    const started = performance.now();

    // Act
    const codecs = SessionDescription.parse(sdp).media[0].rtp.codecs;

    // Assert: 各 codec に nack が 1 個だけ付き、2 秒以内に終わる
    expect(repeats).toBeGreaterThan(200_000);
    expect(codecs.every((c) => c.rtcpFeedback.length === 1)).toBe(true);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("rtcp-fb:* を繰り返した m-line を並べても description 全体の feedback 数の上限で例外になる", () => {
    // Arrange: 4 MiB 以内に約 1000 m-line × 4096 feedback
    const sdp = buildManyMediaFeedbackSdp(SDP_PARSE_LIMITS.maxSdpBytes);
    const heapBefore = process.memoryUsage().heapUsed;

    // Act / Assert: 上限名を含む OperationError、ヒープの増加は小さい
    expectOperationError(sdp, /maxRtcpFeedbackPerDescription \(262144/);
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(
      100 * 1024 * 1024,
    );
  });

  test("同じ rtcp-fb の重複と、rtcp-fb:* と個別 PT の重複は 1 個になる", () => {
    // Arrange
    const sdp = buildOneMLineSdp({
      fmt: [96, 97],
      attributes: [
        "a=rtpmap:96 VP8/90000",
        "a=rtpmap:97 rtx/90000",
        "a=rtcp-fb:96 nack",
        "a=rtcp-fb:96 nack",
        "a=rtcp-fb:* nack",
        "a=rtcp-fb:96 nack pli",
        "a=rtcp-fb:* nack pli",
        "a=rtcp-fb:* transport-cc",
      ],
    });

    // Act
    const [vp8, rtx] = SessionDescription.parse(sdp).media[0].rtp.codecs;

    // Assert: (type, parameter) ごとに 1 個、現れた順。rtcp-fb:* は全 codec に 1 個ずつ
    expect(vp8.rtcpFeedback).toEqual([
      { type: "nack", parameter: undefined },
      { type: "nack", parameter: "pli" },
      { type: "transport-cc", parameter: undefined },
    ]);
    expect(rtx.rtcpFeedback).toEqual([
      { type: "nack", parameter: undefined },
      { type: "nack", parameter: "pli" },
      { type: "transport-cc", parameter: undefined },
    ]);
  });

  test("大文字小文字だけが違う rtcp-fb は同じ feedback として 1 個になり、後続の異なる feedback はすべて残る", () => {
    // Arrange: nack / NACK、nack pli / Nack PLI を交互に並べ、別 feedback 40 個を後ろに置く
    const others = 40;
    const sdp = buildOneMLineSdp({
      fmt: [96],
      attributes: [
        "a=rtpmap:96 VP8/90000",
        "a=rtcp-fb:96 nack",
        "a=rtcp-fb:96 NACK",
        "a=rtcp-fb:* Nack",
        "a=rtcp-fb:96 nack pli",
        "a=rtcp-fb:96 nack PLI",
        "a=rtcp-fb:* NACK Pli",
        ...[...Array(others).keys()].map((i) => `a=rtcp-fb:96 f${i}`),
      ],
    });

    // Act
    const [vp8] = SessionDescription.parse(sdp).media[0].rtp.codecs;

    // Assert: 最初の表記で 1 個ずつ残り、後続の異なる feedback がすべて入る
    expect(vp8.rtcpFeedback).toHaveLength(2 + others);
    expect(vp8.rtcpFeedback.slice(0, 3)).toEqual([
      { type: "nack", parameter: undefined },
      { type: "nack", parameter: "pli" },
      { type: "f0", parameter: undefined },
    ]);
    expect(vp8.rtcpFeedback.at(-1)).toEqual({
      type: `f${others - 1}`,
      parameter: undefined,
    });
  });

  test.each(["128", "-1", "abc", "96x", "1000"])(
    "PT %s の rtpmap を受け付けない",
    (pt) => {
      // Act / Assert
      expectOperationError(
        buildOneMLineSdp({
          fmt: [96],
          attributes: [`a=rtpmap:${pt} VP8/90000`],
        }),
        /Invalid a=rtpmap payload type .*0-127/,
      );
    },
  );

  test("PT 0 と 127 の rtpmap は受け付ける", () => {
    // Act
    const codecs = SessionDescription.parse(
      buildOneMLineSdp({
        fmt: [0, 127],
        attributes: ["a=rtpmap:0 V0/90000", "a=rtpmap:127 V127/90000"],
      }),
    ).media[0].rtp.codecs;

    // Assert
    expect(codecs.map((c) => c.payloadType)).toEqual([0, 127]);
  });

  test.each([
    ["a=fmtp:100 apt=96", /a=fmtp for payload type 100 without a=rtpmap/],
    ["a=rtcp-fb:100 nack", /a=rtcp-fb for payload type 100 without a=rtpmap/],
    ["a=fmtp:abc x=1", /Invalid a=fmtp payload type "abc"/],
    ["a=rtcp-fb:200 nack", /Invalid a=rtcp-fb payload type "200"/],
    ["a=rtcp-fb:96", /a=rtcp-fb without a feedback type/],
  ])(
    "rtpmap のない PT や 0〜127 外の PT を指す %s は libwebrtc と同じく拒否する",
    (line, message) => {
      // Act / Assert: TypeError ではなく OperationError で拒否する
      expectOperationError(
        buildOneMLineSdp({
          fmt: [96, 100],
          attributes: ["a=rtpmap:96 VP8/90000", line],
        }),
        message,
      );
    },
  );

  test("fmt リストにある静的 audio PT (0〜18) は rtpmap がなくても a=fmtp / a=rtcp-fb を無視して受け付ける", () => {
    // Arrange: libwebrtc は静的 PT の codec を表から作る。werift は codec を作らない
    const sdp = buildOneMLineSdp({
      kind: "audio",
      fmt: [111, 0],
      attributes: [
        "a=rtpmap:111 opus/48000/2",
        "a=fmtp:0 x=1",
        "a=rtcp-fb:0 nack",
        "a=rtcp-fb:111 transport-cc",
      ],
    });

    // Act
    const codecs = SessionDescription.parse(sdp).media[0].rtp.codecs;

    // Assert: opus だけが残り、PT 0 の行は捨てる
    expect(codecs.map((c) => c.payloadType)).toEqual([111]);
    expect(codecs[0].rtcpFeedback).toEqual([
      { type: "transport-cc", parameter: undefined },
    ]);
  });

  test("静的 audio PT の例外は audio の 0〜18 だけで、audio の 19 と video の 0 の rtpmap のない a=fmtp は拒否する", () => {
    // Arrange: 18 (G729) は libwebrtc の静的 codec 表の最後。19 は表にない。video には静的 codec がない
    const audio18 = buildOneMLineSdp({
      kind: "audio",
      fmt: [111, 18],
      attributes: ["a=rtpmap:111 opus/48000/2", "a=fmtp:18 annexb=no"],
    });
    const audio19 = buildOneMLineSdp({
      kind: "audio",
      fmt: [111, 19],
      attributes: ["a=rtpmap:111 opus/48000/2", "a=fmtp:19 x=1"],
    });
    const video0 = buildOneMLineSdp({
      fmt: [96, 0],
      attributes: ["a=rtpmap:96 VP8/90000", "a=fmtp:0 x=1"],
    });

    // Act / Assert: 18 は無視して opus だけが残る
    expect(
      SessionDescription.parse(audio18).media[0].rtp.codecs.map(
        (c) => c.payloadType,
      ),
    ).toEqual([111]);
    // Act / Assert: 19 と video の 0 は rtpmap のない PT として拒否する
    expectOperationError(
      audio19,
      /a=fmtp for payload type 19 without a=rtpmap/,
    );
    expectOperationError(video0, /a=fmtp for payload type 0 without a=rtpmap/);
  });

  test.each(["128", "-1", "abc"])(
    "RTP の m 行の fmt リストに PT %s があれば拒否する",
    (pt) => {
      // Act / Assert
      expectOperationError(
        buildOneMLineSdp({
          fmt: [96, pt],
          attributes: ["a=rtpmap:96 VP8/90000"],
        }),
        /Invalid m=video format .*0-127/,
      );
    },
  );

  test("m 行の fmt リストにない PT の rtpmap は無視する (libwebrtc と同じ)", () => {
    // Arrange
    const sdp = buildOneMLineSdp({
      fmt: [96],
      attributes: ["a=rtpmap:96 VP8/90000", "a=rtpmap:97 VP9/90000"],
    });

    // Act
    const codecs = SessionDescription.parse(sdp).media[0].rtp.codecs;

    // Assert
    expect(codecs.map((c) => c.payloadType)).toEqual([96]);
  });

  test("同じ PT の rtpmap の重複は、encoding name が大文字小文字だけ違うなら後の行で更新する", () => {
    // Arrange: audio は clock rate / channels が違っても後勝ち (libwebrtc の UpdateCodec)
    const sdp = buildOneMLineSdp({
      kind: "audio",
      fmt: [111],
      attributes: ["a=rtpmap:111 opus/48000/2", "a=rtpmap:111 OPUS/48000"],
    });

    // Act
    const codecs = SessionDescription.parse(sdp).media[0].rtp.codecs;

    // Assert: codec は 1 個で、後の行の内容になる
    expect(codecs).toHaveLength(1);
    expect(codecs[0]).toMatchObject({
      mimeType: "audio/OPUS",
      clockRate: 48000,
      channels: 1,
    });
  });

  test("video で同じ PT の rtpmap の clock rate が違えば拒否する", () => {
    // Act / Assert
    expectOperationError(
      buildOneMLineSdp({
        fmt: [96],
        attributes: ["a=rtpmap:96 VP8/90000", "a=rtpmap:96 vp8/45000"],
      }),
      /Duplicate a=rtpmap for payload type 96/,
    );
  });

  test.each([64, 95])(
    "a=rtcp-mux の m-line で PT %i の codec は RFC 5761 §4 に従い拒否する",
    (pt) => {
      // Act / Assert
      expectOperationError(
        buildOneMLineSdp({
          fmt: [pt],
          attributes: [`a=rtpmap:${pt} VP8/90000`],
        }),
        new RegExp(`Invalid payload type ${pt} .*a=rtcp-mux`),
      );
    },
  );

  test("PT 64〜95 は a=rtcp-mux のない m-line と port 0 の m-line では受け付け、63 / 96 は rtcp-mux でも受け付ける", () => {
    // Arrange
    const withoutMux = buildOneMLineSdp({
      rtcpMux: false,
      fmt: [64],
      attributes: ["a=rtpmap:64 VP8/90000"],
    });
    const rejectedMLine = buildOneMLineSdp({
      port: 0,
      fmt: [95],
      attributes: ["a=rtpmap:95 VP8/90000"],
    });
    const edges = buildOneMLineSdp({
      fmt: [63, 96],
      attributes: ["a=rtpmap:63 VP9/90000", "a=rtpmap:96 VP8/90000"],
    });

    // Act / Assert: どれも解析できる
    expect(
      SessionDescription.parse(withoutMux).media[0].rtp.codecs,
    ).toHaveLength(1);
    expect(
      SessionDescription.parse(rejectedMLine).media[0].rtp.codecs,
    ).toHaveLength(1);
    expect(SessionDescription.parse(edges).media[0].rtp.codecs).toHaveLength(2);
  });

  test("rtcp-fb の parameter は type より後ろの全部を保ち、書き戻すと元の行になる", () => {
    // Arrange: RFC 4585 / RFC 5104 の rtcp-fb-param は空白を含みうる
    const sdp = buildOneMLineSdp({
      fmt: [96],
      attributes: [
        "a=rtpmap:96 VP8/90000",
        "a=rtcp-fb:96 ccm tmmbr smaxpr=120",
      ],
    });

    // Act
    const description = SessionDescription.parse(sdp);

    // Assert
    expect(description.media[0].rtp.codecs[0].rtcpFeedback).toEqual([
      { type: "ccm", parameter: "tmmbr smaxpr=120" },
    ]);
    expect(description.string).toContain(
      "a=rtcp-fb:96 ccm tmmbr smaxpr=120\r\n",
    );
  });

  test("バイト数の上限を超える SDP を解析前に拒否し、上限ちょうどは受け付ける", () => {
    // Arrange: 上限ちょうどになるよう a=x 行で埋める
    const base = buildOneMLineSdp({
      fmt: [96],
      attributes: ["a=rtpmap:96 VP8/90000"],
    });
    const atLimit =
      base +
      "a=x:" +
      "z".repeat(SDP_PARSE_LIMITS.maxSdpBytes - Buffer.byteLength(base) - 4);
    expect(Buffer.byteLength(atLimit)).toBe(SDP_PARSE_LIMITS.maxSdpBytes);
    const sameLengthOverByBytes = atLimit.slice(0, -1) + "あ";
    expect(sameLengthOverByBytes.length).toBe(SDP_PARSE_LIMITS.maxSdpBytes);

    // Act / Assert: 上限ちょうどは解析でき、1 バイト超えると上限名を含む例外
    expect(SessionDescription.parse(atLimit).media).toHaveLength(1);
    expectOperationError(
      sameLengthOverByBytes,
      /maxSdpBytes \(4194304 bytes\)/,
    );
  });

  test.each([
    ["Chrome", chromeM131Offer],
    ["Firefox", firefox133Offer],
  ])(
    "%s の offer の codec / feedback / fmtp は SDP の記述どおりに解析される",
    (_, sdp) => {
      // Act
      const description = SessionDescription.parse(sdp);

      // Assert: SDP 文字列から素朴に作った期待値と一致し、再出力しても同じ結果になる
      const expected = expectedCodecsFromSdpTextOracle(sdp);
      expect(codecsOfDescription(description)).toEqual(expected);
      expect(expected.flat().some((c) => c.feedback.length >= 5)).toBe(true);
      expect(
        codecsOfDescription(SessionDescription.parse(description.string)),
      ).toEqual(expected);
    },
  );

  test("rtcp-fb:* だけの SDP (RFC 4585 §4.2) では全 codec に 1 個ずつ feedback が付く", () => {
    // Arrange
    const sdp = buildOneMLineSdp({
      fmt: [96, 97, 98],
      attributes: [
        "a=rtpmap:96 VP8/90000",
        "a=rtpmap:97 VP9/90000",
        "a=rtpmap:98 H264/90000",
        "a=rtcp-fb:* nack",
        "a=rtcp-fb:* nack pli",
        "a=rtcp-fb:* ccm fir",
      ],
    });

    // Act
    const codecs = SessionDescription.parse(sdp).media[0].rtp.codecs;

    // Assert
    for (const codec of codecs) {
      expect(
        codec.rtcpFeedback.map((fb) => `${fb.type} ${fb.parameter ?? ""}`),
      ).toEqual(["nack ", "nack pli", "ccm fir"]);
    }
  });

  test("a=fingerprint は session と m-line それぞれ上限まで受け付け、超えると拒否する", () => {
    // Arrange
    const limit = SDP_PARSE_LIMITS.maxFingerprints;
    const withMediaFingerprints = (count: number) =>
      buildOneMLineSdp({
        fmt: [96],
        attributes: [
          "a=rtpmap:96 VP8/90000",
          ...Array(count).fill("a=fingerprint:sha-1 AA"),
        ],
      });

    // Act: session も m-line も上限ちょうど
    const atLimit = SessionDescription.parse(
      buildFingerprintAmplificationSdp(limit, 2),
    );
    const mediaAtLimit = SessionDescription.parse(
      withMediaFingerprints(limit - 1),
    );

    // Assert: 上限内は全部残る (m-line は session の 1 個 + 自分の分)
    expect(atLimit.dtlsFingerprints).toHaveLength(limit);
    expect(atLimit.media[0].dtlsParams!.fingerprints).toHaveLength(limit);
    expect(mediaAtLimit.media[0].dtlsParams!.fingerprints).toHaveLength(limit);
    // Act / Assert: どちらかの段で上限を 1 つ超えると OperationError
    expectOperationError(
      buildFingerprintAmplificationSdp(limit + 1, 1),
      /SDP_PARSE_LIMITS\.maxFingerprints \(16 /,
    );
    expectOperationError(
      withMediaFingerprints(limit + 1),
      /SDP_PARSE_LIMITS\.maxFingerprints/,
    );
  });

  test("session の fingerprint × m-line の増幅形 (8000 × 8000) を小さいヒープで拒否する", () => {
    // Arrange: 約 240 KiB。修正前は m-line ごとに 8000 個を複製し 500 MB 超を保持した
    const sdp = buildFingerprintAmplificationSdp(8000, 8000);
    const heapBefore = process.memoryUsage().heapUsed;

    // Act / Assert: 解析の段階で上限により拒否する
    expectOperationError(sdp, /SDP_PARSE_LIMITS\.maxFingerprints/);
    // Assert: ほとんどメモリを使わない
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(50e6);
  });

  test("同じ SSRC の a=ssrc 行は 1 つの SsrcDescription にまとまり、多数の SSRC も線形に読む", () => {
    // Arrange
    const merged = buildOneMLineSdp({
      fmt: [96],
      attributes: [
        "a=rtpmap:96 VP8/90000",
        "a=ssrc:1 cname:a",
        "a=ssrc:2 cname:b",
        "a=ssrc:1 msid:s t",
      ],
    });
    const many = buildManySsrcSdp(100_000);

    // Act
    const ssrc = SessionDescription.parse(merged).media[0].ssrc;
    const started = performance.now();
    const manySsrc = SessionDescription.parse(many).media[0].ssrc;
    const elapsed = performance.now() - started;

    // Assert: 現れた順に SSRC ごと 1 個、属性は同じ SSRC にまとまる
    expect(ssrc.map((info) => [info.ssrc, info.cname, info.msid])).toEqual([
      [1, "a", "s t"],
      [2, "b", undefined],
    ]);
    // Assert: 10 万 SSRC (約 2 MiB) を数秒かけずに読む。修正前は行ごとの線形探索で二乗だった
    expect(manySsrc).toHaveLength(100_000);
    expect(elapsed).toBeLessThan(3000);
  });
});
