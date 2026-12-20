import { setTimeout } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  type Extension,
  GenericNack,
  RTCPeerConnection,
  RTCRtpSender,
  RtcpTransportLayerFeedback,
  type RtpHeader,
  type RtpHeaderExtensionMode,
} from "../../../src";
import { createConnectedRtpSender, sentRtpHeaders } from "../../fixture";
import {
  drawScript,
  type ForwardedInput,
  type HeaderExtensionModeScript,
  negotiationOf,
  packetOf,
  TWCC_ID,
} from "./generator";

/**
 * `"standard"` and `"forward"` header extension modes of `RTCRtpSender`
 * (`PeerConfig.rtpHeaderExtensionMode`) on the forwarded packets a seed
 * draws: RFC 8285 one-byte / two-byte (appbits 0x1001-0x100F included)
 * inputs with elements around the id (0, 1-14, 15-255, 256) and length
 * (0, 1-16, 17-255, 256) limits, generic RFC 3550 blocks, generic headers
 * without a block, and packets without extensions, on a one-byte (MID 1-14)
 * or two-byte (MID 15+) stream with or without `a=extmap-allow-mixed`.
 *
 * Every packet of both modes is sent (no exception) and decrypts to the same
 * header extensions. Its form and elements follow an oracle written from
 * RFC 8285 apart from `src`: werift's TWCC / MID plus the forwarded elements
 * that fit the two-byte form; without allow-mixed on a one-byte stream only
 * those that fit one-byte, in one-byte, except that `"forward"` sends a
 * packet whose built elements (a forwarded TWCC is replaced, so it does not
 * count) include one only two-byte holds in two-byte. So the two modes
 * send the same extension bytes for every RFC 8285 input whose elements fit
 * the stream's form (and for every input with allow-mixed or on a two-byte
 * stream), and `"standard"` never mixes forms without allow-mixed. A generic
 * block is rebuilt in RFC 8285 form by `"standard"` and sent unchanged (no
 * TWCC sequence taken) by `"forward"`; a generic header without a block is a
 * packet without extensions in both. The TWCC sequence of the packets that
 * carry it goes up by one each. After the packets, a drawn subset is NACKed
 * (with or without RTX): each is retransmitted once (on the RTX SSRC when
 * negotiated) with the profile and elements, TWCC aside, of its first send,
 * so a passed generic block stays unchanged and takes no TWCC sequence on
 * retransmission either; the TWCC and one-form claims include
 * retransmissions.
 *
 * CI runs `WERIFT_HEADER_EXTENSION_MODE_SEEDS` (default 20) seeds from
 * `WERIFT_HEADER_EXTENSION_MODE_SEED` (default 1),
 * `WERIFT_HEADER_EXTENSION_MODE_STEPS` (default 8) packets each.
 * Deterministic (no clock dependence in the checked values), so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_HEADER_EXTENSION_MODE",
  { seeds: 20, steps: 8 },
);

const exercised = {
  forwardOnlyTwoByte: 0,
  droppedForOneForm: 0,
  appbitsKept: 0,
  genericPassed: 0,
  genericRebuilt: 0,
  twoByteStream: 0,
  rtxResent: 0,
  genericResent: 0,
};

// RFC 8285 §4.2 / §4.3, written apart from src.
const fitsOne = ({ id, payload }: Extension) =>
  id >= 1 && id <= 14 && payload.length >= 1 && payload.length <= 16;
const fitsTwo = ({ id, payload }: Extension) =>
  id >= 1 && id <= 255 && payload.length <= 255;
const isTwoByteProfile = (profile: number) => (profile & 0xfff0) === 0x1000;

type Sent = {
  profile: number;
  /** id → payload of every element but TWCC (its value is stamped per hop). */
  elements: [number, number[]][];
  twcc?: number;
};

