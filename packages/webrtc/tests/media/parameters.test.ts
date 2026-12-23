import { useOPUS, useVP8 } from "../../src/media/codec";
import {
  RTCRtcpFeedback,
  RTCRtcpParameters,
  RTCRtpCodecParameters,
  RTCRtpCodingParameters,
  RTCRtpHeaderExtensionParameters,
  RTCRtpRtxParameters,
  RTCRtpSimulcastParameters,
} from "../../src/media/parameters";
import { assignLikeFormerConstructor } from "../utils";

const opus = { mimeType: "audio/opus", clockRate: 48000 };

describe("RTP parameter constructors", () => {
  test.each([
    {
      name: "RTCRtpCodecParameters",
      create: (props: object) =>
        new RTCRtpCodecParameters({ ...opus, ...props }),
      empty: () => new RTCRtpCodecParameters(opus),
      props: {
        payloadType: 111,
        channels: 2,
        rtcpFeedback: [{ type: "transport-cc" }],
        parameters: "minptime=10",
        direction: "sendonly",
      },
      field: "direction",
    },
    {
      name: "RTCRtpHeaderExtensionParameters",
      create: (props: object) =>
        new RTCRtpHeaderExtensionParameters({ uri: "urn:x", ...props }),
      empty: () => new RTCRtpHeaderExtensionParameters({ uri: "urn:x" }),
      props: { id: 3 },
      field: "id",
    },
    {
      name: "RTCRtcpParameters",
      create: (props: object) => new RTCRtcpParameters(props),
      empty: () => new RTCRtcpParameters(),
      props: { cname: "c", mux: true, ssrc: 1 },
      field: "mux",
    },
    {
      name: "RTCRtcpFeedback",
      create: (props: object) => new RTCRtcpFeedback(props),
      empty: () => new RTCRtcpFeedback(),
      props: { type: "nack", parameter: "pli" },
      field: "parameter",
    },
    {
      name: "RTCRtpRtxParameters",
      create: (props: object) => new RTCRtpRtxParameters(props),
      empty: () => new RTCRtpRtxParameters(),
      props: { ssrc: 2 },
      field: "ssrc",
    },
    {
      name: "RTCRtpCodingParameters",
      create: (props: object) =>
        new RTCRtpCodingParameters({ ssrc: 1, payloadType: 96, ...props }),
      empty: () => new RTCRtpCodingParameters({ ssrc: 1, payloadType: 96 }),
      props: { rtx: new RTCRtpRtxParameters({ ssrc: 2 }) },
      field: "rtx",
    },
    {
      name: "RTCRtpSimulcastParameters",
      create: (props: object) =>
        new RTCRtpSimulcastParameters({
          rid: "h",
          direction: "send",
          ...props,
        }),
      empty: () =>
        new RTCRtpSimulcastParameters({ rid: "h", direction: "send" }),
      props: { rid: "l", direction: "recv" },
      field: "rid",
    },
  ])(
    "$name copies declared fields like Object.assign",
    ({ create, empty, props, field }) => {
      // Act: props あり / なし / 宣言済みフィールドに undefined を明示した props で生成する
      const withProps = create(props);
      const withoutProps = create({});
      const withUndefined = create({ [field]: undefined });

      // Assert: 変更前の Object.assign と同じフィールドになる (省略時は既定値、undefined の明示は上書き)
      expect(withProps).toStrictEqual(
        assignLikeFormerConstructor(empty, props),
      );
      expect(withoutProps).toStrictEqual(empty());
      expect(withUndefined).toStrictEqual(
        assignLikeFormerConstructor(empty, { [field]: undefined }),
      );
    },
  );

  test("codec helpers keep their defaults and overrides", () => {
    // Act: 既定の codec と、props で上書きした codec を生成する
    const defaultOpus = useOPUS();
    const vp8 = useVP8({ payloadType: 96, rtcpFeedback: [] });

    // Assert: 既定値と上書きした値がそれぞれ入る
    expect(defaultOpus).toMatchObject({
      mimeType: "audio/OPUS",
      clockRate: 48000,
      channels: 2,
      direction: "all",
    });
    expect(vp8).toMatchObject({
      mimeType: "video/VP8",
      clockRate: 90000,
      payloadType: 96,
      rtcpFeedback: [],
    });
  });

  test("undeclared properties are no longer copied", () => {
    // Act: 宣言されていないプロパティ (ブラウザの sdpFmtpLine など) を含む props で生成する
    const codec = new RTCRtpCodecParameters({
      ...opus,
      sdpFmtpLine: "minptime=10",
    } as typeof opus);

    // Assert: 宣言済みフィールドだけが入る (Object.assign はすべてコピーしていた)
    expect(Object.hasOwn(codec, "sdpFmtpLine")).toBe(false);
    expect(codec.parameters).toBeUndefined();
  });
});
