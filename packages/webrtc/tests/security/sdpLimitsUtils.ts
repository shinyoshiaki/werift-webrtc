/**
 * SDP 解析の上限 (SEC-05, `SDP_PARSE_LIMITS`) のテスト
 * (tests/sdp.test.ts, tests/security/sdpLimits.test.ts) で共有する Arrange 用ユーティリティ。
 */
import {
  type PeerConfig,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  SessionDescription,
  useVP8,
} from "../../src";

const SESSION_LINES = [
  "v=0",
  "o=- 1 1 IN IP4 0.0.0.0",
  "s=-",
  "t=0 0",
  "a=ice-ufrag:abcd",
  "a=ice-pwd:abcdefghijklmnopqrstuvwx",
  "a=fingerprint:sha-256 89:03:03:DE:79:84:D7:6E:2B:D4:42:F6:4E:95:7F:72:29:7C:75:77:EA:9C:82:4D:FD:FC:74:BD:A7:F2:95:F4",
  "a=setup:actpass",
];

/**
 * m-line 1 つの SDP (既定は video)。`fmt` は m 行の fmt リスト、`attributes` は
 * m-line の `a=` 行 (先頭の `a=` を含む)。`rtcpMux` が false なら `a=rtcp-mux`
 * を書かない (PT 64〜95 を使う SDP、RFC 5761 §4)。`port` は m 行の port。
 */
export function buildVideoSdp({
  fmt,
  attributes,
  rtcpMux = true,
  kind = "video",
  port = 9,
}: {
  fmt: (number | string)[];
  attributes: string[];
  rtcpMux?: boolean;
  kind?: "audio" | "video";
  port?: number;
}) {
  return [
    ...SESSION_LINES,
    `m=${kind} ${port} UDP/TLS/RTP/SAVPF ${fmt.join(" ")}`,
    "c=IN IP4 0.0.0.0",
    "a=mid:0",
    "a=sendrecv",
    ...(rtcpMux ? ["a=rtcp-mux"] : []),
    ...attributes,
    "",
  ].join("\r\n");
}

/**
 * 監査の PoC と同じ形の offer: 同じ PT の `a=rtpmap` を `n` 行と、
 * 互いに異なる `a=rtcp-fb:*` を `n` 行。修正前は n² 個の feedback を作った。
 * `conflicting` なら rtpmap ごとに codec 名を変える (同じ PT で内容の違う重複)。
 */
export function buildRtcpFbStarAttackSdp(
  n: number,
  { conflicting = false }: { conflicting?: boolean } = {},
) {
  const attributes: string[] = [];
  for (let i = 0; i < n; i++) {
    attributes.push(
      conflicting ? `a=rtpmap:96 V${i}/90000` : "a=rtpmap:96 VP8/90000",
    );
  }
  for (let i = 0; i < n; i++) attributes.push(`a=rtcp-fb:* x${i}`);
  return buildVideoSdp({ fmt: [96], attributes });
}

/**
 * PT 0〜127 の全部に rtpmap を書き、互いに異なる `a=rtcp-fb:*` を `feedback`
 * 行付けた SDP (PT 64〜95 を含むので `a=rtcp-mux` は書かない)
 */
export function buildAllPayloadTypesSdp(feedback: number) {
  const pts = [...Array(128).keys()];
  return buildVideoSdp({
    rtcpMux: false,
    fmt: pts,
    attributes: [
      ...pts.map((pt) => `a=rtpmap:${pt} V${pt}/90000`),
      ...[...Array(feedback).keys()].map((i) => `a=rtcp-fb:* f${i}`),
    ],
  });
}

/**
 * `buildAllPayloadTypesSdp(32)` と同じ m-line を、SDP 全体が `maxBytes` を
 * 超えない範囲で並べた SDP (feedback 総数の上限を試す)。
 */