/** The expected extension part of a packet, or "unchanged" for a passed generic block. */
function oracle(
  script: HeaderExtensionModeScript,
  input: ForwardedInput,
  mode: RtpHeaderExtensionMode,
): Omit<Sent, "twcc"> | "unchanged" {
  if (input.kind === "generic" && mode === "forward") return "unchanged";
  const stream2 = script.midId > 14;
  const candidates = (input.kind === "rfc8285" ? input.extensions : []).filter(
    fitsTwo,
  );
  // werift's TWCC / MID, then the forwarded elements (TWCC is hop-by-hop: replaced).
  const build = (kept: Extension[]) => {
    const elements = new Map<number, Buffer>([
      [TWCC_ID, Buffer.alloc(2)],
      [script.midId, Buffer.from("0")],
    ]);
    for (const e of kept) {
      if (e.id !== TWCC_ID) elements.set(e.id, e.payload);
    }
    return elements;
  };
  const forwardNeeds =
    mode === "forward" &&
    [...build(candidates)].some(([id, payload]) => !fitsOne({ id, payload }));
  const keepsOne = !script.allowMixed && !stream2 && !forwardNeeds;
  const elements = build(keepsOne ? candidates.filter(fitsOne) : candidates);
  const all = [...elements].map(([id, payload]) => ({ id, payload }));
  const appbits =
    input.kind === "rfc8285" &&
    isTwoByteProfile(input.profile) &&
    input.profile !== 0x1000;
  const twoByte =
    !keepsOne && (stream2 || all.some((e) => !fitsOne(e)) || appbits);
  const inputTwoByte =
    input.kind === "rfc8285" && isTwoByteProfile(input.profile);
  return {
    profile: twoByte ? (inputTwoByte ? input.profile : 0x1000) : 0xbede,
    elements: [...elements]
      .filter(([id]) => id !== TWCC_ID)
      .sort(([a], [b]) => a - b)
      .map(([id, payload]) => [id, [...payload]]),
  };
}

const summarize = (h: RtpHeader): Sent => {
  const twcc = h.extensions.find((e) => e.id === TWCC_ID);
  return {
    profile: h.extensionProfile,
    elements: h.extensions
      .filter((e) => e.id !== TWCC_ID)
      .map((e) => [e.id, [...e.payload]]),
    twcc:
      isTwoByteProfile(h.extensionProfile) || h.extensionProfile === 0xbede
        ? twcc?.payload.readUInt16BE(0)
        : undefined,
  };
};

async function run(
  script: HeaderExtensionModeScript,
  mode: RtpHeaderExtensionMode,
) {
  const { sender, sendRtp, srtp } = createConnectedRtpSender({
    srtpLoopback: true,
    headerExtensionMode: mode,
  });
  sender.prepareSend(negotiationOf(script));
  sender.setHeaderExtensionAllowMixed(script.allowMixed);
  try {
    for (const [i, input] of script.packets.entries()) {
      await sender.sendRtp(packetOf(input, i + 1));
    }
    const firsts = sentRtpHeaders(sendRtp).length;
    if (script.nacks.length > 0) {
      const sentSeqs = sentRtpHeaders(sendRtp).map((h) => h.sequenceNumber);
      sender.handleRtcpPacket(
        new RtcpTransportLayerFeedback({
          feedback: new GenericNack({
            lost: script.nacks.map((i) => sentSeqs[i]!),
            senderSsrc: 1,
            mediaSourceSsrc: sender.ssrc,
          }),
        }),
      );
      // 再送は送信キューを通るので、全件が書かれるまで待つ
      for (
        let wait = 0;
        wait < 500 &&
        sentRtpHeaders(sendRtp).length < firsts + script.nacks.length;
        wait++
      ) {
        await setTimeout(1);
      }
    }
    const calls = sendRtp.mock.calls.map(([payload, header]) => ({
      payload: Buffer.from(payload),
      header,
    }));
    return {
      headers: calls.slice(0, firsts).map((c) => c.header),
      resent: calls.slice(firsts),
      all: calls.map((c) => c.header),
      rtxSsrc: sender.rtxSsrc,
      ssrc: sender.ssrc,
      srtp: srtp!,
    };
  } finally {
    sender.stop();
  }
}

