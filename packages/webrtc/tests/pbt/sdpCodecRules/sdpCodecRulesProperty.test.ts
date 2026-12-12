import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { RTCPeerConnection, SessionDescription } from "../../../src";
import { buildOneMLineSdp } from "../../security/sdpLimitsUtils";
import {
  type CodecRulesInput,
  codecRulesModel,
  drawCodecRulesInput,
  parsedCodecs,
  RULE_MESSAGES,
  type Rule,
  toSdp,
} from "./generator";

/**
 * `SessionDescription.parse()` follows the codec rules of RFC 8866 / RFC 3550
 * / RFC 5761 and libwebrtc for any m-line a seed draws (payload types in and
 * out of 0-127, 64-95 with and without rtcp-mux or on port 0, static audio
 * payload types, repeated and conflicting `a=rtpmap`, `a=rtcp-fb` with `*`,
 * case variants and multi-field parameters): it rejects with an
 * `OperationError` naming the first violated rule, or yields the codecs of
 * `codecRulesModel`, which survive a write and a second parse. A rule-breaking
 * line added to werift's own offer makes `setLocalDescription()` reject
 * without changing the signaling state. The fixed rows are the literal cases
 * of these rules.
 *
 * CI runs `WERIFT_SDP_CODEC_RULES_SEEDS` (default 300) seeds from
 * `WERIFT_SDP_CODEC_RULES_SEED` (default 1), `WERIFT_SDP_CODEC_RULES_STEPS`
 * (default 24) attribute lines each. Pure parsing, so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_SDP_CODEC_RULES",
  { seeds: 300, steps: 24 },
);

function parseError(sdp: string) {
  try {
    SessionDescription.parse(sdp);
  } catch (error) {
    return error as DOMException;
  }
  return undefined;
}

const exercised = {
  rejected: new Set<Rule>(),
  accepted: 0,
  ignoredStaticLines: 0,
  updatedRtpmaps: 0,
  droppedDuplicateFeedback: 0,
};

describe("SDP codec rules property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "不正な行は最初に破った規則の OperationError になり、それ以外はモデルどおりの codec になって書き戻しても変わらない",
    ),
    ({ seed }) => {
      // Arrange
      const input = drawCodecRulesInput(seededRandom(seed), steps);
      const outcome = codecRulesModel(input);
      const sdp = toSdp(input);

      // Act
      const error = parseError(sdp);

      if ("rejected" in outcome) {
        // Assert: OperationError で、メッセージは最初に破った規則を示す
        exercised.rejected.add(outcome.rejected);
        expect(error?.name, sdp).toBe("OperationError");
        expect(error?.message).toMatch(RULE_MESSAGES[outcome.rejected]);
        return;
      }
      expect(error, sdp).toBeUndefined();
      exercised.accepted++;
      exercised.ignoredStaticLines += outcome.ignoredStaticLines;
      exercised.updatedRtpmaps += outcome.updatedRtpmaps;
      exercised.droppedDuplicateFeedback += outcome.droppedDuplicateFeedback;
      const description = SessionDescription.parse(sdp);
      const codecs = parsedCodecs(description.media[0]);

      // Assert: codec と feedback はモデルどおり
      expect(codecs, sdp).toEqual(outcome.codecs);
      // Assert: PT は 7 bit で重複せず、feedback は大文字小文字を除いて重複しない
      expect(new Set(codecs.map((c) => c.payloadType)).size).toBe(
        codecs.length,
      );
      for (const codec of codecs) {
        const keys = codec.feedback.map((f) => f.toLowerCase());
        expect(new Set(keys).size).toBe(keys.length);
      }
      // Assert: 書き戻した SDP を解析しても同じ codec になる
      expect(
        parsedCodecs(SessionDescription.parse(description.string).media[0]),
      ).toEqual(codecs);
    },
  );

  test.skipIf(seedSelected)(
    "seeds broke every rule and also exercised the accepted paths",
    () => {
      // Assert: 全規則の違反と、受け付ける側の正規化 (静的 PT・rtpmap の更新・feedback の重複) を調べた
      expect([...exercised.rejected].sort()).toEqual(
        Object.keys(RULE_MESSAGES).sort(),
      );
      expect(exercised.accepted).toBeGreaterThan(0);
      expect(exercised.ignoredStaticLines).toBeGreaterThan(0);
      expect(exercised.updatedRtpmaps).toBeGreaterThan(0);
      expect(exercised.droppedDuplicateFeedback).toBeGreaterThan(0);
    },
  );

  test.each(cases.slice(0, 20))(
    title(
      "自分の offer に規則を破る行を足すと setLocalDescription は reject し、状態は変わらない",
    ),
    async ({ seed }) => {
      // Arrange: 自分の offer の末尾 (video m-line) に、規則を破る行を 1 つ足す
      const rng = seededRandom(seed);
      const pc = new RTCPeerConnection({
        iceServers: [],
        iceUseDefaultStunServer: false,
      });
      try {
        pc.addTransceiver("video");
        const offer = await pc.createOffer();
        const offered = new Set(
          SessionDescription.parse(offer.sdp).media.flatMap((media) =>
            media.rtp.codecs.map((c) => c.payloadType),
          ),
        );
        const unused = rng.pick(
          [...Array(18).keys()]
            .map((k) => 110 + k)
            .filter((pt) => !offered.has(pt)),
        );
        const used = rng.pick([...offered]);
        const line: string = rng.pick([
          `a=rtpmap:${rng.pick(["128", "-1", "abc"])} VP8/90000`,
          `a=fmtp:${rng.pick(["128", "abc"])} x=1`,
          `a=fmtp:${unused} x=1`,
          `a=rtcp-fb:${rng.pick(["200", "abc"])} nack`,
          `a=rtcp-fb:${unused} nack`,
          `a=rtcp-fb:${used}`,
          `a=rtpmap:${used} X/90000`,
        ]);

        // Act / Assert: 解析の段階で OperationError
        await expect(
          pc.setLocalDescription({
            type: "offer",
            sdp: `${offer.sdp}${line}\r\n`,
          }),
        ).rejects.toMatchObject({ name: "OperationError" });
        // Assert: negotiation の状態は変わらない
        expect(pc.signalingState).toBe("stable");
        expect(pc.localDescription).toBeNull();
      } finally {
        await pc.close();
      }
    },
  );
});

const m = (
  input: Partial<Parameters<typeof buildOneMLineSdp>[0]> & {
    attributes: string[];
  },
) => buildOneMLineSdp({ fmt: [96], ...input });

describe("SDP codec rules: fixed local description", () => {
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
});

describe("SDP codec rules: fixed rejections", () => {
  test.each([
    ...["128", "-1", "abc", "96x", "1000"].map((pt) => ({
      name: "PT %s の rtpmap を受け付けない",
      sdp: m({ attributes: [`a=rtpmap:${pt} VP8/90000`] }),
      message: /Invalid a=rtpmap payload type .*0-127/,
    })),
    ...[
      ["a=fmtp:100 apt=96", /a=fmtp for payload type 100 without a=rtpmap/],
      ["a=rtcp-fb:100 nack", /a=rtcp-fb for payload type 100 without a=rtpmap/],
      ["a=fmtp:abc x=1", /Invalid a=fmtp payload type "abc"/],
      ["a=rtcp-fb:200 nack", /Invalid a=rtcp-fb payload type "200"/],
      ["a=rtcp-fb:96", /a=rtcp-fb without a feedback type/],
    ].map(([line, message]) => ({
      name: "rtpmap のない PT や 0〜127 外の PT を指す %s は libwebrtc と同じく拒否する",
      sdp: m({
        fmt: [96, 100],
        attributes: ["a=rtpmap:96 VP8/90000", line as string],
      }),
      message: message as RegExp,
    })),
    {
      name: "静的 audio PT の例外は audio の 0〜18 だけで、audio の 19 と video の 0 の rtpmap のない a=fmtp は拒否する",
      sdp: m({
        kind: "audio",
        fmt: [111, 19],
        attributes: ["a=rtpmap:111 opus/48000/2", "a=fmtp:19 x=1"],
      }),
      message: /a=fmtp for payload type 19 without a=rtpmap/,
    },
    {
      name: "静的 audio PT の例外は audio の 0〜18 だけで、audio の 19 と video の 0 の rtpmap のない a=fmtp は拒否する",
      sdp: m({
        fmt: [96, 0],
        attributes: ["a=rtpmap:96 VP8/90000", "a=fmtp:0 x=1"],
      }),
      message: /a=fmtp for payload type 0 without a=rtpmap/,
    },
    ...["128", "-1", "abc"].map((pt) => ({
      name: "RTP の m 行の fmt リストに PT %s があれば拒否する",
      sdp: m({ fmt: [96, pt], attributes: ["a=rtpmap:96 VP8/90000"] }),
      message: /Invalid m=video format .*0-127/,
    })),
    {
      name: "video で同じ PT の rtpmap の clock rate が違えば拒否する",
      sdp: m({
        attributes: ["a=rtpmap:96 VP8/90000", "a=rtpmap:96 vp8/45000"],
      }),
      message: /Duplicate a=rtpmap for payload type 96/,
    },
    ...[64, 95].map((pt) => ({
      name: "a=rtcp-mux の m-line で PT %i の codec は RFC 5761 §4 に従い拒否する",
      sdp: m({ fmt: [pt], attributes: [`a=rtpmap:${pt} VP8/90000`] }),
      message: new RegExp(`Invalid payload type ${pt} .*a=rtcp-mux`),
    })),
  ])("$name: $message", ({ sdp, message }) => {
    // Act
    const error = parseError(sdp);

    // Assert: 規則を示す OperationError
    expect(error?.name).toBe("OperationError");
    expect(error?.message).toMatch(message);
  });
});

describe("SDP codec rules: fixed accepted descriptions", () => {
  const nackPliTcc = ["nack", "nack pli", "transport-cc"];
  test.each([
    {
      name: "同じ rtcp-fb の重複と、rtcp-fb:* と個別 PT の重複は 1 個になる",
      sdp: m({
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
      }),
      expected: [
        { payloadType: 96, feedback: nackPliTcc },
        { payloadType: 97, feedback: nackPliTcc },
      ],
    },
    {
      name: "大文字小文字だけが違う rtcp-fb は同じ feedback として 1 個になり、後続の異なる feedback はすべて残る",
      sdp: m({
        attributes: [
          "a=rtpmap:96 VP8/90000",
          "a=rtcp-fb:96 nack",
          "a=rtcp-fb:96 NACK",
          "a=rtcp-fb:* Nack",
          "a=rtcp-fb:96 nack pli",
          "a=rtcp-fb:96 nack PLI",
          "a=rtcp-fb:* NACK Pli",
          ...[...Array(40).keys()].map((i) => `a=rtcp-fb:96 f${i}`),
        ],
      }),
      expected: [
        {
          payloadType: 96,
          feedback: [
            "nack",
            "nack pli",
            ...[...Array(40).keys()].map((i) => `f${i}`),
          ],
        },
      ],
    },
    {
      name: "PT 0 と 127 の rtpmap は受け付ける",
      sdp: m({
        fmt: [0, 127],
        attributes: ["a=rtpmap:0 V0/90000", "a=rtpmap:127 V127/90000"],
      }),
      expected: [{ payloadType: 0 }, { payloadType: 127 }],
    },
    {
      name: "fmt リストにある静的 audio PT (0〜18) は rtpmap がなくても a=fmtp / a=rtcp-fb を無視して受け付ける",
      sdp: m({
        kind: "audio",
        fmt: [111, 0],
        attributes: [
          "a=rtpmap:111 opus/48000/2",
          "a=fmtp:0 x=1",
          "a=rtcp-fb:0 nack",
          "a=rtcp-fb:111 transport-cc",
        ],
      }),
      expected: [{ payloadType: 111, feedback: ["transport-cc"] }],
    },
    {
      name: "静的 audio PT の例外は audio の 0〜18 だけで、audio の 19 と video の 0 の rtpmap のない a=fmtp は拒否する",
      sdp: m({
        kind: "audio",
        fmt: [111, 18],
        attributes: ["a=rtpmap:111 opus/48000/2", "a=fmtp:18 annexb=no"],
      }),
      expected: [{ payloadType: 111 }],
    },
    {
      name: "m 行の fmt リストにない PT の rtpmap は無視する (libwebrtc と同じ)",
      sdp: m({
        attributes: ["a=rtpmap:96 VP8/90000", "a=rtpmap:97 VP9/90000"],
      }),
      expected: [{ payloadType: 96 }],
    },
    {
      name: "同じ PT の rtpmap の重複は、encoding name が大文字小文字だけ違うなら後の行で更新する",
      sdp: m({
        kind: "audio",
        fmt: [111],
        attributes: ["a=rtpmap:111 opus/48000/2", "a=rtpmap:111 OPUS/48000"],
      }),
      expected: [
        {
          payloadType: 111,
          mimeType: "audio/OPUS",
          clockRate: 48000,
          channels: 1,
        },
      ],
    },
    {
      name: "PT 64〜95 は a=rtcp-mux のない m-line と port 0 の m-line では受け付け、63 / 96 は rtcp-mux でも受け付ける",
      sdp: m({
        rtcpMux: false,
        fmt: [64],
        attributes: ["a=rtpmap:64 VP8/90000"],
      }),
      expected: [{ payloadType: 64 }],
    },
    {
      name: "PT 64〜95 は a=rtcp-mux のない m-line と port 0 の m-line では受け付け、63 / 96 は rtcp-mux でも受け付ける",
      sdp: m({ port: 0, fmt: [95], attributes: ["a=rtpmap:95 VP8/90000"] }),
      expected: [{ payloadType: 95 }],
    },
    {
      name: "PT 64〜95 は a=rtcp-mux のない m-line と port 0 の m-line では受け付け、63 / 96 は rtcp-mux でも受け付ける",
      sdp: m({
        fmt: [63, 96],
        attributes: ["a=rtpmap:63 VP9/90000", "a=rtpmap:96 VP8/90000"],
      }),
      expected: [{ payloadType: 63 }, { payloadType: 96 }],
    },
    {
      name: "rtcp-fb の parameter は type より後ろの全部を保ち、書き戻すと元の行になる",
      sdp: m({
        attributes: [
          "a=rtpmap:96 VP8/90000",
          "a=rtcp-fb:96 ccm tmmbr smaxpr=120",
        ],
      }),
      expected: [{ payloadType: 96, feedback: ["ccm tmmbr smaxpr=120"] }],
      written: "a=rtcp-fb:96 ccm tmmbr smaxpr=120\r\n",
    },
    {
      name: "rtcp-fb:* だけの SDP (RFC 4585 §4.2) では全 codec に 1 個ずつ feedback が付く",
      sdp: m({
        fmt: [96, 97, 98],
        attributes: [
          "a=rtpmap:96 VP8/90000",
          "a=rtpmap:97 VP9/90000",
          "a=rtpmap:98 H264/90000",
          "a=rtcp-fb:* nack",
          "a=rtcp-fb:* nack pli",
          "a=rtcp-fb:* ccm fir",
        ],
      }),
      expected: [96, 97, 98].map((payloadType) => ({
        payloadType,
        feedback: ["nack", "nack pli", "ccm fir"],
      })),
    },
  ] as {
    name: string;
    sdp: string;
    expected: object[];
    written?: string;
  }[])("$name", ({ sdp, expected, written }) => {
    // Act
    const description = SessionDescription.parse(sdp);

    // Assert: codec と feedback は記述どおり
    const codecs = parsedCodecs(description.media[0]);
    expect(codecs).toHaveLength(expected.length);
    expect(codecs).toMatchObject(expected);
    // Assert: 書き戻した行は元と同じ
    if (written) expect(description.string).toContain(written);
  });
});
