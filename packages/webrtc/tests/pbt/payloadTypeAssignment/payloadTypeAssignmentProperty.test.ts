import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  RTCPeerConnection,
  RTCRtpCodecParameters,
  useOPUS,
  useVP8,
} from "../../../src";
import { keepNegotiatedPayloadTypes } from "../../../src/media/codecCompatibility";
import {
  createAutoPayloadAudioRed,
  createAutoPayloadVp8RtxCodecs,
  negotiateBetweenTwoWerifts,
} from "../../security/sdpLimitsUtils";
import {
  assignmentModel,
  drawCodecConfiguration,
  toCodecParameters,
} from "./generator";

/**
 * Payload types werift gives configured codecs, for any configuration a seed
 * draws (a few codecs up to more than the 61 free payload types, configured
 * payload types in and out of 0-63 / 96-127, the same codec configured
 * twice): the `RTCPeerConnection` constructor throws what `assignmentModel`
 * expects, or assigns its payload types and RTX / RED references, every one
 * in 0-63 / 96-127; werift's own offer and answer then pass both werift
 * parsers. A re-offer (`keepNegotiatedPayloadTypes`) never picks 64-95 or a
 * value above 127. The fixed rows are the literal configurations.
 *
 * CI runs `WERIFT_PAYLOAD_TYPE_ASSIGNMENT_SEEDS` (default 150) seeds from
 * `WERIFT_PAYLOAD_TYPE_ASSIGNMENT_SEED` (default 1). Deterministic, so no
 * retry.
 */
const { cases, title, seedSelected } = propertySeeds(
  "WERIFT_PAYLOAD_TYPE_ASSIGNMENT",
  { seeds: 150 },
);

const isAllowed = (pt: number) =>
  Number.isInteger(pt) && ((pt >= 0 && pt <= 63) || (pt >= 96 && pt <= 127));

const exercised = {
  RangeError: 0,
  TypeError: 0,
  assigned: 0,
  fallback: 0,
  negotiated: 0,
};

describe("payload type assignment property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "構成の例外はモデルどおりで、割り当てた PT は 0〜63 / 96〜127 で自分の offer / answer が通る",
    ),
    async ({ seed }) => {
      // Arrange
      const draw = drawCodecConfiguration(seededRandom(seed));
      const expected = assignmentModel(draw);
      const codecs = {
        audio: toCodecParameters(draw.audio),
        video: toCodecParameters(draw.video),
      };

      // Act
      let error: Error | undefined;
      try {
        await new RTCPeerConnection({ codecs }).close();
      } catch (e) {
        error = e as Error;
      }

      if ("error" in expected) {
        // Assert: 構成の段階でモデルどおりの例外
        exercised[expected.error]++;
        expect(error?.name).toBe(expected.error);
        expect(error?.message).toMatch(expected.message);
        return;
      }
      expect(error).toBeUndefined();
      exercised.assigned++;
      const all = [...codecs.audio, ...codecs.video];
      if (
        all.some(
          (c, i) =>
            c.payloadType !== 96 + i &&
            draw.audio.concat(draw.video)[i].payloadType === undefined,
        )
      ) {
        exercised.fallback++;
      }

      // Assert: PT と RTX / RED の参照はモデルどおりで、どれも 0〜63 / 96〜127
      expect(all.map((c) => c.payloadType)).toEqual(expected.payloadTypes);
      expect(all.map((c) => c.parameters)).toEqual(expected.parameters);
      expect(all.every((c) => isAllowed(c.payloadType))).toBe(true);

      // Act: 同じ構成の werift 2 つで offer / answer を最後まで進める
      if (all.length === 0 || all.length > 30) return;
      const fresh = {
        audio: toCodecParameters(draw.audio),
        video: toCodecParameters(draw.video),
      };
      const { offer } = await negotiateBetweenTwoWerifts(fresh);
      exercised.negotiated++;

      // Assert: 自分の offer は解析でき、載った PT はどれも 0〜63 / 96〜127
      expect(
        offer.media
          .flatMap((m) => m.rtp.codecs.map((c) => c.payloadType))
          .every(isAllowed),
      ).toBe(true);
    },
  );

  test.each(cases)(
    title(
      "再 offer の PT は前から順に、設定上の PT が 0〜63 / 96〜127 で空いていればそのまま、そうでなければ 96〜127、35〜63 の空き",
    ),
    ({ seed }) => {
      // Arrange: 設定上の PT は 0〜200 の任意の整数 (rtcp-mux で使えない 64〜95 と 7 bit 超を含む)
      const rng = seededRandom(seed);
      const capability = [...Array(rng.int(1, 12))].map(
        (_, i) =>
          new RTCRtpCodecParameters({
            mimeType: `video/X${i}`,
            clockRate: 90000,
            payloadType: rng.int(0, 201),
          }),
      );

      // Act
      const offered = keepNegotiatedPayloadTypes(capability, [], new Map());

      // Assert: 前から順に、使える PT がまだ空いていればそのまま、そうでなければ 96〜127、35〜63 の空き
      const used = new Set<number>();
      const expected = capability.map(({ payloadType }) => {
        const pt =
          isAllowed(payloadType) && !used.has(payloadType)
            ? payloadType
            : [...Array(32).keys()]
                .map((k) => 96 + k)
                .concat([...Array(29).keys()].map((k) => 35 + k))
                .find((candidate) => !used.has(candidate))!;
        used.add(pt);
        return pt;
      });
      expect(offered.map((c) => c.payloadType)).toEqual(expected);
    },
  );

  test.skipIf(seedSelected)(
    "seeds hit both configuration errors, fallbacks and own negotiations",
    () => {
      // Assert: RangeError / TypeError、既定値以外への割り当て、werift 同士の negotiation を調べた
      expect(exercised.RangeError).toBeGreaterThan(0);
      expect(exercised.TypeError).toBeGreaterThan(0);
      expect(exercised.assigned).toBeGreaterThan(0);
      expect(exercised.fallback).toBeGreaterThan(0);
      expect(exercised.negotiated).toBeGreaterThan(0);
    },
  );
});

describe("payload type assignment: fixed re-offer", () => {
  test("a configured payload type in 64-95 or above 127 is offered on a free dynamic one", () => {
    // Arrange: 設定上の PT が rtcp-mux で使えない 72 と 7 bit を超える 130 (RFC 5761 §4、RFC 3550)。
    const capability = [
      new RTCRtpCodecParameters({
        mimeType: "video/VP8",
        clockRate: 90000,
        payloadType: 72,
      }),
      new RTCRtpCodecParameters({
        mimeType: "video/VP9",
        clockRate: 90000,
        payloadType: 130,
      }),
    ];

    // Act: offer 用の codec を解決する。
    const offered = keepNegotiatedPayloadTypes(capability, [], new Map());

    // Assert: どちらも 96〜127 の空きに移る。
    expect(offered.map((c) => `${c.payloadType} ${c.name}`)).toEqual([
      "96 VP8",
      "97 VP9",
    ]);
  });
});

describe("payload type assignment: fixed configurations", () => {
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