export function buildManyMediaFeedbackSdp(maxBytes: number) {
  const pts = [...Array(128).keys()];
  const block = (mid: number) =>
    [
      `m=video 9 UDP/TLS/RTP/SAVPF ${pts.join(" ")}`,
      `a=mid:${mid}`,
      ...pts.map((pt) => `a=rtpmap:${pt} V${pt}/90000`),
      ...[...Array(32).keys()].map((i) => `a=rtcp-fb:* f${i}`),
    ].join("\r\n");
  const lines = [...SESSION_LINES];
  let size = lines.join("\r\n").length;
  for (let mid = 0; ; mid++) {
    const next = block(mid);
    if (size + next.length + 4 > maxBytes) break;
    lines.push(next);
    size += next.length + 2;
  }
  return lines.join("\r\n") + "\r\n";
}

/**
 * session 直下の `a=fingerprint` を `fingerprints` 行と、ICE / DTLS 属性のない
 * `m=` 行を `mLines` 行並べた SDP。修正前は m-line ごとに session の
 * fingerprint 配列を複製し、fingerprints × mLines 個の参照を持ち続けた
 * (`a=setup` があると m-line の DTLS パラメータが残る)。
 */
export function buildFingerprintAmplificationSdp(
  fingerprints: number,
  mLines: number,
) {
  return [
    "v=0",
    "o=- 1 1 IN IP4 0.0.0.0",
    "s=-",
    "t=0 0",
    "a=setup:actpass",
    ...Array(fingerprints).fill("a=fingerprint:a b"),
    ...Array(mLines).fill("m=a 9 X 0"),
    "",
  ].join("\r\n");
}

/** 互いに異なる SSRC の `a=ssrc` を `n` 行持つ audio m-line 1 つの SDP */
export function buildManySsrcSdp(n: number) {
  return [
    ...SESSION_LINES,
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "a=mid:0",
    "a=rtpmap:111 opus/48000/2",
    ...[...Array(n).keys()].map((i) => `a=ssrc:${i + 1} cname:c${i}`),
    "",
  ].join("\r\n");
}

/** payloadType を明示しない audio RED (冗長化先は直後の codec) */
export function createAudioRed() {
  return new RTCRtpCodecParameters({
    mimeType: "audio/red",
    clockRate: 48000,
    channels: 2,
  });
}

/**
 * payloadType を明示しない video codec を `count` 個 (VP8 と RTX を交互に)。
 * RTX の `apt` は直前の VP8 を指す。
 */
export function createAutoPayloadVideoCodecs(count: number) {
  return [...Array(count).keys()].map((i) =>
    i % 2 === 0
      ? useVP8()
      : new RTCRtpCodecParameters({ mimeType: "video/rtx", clockRate: 90000 }),
  );
}

/**
 * `codecs` を構成した 2 つの werift で offer / answer を最後まで進め、
 * offerer の offer の SessionDescription を返す (各段階で parse が通る)。
 */
export async function negotiateOwnOffer(codecs: PeerConfig["codecs"]) {
  const offerer = new RTCPeerConnection({
    codecs,
    iceServers: [],
    iceUseDefaultStunServer: false,
  });
  const answerer = new RTCPeerConnection({
    codecs,
    iceServers: [],
    iceUseDefaultStunServer: false,
  });
  try {
    if (codecs.audio?.length) offerer.addTransceiver("audio");
    if (codecs.video?.length) offerer.addTransceiver("video");
    const offer = await offerer.createOffer();
    await offerer.setLocalDescription(offer);
    await answerer.setRemoteDescription(offerer.localDescription!);
    await answerer.setLocalDescription(await answerer.createAnswer());
    await offerer.setRemoteDescription(answerer.localDescription!);
    return {
      offer: SessionDescription.parse(offerer.localDescription!.sdp),
      answer: SessionDescription.parse(answerer.localDescription!.sdp),
    };
  } finally {
    await Promise.all([offerer.close(), answerer.close()]);
  }
}

/**
 * 解析結果と比べる期待値を SDP の文字列から素朴に作る (実装とは独立のオラクル)。
 * m-line ごとに、rtpmap の順に codec を並べ、その PT または `*` の rtcp-fb を
 * 現れた順に (大文字小文字を区別せず同じ (type, parameter) は最初の表記で 1 回だけ。
 * parameter は type より後ろの全部)、fmtp を付ける。
 */
