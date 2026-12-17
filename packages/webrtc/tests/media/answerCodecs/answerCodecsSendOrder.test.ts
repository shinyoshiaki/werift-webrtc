import { RTCRtpCodecParameters } from "../../../src";
import { resolveAnswerCodecs } from "../../../src/negotiation/answerCodecs";
import { h264, rtx, vp8 } from "./answerCodecsUtils";

const base = "profile-level-id=42e01f;packetization-mode=1";
const extended = `${base};level-asymmetry-allowed=1`;
const high = "profile-level-id=640c1f;packetization-mode=1";

const permutations = <T>(items: T[]): T[][] =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
          (rest) => [item, ...rest],
        ),
      );

const resolve = (answer: ReturnType<typeof h264>[]) => {
  const configured = [h264(base, 98), rtx(99, 98)];
  return resolveAnswerCodecs({
    kind: "video",
    offered: configured,
    configured,
    source: undefined,
    remoteCodecs: answer,
    direction: "sendrecv",
  });
};

describe("resolveAnswerCodecs: the send set follows the answer's order", () => {
  test("answer の先頭の互換 format (同じ profile / mode で fmtp が増えた PT 110) が、後ろの完全一致 PT 98 より先に選ばれる", () => {
    // Arrange: 構成・offer は PT 98。answer は PT 110 (互換)、PT 98 (完全一致) の順
    const answer = [h264(extended, 110), h264(base, 98)];

    // Act
    const { send } = resolve(answer);

    // Assert: 送信集合は answer の順で、先頭は PT 110
    expect(send.map((codec) => codec.payloadType)).toEqual([110, 98]);
  });

  test("互換 format・非互換 format・RTX の全順列で、送信集合は answer の順の送信可能な format と RTX になる", () => {
    // Arrange: 互換 2 つ (PT 98 / 110)、非互換 (High, PT 111)、PT 98 の RTX (PT 99) を並べ替える
    const codecs = [
      h264(base, 98),
      h264(extended, 110),
      h264(high, 111),
      rtx(99, 98),
    ];
    for (const answer of permutations(codecs)) {
      // Act
      const { send } = resolve(answer);

      // Assert: High は送信集合に入らず、残りは answer の順のまま。RTX は PT 98 がある限り入る
      const expected = answer
        .filter((codec) => codec.payloadType !== 111)
        .map((codec) => codec.payloadType);
      expect(send.map((codec) => codec.payloadType)).toEqual(expected);
    }
  });
});

describe("resolveAnswerCodecs: receive stays within the offer, auxiliary codecs follow their primaries", () => {
  const audio = (
    mimeType: string,
    payloadType: number,
    parameters?: string,
    clockRate = 8000,
  ) =>
    new RTCRtpCodecParameters({
      mimeType,
      clockRate,
      payloadType,
      ...(parameters ? { parameters } : {}),
    });

  test("offer にない非互換の H264 (High) は、同じ MIME でも受信集合に入らない", () => {
    // Arrange: offer は H264 Baseline (PT 98) と VP8、構成はさらに High (PT 100) を持つ。answer は High と VP8
    const offered = [h264(base, 98), vp8()];
    const configured = [...offered, h264(high, 100)];

    // Act
    const { receive } = resolveAnswerCodecs({
      kind: "video",
      offered,
      configured,
      source: undefined,
      remoteCodecs: [h264(high, 100), vp8()],
      direction: "sendrecv",
    });

    // Assert: 受信は VP8 だけ (High は offer した format と互換でない)
    expect(receive.map((codec) => codec.payloadType)).toEqual([96]);
  });

  test("answer の RED が、構成した RED と別の primary を参照するなら送信集合に入れない", () => {
    // Arrange: 構成の RED は PCMU (PT 0) 用 0/0。answer の RED は PCMA (PT 8) 用 8/8 で先頭
    const configured = [
      audio("audio/PCMU", 0),
      audio("audio/PCMA", 8),
      audio("audio/red", 63, "0/0"),
    ];
    const remoteCodecs = [
      audio("audio/red", 64, "8/8"),
      audio("audio/PCMA", 8),
    ];

    // Act
    const { send } = resolveAnswerCodecs({
      kind: "audio",
      offered: configured,
      configured,
      source: undefined,
      remoteCodecs,
      direction: "sendrecv",
    });

    // Assert: 送るのは PCMA だけで、構成が許していない RED の組み合わせは選ばない
    expect(send.map((codec) => codec.payloadType)).toEqual([8]);
  });

  test("FEC だけの answer は primary がないので InvalidAccessError で拒否する", () => {
    // Arrange: VP8 と ULPFEC を構成・offer し、answer は ULPFEC だけ
    const fec = (payloadType: number) =>
      new RTCRtpCodecParameters({
        mimeType: "video/ulpfec",
        clockRate: 90000,
        payloadType,
      });
    const configured = [vp8(), fec(100)];

    // Act / Assert
    expect(() =>
      resolveAnswerCodecs({
        kind: "video",
        offered: configured,
        configured,
        source: undefined,
        remoteCodecs: [fec(100)],
        direction: "sendrecv",
      }),
    ).toThrow(expect.objectContaining({ name: "InvalidAccessError" }));
  });
});