describe("header extension mode property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "standard / forward の各パケットは例外なく送られ、形式と要素は RFC 8285 の oracle どおりで、ストリームの形に入る入力では両モードが同じ拡張を送る",
    ),
    async ({ seed }) => {
      // Arrange: 交渉 (allow-mixed の有無、MID id) と転送パケット列を引く
      const rng = seededRandom(seed);
      const script = drawScript(rng, steps);

      // Act: 同じ入力を standard と forward の sender で送る
      const standard = await run(script, "standard");
      const forward = await run(script, "forward");

      for (const [mode, result] of [
        ["standard", standard],
        ["forward", forward],
      ] as const) {
        // Assert: 全パケットが送られ、受信側で同じ拡張に復号できる (RTX なしの再送は
        // 受信済み index なので SRTP の replay として拒否される。それ以外の失敗はない)
        expect(result.headers).toHaveLength(script.packets.length);
        expect(
          result.srtp.failures.filter(
            (f) => script.rtx || f.error.name !== "SrtpReplayError",
          ),
        ).toEqual([]);
        expect(result.srtp.received).toHaveLength(
          script.packets.length + (script.rtx ? script.nacks.length : 0),
        );
        const sent = result.all.map(summarize);
        result.srtp.received.forEach((packet, i) => {
          expect(packet.header.extensionProfile).toBe(sent[i]!.profile);
          if (
            isTwoByteProfile(sent[i]!.profile) ||
            sent[i]!.profile === 0xbede
          ) {
            expect(packet.header.extensions).toEqual(result.all[i]!.extensions);
          }
        });
        script.packets.forEach((input, i) => {
          const expected = oracle(script, input, mode);
          const header = result.headers[i]!;
          if (expected === "unchanged") {
            // Assert: forward の汎用ブロックは profile もバイト列も変えない
            expect(header.extensionProfile).toBe(input.profile);
            expect(header.extensions).toEqual(input.extensions);
            exercised.genericPassed++;
            return;
          }
          // Assert: 形式と要素 (TWCC 以外) は oracle どおり
          expect({
            profile: sent[i]!.profile,
            elements: sent[i]!.elements,
          }).toEqual(expected);
          if (input.kind === "generic") exercised.genericRebuilt++;
        });
        // Assert: NACK した各パケットは 1 回ずつ再送され (RTX なら RTX の SSRC で包む)、
        // profile と TWCC 以外の要素は初回に送ったものと同じ
        expect(result.resent).toHaveLength(script.nacks.length);
        const firstsBySeq = new Map(
          result.headers.map((h, i) => [h.sequenceNumber, i] as const),
        );
        const resentOf = result.resent.map(({ payload, header }) => {
          expect(header.ssrc).toBe(script.rtx ? result.rtxSsrc : result.ssrc);
          const original = firstsBySeq.get(
            script.rtx ? payload.readUInt16BE(0) : header.sequenceNumber,
          )!;
          const again = summarize(header);
          const first = summarize(result.headers[original]!);
          expect({ profile: again.profile, elements: again.elements }).toEqual({
            profile: first.profile,
            elements: first.elements,
          });
          if (oracle(script, script.packets[original]!, mode) === "unchanged") {
            // Assert: forward の汎用ブロックは再送でも profile もバイト列も変えない
            expect(header.extensions).toEqual(
              script.packets[original]!.extensions,
            );
            exercised.genericResent++;
          }
          if (script.rtx) exercised.rtxResent++;
          return original;
        });
        expect([...resentOf].sort((a, b) => a - b)).toEqual(script.nacks);
        // Assert: TWCC を載せたパケット (再送を含む) の連番は 1 ずつ進む (汎用ブロックを通したパケットは初回も再送も使わない)
        const twccs = sent.flatMap((s) =>
          s.twcc === undefined ? [] : [s.twcc],
        );
        twccs.forEach((value, i) => {
          if (i > 0) expect(value).toBe((twccs[i - 1]! + 1) & 0xffff);
        });
        // Assert: standard は allow-mixed 未交渉なら 1 ストリームで形式を混ぜない
        if (mode === "standard" && !script.allowMixed) {
          const forms = new Set(sent.map((s) => isTwoByteProfile(s.profile)));
          expect(forms.size).toBe(1);
        }
      }

      // Assert: forward 固有の場合 (one-byte ストリームで two-byte にしか入らない要素) 以外は両モードが同じ拡張を送る
      const stream2 = script.midId > 14;
      if (stream2) exercised.twoByteStream++;
      script.packets.forEach((input, i) => {
        if (input.kind === "generic") return;
        const s = summarize(standard.headers[i]!);
        const f = summarize(forward.headers[i]!);
        const forwardOnly =
          input.kind === "rfc8285" &&
          !script.allowMixed &&
          !stream2 &&
          input.extensions.some(
            (e) => e.id !== TWCC_ID && fitsTwo(e) && !fitsOne(e),
          );
        if (forwardOnly) {
          exercised.forwardOnlyTwoByte++;
          expect(isTwoByteProfile(f.profile)).toBe(true);
          return;
        }
        expect({ profile: f.profile, elements: f.elements }).toEqual({
          profile: s.profile,
          elements: s.elements,
        });
        if (
          input.kind === "rfc8285" &&
          isTwoByteProfile(input.profile) &&
          input.profile !== 0x1000 &&
          s.profile === input.profile
        ) {
          exercised.appbitsKept++;
        }
        if (
          input.kind === "rfc8285" &&
          s.elements.length < input.extensions.length
        ) {
          exercised.droppedForOneForm++;
        }
      });
    },
  );

  test.each(cases)(
    title(
      "headerExtensionMode の未知の値は PeerConfig・sender options・setter で同じ TypeError になり、sender の値は変わらない",
    ),
    ({ seed }) => {
      // Arrange: 既知の値と大文字小文字や綴りだけ違う値を引く
      const rng = seededRandom(seed);
      const invalid = rng.pick([
        "Forward",
        "forwarding",
        "STANDARD",
        "",
        " standard",
        "passthrough",
        `forward${rng.int(0, 100)}`,
      ]) as RtpHeaderExtensionMode;
      const initial = rng.pick(["standard", "forward"] as const);
      const sender = new RTCRtpSender("audio", {
        headerExtensionMode: initial,
      });

      // Act: 3 か所に同じ不正値を渡す
      const errors = [
        () => new RTCPeerConnection({ rtpHeaderExtensionMode: invalid }),
        () => new RTCRtpSender("audio", { headerExtensionMode: invalid }),
        () => {
          sender.headerExtensionMode = invalid;
        },
      ].map((act) => {
        try {
          act();
        } catch (error) {
          return error as Error;
        }
        return undefined;
      });

      // Assert: どれも同じメッセージの TypeError で、sender の値は初期値のまま
      for (const error of errors) {
        expect(error).toBeInstanceOf(TypeError);
        expect(error!.message).toBe(
          "rtpHeaderExtensionMode must be one of standard, forward",
        );
      }
      expect(sender.headerExtensionMode).toBe(initial);
      sender.stop();
    },
  );

  test.skipIf(seedSelected)("引いた入力が各分岐に届いている", () => {
    // Assert: forward 固有の two-byte、one-byte に揃えるための削除、appbits の保持、汎用ブロックの両扱い、two-byte ストリーム、RTX の再送、汎用ブロックの再送がどれも出る
    expect(exercised.forwardOnlyTwoByte).toBeGreaterThan(0);
    expect(exercised.droppedForOneForm).toBeGreaterThan(0);
    expect(exercised.appbitsKept).toBeGreaterThan(0);
    expect(exercised.genericPassed).toBeGreaterThan(0);
    expect(exercised.genericRebuilt).toBeGreaterThan(0);
    expect(exercised.twoByteStream).toBeGreaterThan(0);
    expect(exercised.rtxResent).toBeGreaterThan(0);
    expect(exercised.genericResent).toBeGreaterThan(0);
  });
});