export function expectedCodecsFromSdpText(sdp: string) {
  return sdp
    .split("\r\nm=")
    .slice(1)
    .map((section) => {
      const lines = section.split("\r\n");
      const codecs = lines
        .filter((l) => l.startsWith("a=rtpmap:"))
        .map((l) => {
          const [pt, desc] = l.slice("a=rtpmap:".length).split(" ");
          return { payloadType: Number(pt), name: desc.split("/")[0] };
        });
      return codecs.map(({ payloadType, name }) => {
        const feedback: string[] = [];
        for (const l of lines) {
          if (!l.startsWith("a=rtcp-fb:")) continue;
          const [pt, type, ...param] = l.slice("a=rtcp-fb:".length).split(" ");
          const key = param.length ? `${type} ${param.join(" ")}` : type;
          if (
            (pt === "*" || Number(pt) === payloadType) &&
            !feedback.some((kept) => kept.toLowerCase() === key.toLowerCase())
          )
            feedback.push(key);
        }
        const fmtp = lines.find((l) => l.startsWith(`a=fmtp:${payloadType} `));
        return {
          payloadType,
          name,
          feedback,
          parameters: fmtp?.slice(`a=fmtp:${payloadType} `.length),
        };
      });
    });
}

/** 解析結果を `expectedCodecsFromSdpText` と同じ形にする */
export function codecsOfDescription(description: {
  media: {
    rtp: {
      codecs: {
        payloadType: number;
        name: string;
        parameters?: string;
        rtcpFeedback: { type: string; parameter?: string }[];
      }[];
    };
  }[];
}) {
  return description.media.map((media) =>
    media.rtp.codecs.map((codec) => ({
      payloadType: codec.payloadType,
      name: codec.name,
      feedback: codec.rtcpFeedback.map((fb) =>
        fb.parameter ? `${fb.type} ${fb.parameter}` : fb.type,
      ),
      parameters: codec.parameters,
    })),
  );
}