describe("resolveAnswerCodecs: the send set takes only codecs configured for sending", () => {
  const recvonly = (codec: RTCRtpCodecParameters) =>
    new RTCRtpCodecParameters({ ...codec, direction: "recvonly" });
  const sendonly = (codec: RTCRtpCodecParameters) =>
    new RTCRtpCodecParameters({ ...codec, direction: "sendonly" });
  const resolveWith = (
    configured: RTCRtpCodecParameters[],
    remoteCodecs: RTCRtpCodecParameters[],
    source?: RTCRtpCodecParameters[],
  ) =>
    resolveAnswerCodecs({
      kind: "video",
      offered: configured,
      configured,
      source,
      remoteCodecs,
      direction: "sendrecv",
    });

  test("受信専用の H264 (とその RTX) は answer の先頭でも送信集合に入らず、受信集合には入る", () => {
    // Arrange: VP8 (all) と受信専用の H264 + RTX。answer は H264, RTX, VP8 の順
    const configured = [vp8(), recvonly(h264(base, 98)), rtx(99, 98)];
    const remoteCodecs = [h264(base, 98), rtx(99, 98), vp8()];

    // Act
    const { send, receive } = resolveWith(configured, remoteCodecs);

    // Assert: 送信は VP8 だけ、受信は answer の順で H264・RTX・VP8
    expect(send.map((codec) => codec.payloadType)).toEqual([96]);
    expect(receive.map((codec) => codec.payloadType)).toEqual([98, 99, 96]);
  });

  test("送信専用 (sendonly) と direction 既定 (all) の codec は送信集合に入る", () => {
    // Arrange: 送信専用の H264 と VP8 (all)。answer は H264, VP8 の順
    const configured = [vp8(), sendonly(h264(base, 98))];

    // Act
    const { send } = resolveWith(configured, [h264(base, 98), vp8()]);

    // Assert: answer の順で H264, VP8
    expect(send.map((codec) => codec.payloadType)).toEqual([98, 96]);
  });

  test("受信専用の codec だけの answer は、source がなければ受信だけで受け入れ、source があれば NotSupportedError", () => {
    // Arrange: VP8 (all) と受信専用の H264。answer は H264 だけ
    const configured = [vp8(), recvonly(h264(base, 98))];
    const remoteCodecs = [h264(base, 98)];

    // Act
    const unconstrained = resolveWith(configured, remoteCodecs);

    // Assert: source がなければ送信集合は空で、受信集合は H264
    expect(unconstrained.send).toEqual([]);
    expect(unconstrained.receive.map((codec) => codec.payloadType)).toEqual([
      98,
    ]);
    // Act / Assert: H264 を送れる source でも、受信専用の H264 では送れないので NotSupportedError
    expect(() =>
      resolveWith(configured, remoteCodecs, [h264(base, 98)]),
    ).toThrow(expect.objectContaining({ name: "NotSupportedError" }));
  });
});