/** Chrome (M131 前後) の audio + video offer。rtcp-fb は PT ごとに書かれる */
export const chromeOffer = [
  "v=0",
  "o=- 4215775240449105457 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0 1",
  "a=extmap-allow-mixed",
  "a=msid-semantic: WMS",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8 13 110 126",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:Jw1S",
  "a=ice-pwd:x5iPZyBnPYW0X4Ou5bo2Kx0R",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 0C:76:5E:3B:4E:CE:93:2E:9D:CE:BF:5C:0A:8F:1B:59:7C:C8:24:4C:3C:F0:22:2D:69:6E:EE:4D:3E:7B:FA:9F",
  "a=setup:actpass",
  "a=mid:0",
  "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level",
  "a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
  "a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
  "a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid",
  "a=sendrecv",
  "a=msid:- 1b6f7f2e-8a4b-4f8e-9c7a-2f0d1e3c4b5a",
  "a=rtcp-mux",
  "a=rtcp-rsize",
  "a=rtpmap:111 opus/48000/2",
  "a=rtcp-fb:111 transport-cc",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  "a=rtpmap:63 red/48000/2",
  "a=fmtp:63 111/111",
  "a=rtpmap:9 G722/8000",
  "a=rtpmap:0 PCMU/8000",
  "a=rtpmap:8 PCMA/8000",
  "a=rtpmap:13 CN/8000",
  "a=rtpmap:110 telephone-event/48000",
  "a=rtpmap:126 telephone-event/8000",
  "a=ssrc:2812344569 cname:Pzu2z0B7+3LwMSoY",
  "a=ssrc:2812344569 msid:- 1b6f7f2e-8a4b-4f8e-9c7a-2f0d1e3c4b5a",
  "m=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103 104 105 106 107 108 109 127 125 39 40 45 46 98 99 100 101 112 113 116 117 118",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:Jw1S",
  "a=ice-pwd:x5iPZyBnPYW0X4Ou5bo2Kx0R",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 0C:76:5E:3B:4E:CE:93:2E:9D:CE:BF:5C:0A:8F:1B:59:7C:C8:24:4C:3C:F0:22:2D:69:6E:EE:4D:3E:7B:FA:9F",
  "a=setup:actpass",
  "a=mid:1",
  "a=extmap:14 urn:ietf:params:rtp-hdrext:toffset",
  "a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
  "a=extmap:13 urn:3gpp:video-orientation",
  "a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
  "a=extmap:5 http://www.webrtc.org/experiments/rtp-hdrext/playout-delay",
  "a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid",
  "a=extmap:10 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id",
  "a=extmap:11 urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id",
  "a=sendrecv",
  "a=msid:- 6a2d4e1f-3b5c-4d7e-8f9a-0b1c2d3e4f5a",
  "a=rtcp-mux",
  "a=rtcp-rsize",
  ...[
    [96, 97, "VP8/90000", undefined],
    [
      102,
      103,
      "H264/90000",
      "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
    ],
    [
      104,
      105,
      "H264/90000",
      "level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f",
    ],
    [
      106,
      107,
      "H264/90000",
      "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    ],
    [
      108,
      109,
      "H264/90000",
      "level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f",
    ],
    [
      127,
      125,
      "H264/90000",
      "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f",
    ],
    [
      39,
      40,
      "H264/90000",
      "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=f4001f",
    ],
    [45, 46, "AV1/90000", "level-idx=5;profile=0;tier=0"],
    [98, 99, "VP9/90000", "profile-id=0"],
    [100, 101, "VP9/90000", "profile-id=2"],
    [
      112,
      113,
      "H264/90000",
      "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f",
    ],
  ].flatMap(([pt, rtx, codec, fmtp]) => {
    return [
      `a=rtpmap:${pt} ${codec}`,
      `a=rtcp-fb:${pt} goog-remb`,
      `a=rtcp-fb:${pt} transport-cc`,
      `a=rtcp-fb:${pt} ccm fir`,
      `a=rtcp-fb:${pt} nack`,
      `a=rtcp-fb:${pt} nack pli`,
      ...(fmtp ? [`a=fmtp:${pt} ${fmtp}`] : []),
      `a=rtpmap:${rtx} rtx/90000`,
      `a=fmtp:${rtx} apt=${pt}`,
    ];
  }),
  "a=rtpmap:116 red/90000",
  "a=rtpmap:117 rtx/90000",
  "a=fmtp:117 apt=116",
  "a=rtpmap:118 ulpfec/90000",
  "a=ssrc-group:FID 1868118034 2526399493",
  "a=ssrc:1868118034 cname:Pzu2z0B7+3LwMSoY",
  "a=ssrc:1868118034 msid:- 6a2d4e1f-3b5c-4d7e-8f9a-0b1c2d3e4f5a",
  "a=ssrc:2526399493 cname:Pzu2z0B7+3LwMSoY",
  "a=ssrc:2526399493 msid:- 6a2d4e1f-3b5c-4d7e-8f9a-0b1c2d3e4f5a",
  "",
].join("\r\n");

/** Firefox (133 前後) の audio + video offer */
export const firefoxOffer = [
  "v=0",
  "o=mozilla...THIS_IS_SDPARTA-99.0 4011592410357045000 0 IN IP4 0.0.0.0",
  "s=-",
  "t=0 0",
  "a=fingerprint:sha-256 5B:D3:8F:1C:2E:4A:6B:7C:8D:9E:0F:1A:2B:3C:4D:5E:6F:7A:8B:9C:0D:1E:2F:3A:4B:5C:6D:7E:8F:9A:0B:1C",
  "a=group:BUNDLE 0 1",
  "a=ice-options:trickle",
  "a=msid-semantic:WMS *",
  "m=audio 9 UDP/TLS/RTP/SAVPF 109 9 0 8 101",
  "c=IN IP4 0.0.0.0",
  "a=sendrecv",
  "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level",
  "a=extmap:2/recvonly urn:ietf:params:rtp-hdrext:csrc-audio-level",
  "a=extmap:3 urn:ietf:params:rtp-hdrext:sdes:mid",
  "a=fmtp:109 maxplaybackrate=48000;stereo=1;useinbandfec=1",
  "a=fmtp:101 0-15",
  "a=ice-pwd:1f0b1a1c5d7f2e3b4a6c8d9e0f1a2b3c",
  "a=ice-ufrag:a1b2c3d4",
  "a=mid:0",
  "a=msid:{3e8c5b2a-1d4f-4a6b-9c7e-0f2d1e3c4b5a} {7a9b1c2d-3e4f-5a6b-7c8d-9e0f1a2b3c4d}",
  "a=rtcp-mux",
  "a=rtpmap:109 opus/48000/2",
  "a=rtpmap:9 G722/8000/1",
  "a=rtpmap:0 PCMU/8000",
  "a=rtpmap:8 PCMA/8000",
  "a=rtpmap:101 telephone-event/8000",
  "a=setup:actpass",
  "a=ssrc:2717813530 cname:{0b4f2c1e-8d3a-4e5b-9f6c-7a8d9e0f1a2b}",
  "m=video 9 UDP/TLS/RTP/SAVPF 120 124 121 125 126 127 97 98 123 122 119",
  "c=IN IP4 0.0.0.0",
  "a=sendrecv",
  "a=extmap:3 urn:ietf:params:rtp-hdrext:sdes:mid",
  "a=extmap:4 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
  "a=extmap:5 urn:ietf:params:rtp-hdrext:toffset",
  "a=extmap:6/recvonly http://www.webrtc.org/experiments/rtp-hdrext/playout-delay",
  "a=extmap:7 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
  "a=fmtp:126 profile-level-id=42e01f;level-asymmetry-allowed=1;packetization-mode=1",
  "a=fmtp:97 profile-level-id=42e01f;level-asymmetry-allowed=1",
  "a=fmtp:120 max-fs=12288;max-fr=60",
  "a=fmtp:124 apt=120",
  "a=fmtp:121 max-fs=12288;max-fr=60",
  "a=fmtp:125 apt=121",
  "a=fmtp:127 apt=126",
  "a=fmtp:98 apt=97",
  "a=fmtp:119 apt=122",
  "a=ice-pwd:1f0b1a1c5d7f2e3b4a6c8d9e0f1a2b3c",
  "a=ice-ufrag:a1b2c3d4",
  "a=mid:1",
  "a=msid:{3e8c5b2a-1d4f-4a6b-9c7e-0f2d1e3c4b5a} {1c2d3e4f-5a6b-7c8d-9e0f-1a2b3c4d5e6f}",
  "a=rtcp-fb:120 nack",
  "a=rtcp-fb:120 nack pli",
  "a=rtcp-fb:120 ccm fir",
  "a=rtcp-fb:120 goog-remb",
  "a=rtcp-fb:120 transport-cc",
  "a=rtcp-fb:121 nack",
  "a=rtcp-fb:121 nack pli",
  "a=rtcp-fb:121 ccm fir",
  "a=rtcp-fb:121 goog-remb",
  "a=rtcp-fb:121 transport-cc",
  "a=rtcp-fb:126 nack",
  "a=rtcp-fb:126 nack pli",
  "a=rtcp-fb:126 ccm fir",
  "a=rtcp-fb:126 goog-remb",
  "a=rtcp-fb:126 transport-cc",
  "a=rtcp-fb:97 nack",
  "a=rtcp-fb:97 nack pli",
  "a=rtcp-fb:97 ccm fir",
  "a=rtcp-fb:97 goog-remb",
  "a=rtcp-fb:97 transport-cc",
  "a=rtcp-fb:123 nack",
  "a=rtcp-fb:123 nack pli",
  "a=rtcp-fb:123 ccm fir",
  "a=rtcp-fb:123 goog-remb",
  "a=rtcp-fb:123 transport-cc",
  "a=rtcp-mux",
  "a=rtcp-rsize",
  "a=rtpmap:120 VP8/90000",
  "a=rtpmap:124 rtx/90000",
  "a=rtpmap:121 VP9/90000",
  "a=rtpmap:125 rtx/90000",
  "a=rtpmap:126 H264/90000",
  "a=rtpmap:127 rtx/90000",
  "a=rtpmap:97 H264/90000",
  "a=rtpmap:98 rtx/90000",
  "a=rtpmap:123 ulpfec/90000",
  "a=rtpmap:122 red/90000",
  "a=rtpmap:119 rtx/90000",
  "a=setup:actpass",
  "a=ssrc:3415987723 cname:{0b4f2c1e-8d3a-4e5b-9f6c-7a8d9e0f1a2b}",
  "a=ssrc:1428391243 cname:{0b4f2c1e-8d3a-4e5b-9f6c-7a8d9e0f1a2b}",
  "a=ssrc-group:FID 3415987723 1428391243",
  "",
].join("\r\n");
