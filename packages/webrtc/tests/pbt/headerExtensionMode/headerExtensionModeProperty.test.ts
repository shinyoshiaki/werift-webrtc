import { setTimeout } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  type DroppedHeaderExtensionStats,
  type Extension,
  GenericNack,
  RTCPeerConnection,
  RTCRtpSender,
  RTP_EXTENSION_URI,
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
 * `"standard"` and `"passthrough"` modes of `RTCRtpSender`
 * (`PeerConfig.rtpHeaderExtensionMode`) on the packets a seed draws: RFC 8285
 * one-byte / two-byte (appbits 0x1001-0x100F included) inputs with elements
 * around the id (0, 1-14, 15-255, 256) and length (0, 1-16, 17-255, 256)
 * limits, generic RFC 3550 blocks, generic headers without a block, and
 * packets without extensions. The sender negotiated TWCC, MID and a drawn set
 * of other URIs, with or without `a=extmap-allow-mixed`; the packets come
 * with or without the ID → URI list of a source connection.
 *
 * Every packet of both modes is sent (no exception) and decrypts to the same
 * header extensions. Its form, elements and the drop counters follow an
 * oracle written from RFC 8285 and the documented modes apart from `src`:
 * - with a source list, an element is sent under this sender's ID for its
 *   URI and the source's MID / RID / TWCC / abs-send-time are left out;
 *   without one its ID is read as this sender's;
 * - the sender's own MID and TWCC always win;
 * - an unnegotiated element is dropped by `"standard"` and keeps its ID in
 *   `"passthrough"` unless the sender negotiated that ID;
 * - without allow-mixed, a one-byte stream stays one-byte in `"standard"`;
 *   `"passthrough"` sends a packet with an element only two-byte holds in
 *   two-byte;
 * - a generic block is dropped by `"standard"` and sent unchanged, without a
 *   TWCC sequence, by `"passthrough"`.
 * So `"standard"` sends negotiated IDs only, and everything it sends
 * `"passthrough"` sends too. The TWCC sequence of the packets that carry it
 * goes up by one each. After the packets, a drawn subset is NACKed (with or
 * without RTX, for some seeds after the mode was switched): each is
 * retransmitted once (on the RTX SSRC when negotiated)
 * with the profile and elements, TWCC aside, of its first send, and is not
 * counted as dropped again; the TWCC and one-form claims include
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
  passthroughOnlyTwoByte: 0,
  remapped: 0,
  appbitsKept: 0,
  genericPassed: 0,
  modeSwitched: 0,
  genericRebuilt: 0,
  twoByteStream: 0,
  rtxResent: 0,
  genericResent: 0,
  notNegotiated: 0,
  idCollision: 0,
  unsupportedForm: 0,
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

type Expected = Omit<Sent, "twcc"> & { dropped: DroppedHeaderExtensionStats };

const noDrop = (): DroppedHeaderExtensionStats => ({
  notNegotiated: 0,
  idCollision: 0,
  unsupportedForm: 0,
  genericProfile: 0,
});

/** The source's own identifiers and per-hop values: never carried over. */
const REPLACED_URIS: string[] = [
  RTP_EXTENSION_URI.sdesMid,
  RTP_EXTENSION_URI.sdesRTPStreamID,
  RTP_EXTENSION_URI.transportWideCC,
  RTP_EXTENSION_URI.absSendTime,
];

/** The expected extension part of a packet, or "unchanged" for a passed generic block. */
function oracle(
  script: HeaderExtensionModeScript,
  input: ForwardedInput,
  mode: RtpHeaderExtensionMode,
): Expected | "unchanged" {
  if (input.kind === "generic" && mode === "passthrough") return "unchanged";
  const dropped = noDrop();
  if (input.kind === "generic") dropped.genericProfile++;
  const idOfUri = new Map(script.negotiated.map((e) => [e.uri, e.id]));
  const ownIds = [TWCC_ID, script.midId];
  const usedIds = [...ownIds, ...idOfUri.values()];
  const stream2 = usedIds.some((id) => id > 14);

  // The elements under this sender's IDs.
  const translated: Extension[] = [];
  for (const e of input.kind === "rfc8285" ? input.extensions : []) {
    const uri = script.source?.find((s) => s.id === e.id)?.uri;
    if (uri !== undefined && REPLACED_URIS.includes(uri)) continue;
    const id = script.source
      ? uri === undefined
        ? undefined
        : idOfUri.get(uri)
      : usedIds.includes(e.id)
        ? e.id
        : undefined;
    if (id !== undefined) translated.push({ id, payload: e.payload });
    else if (mode === "standard") dropped.notNegotiated++;
    else if (usedIds.includes(e.id)) dropped.idCollision++;
    else translated.push(e);
  }
  const given = translated.filter((e) => !ownIds.includes(e.id));

  const needsTwo = given.some((e) => fitsTwo(e) && !fitsOne(e));
  const keepsOne =
    !script.allowMixed && !stream2 && !(mode === "passthrough" && needsTwo);
  const kept = given.filter(keepsOne ? fitsOne : fitsTwo);
  dropped.unsupportedForm = given.length - kept.length;
  const appbits =
    input.kind === "rfc8285" &&
    isTwoByteProfile(input.profile) &&
    input.profile !== 0x1000;
  const twoByte = !keepsOne && (stream2 || needsTwo || appbits);
  const inputTwoByte =
    input.kind === "rfc8285" && isTwoByteProfile(input.profile);
  return {
    profile: twoByte ? (inputTwoByte ? input.profile : 0x1000) : 0xbede,
    elements: [{ id: script.midId, payload: Buffer.from("0") }, ...kept]
      .sort((a, b) => a.id - b.id)
      .map(({ id, payload }) => [id, [...payload]]),
    dropped,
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
  /** Set this mode after the packets were sent, before they are NACKed. */
  nackMode?: RtpHeaderExtensionMode,
) {
  const { sender, sendRtp, srtp } = createConnectedRtpSender({
    srtpLoopback: true,
    rtpHeaderExtensionMode: mode,
  });
  sender.prepareSend(negotiationOf(script));
  sender.setHeaderExtensionAllowMixed(script.allowMixed);
  try {
    for (const [i, input] of script.packets.entries()) {
      await sender.sendRtp(packetOf(input, i + 1), {
        sourceHeaderExtensions: script.source,
      });
    }
    const firsts = sentRtpHeaders(sendRtp).length;
    const dropped = sender.getDroppedHeaderExtensionStats();
    if (nackMode) sender.rtpHeaderExtensionMode = nackMode;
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
      dropped,
      droppedAfterResend: sender.getDroppedHeaderExtensionStats(),
    };
  } finally {
    sender.stop();
  }
}

describe("header extension mode property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "standard / passthrough の各パケットは例外なく送られ、形式と要素は RFC 8285 の oracle どおりで、standard は交渉済みの ID だけを、passthrough はそれをすべて含めて送る",
    ),
    async ({ seed }) => {
      // Arrange: 交渉 (allow-mixed の有無、MID id) と転送パケット列を引く
      const rng = seededRandom(seed);
      const script = drawScript(rng, steps);

      // Act: 同じ入力を standard と passthrough の sender で送る
      // NACK の前にモードを入れ替える seed もある (再送は初回の形を保つ)
      const switched = rng.chance(0.5);
      const standard = await run(
        script,
        "standard",
        switched ? "passthrough" : undefined,
      );
      const passthrough = await run(
        script,
        "passthrough",
        switched ? "standard" : undefined,
      );
      if (switched && script.nacks.length > 0) exercised.modeSwitched++;

      for (const [mode, result] of [
        ["standard", standard],
        ["passthrough", passthrough],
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
        const droppedTotal = noDrop();
        script.packets.forEach((input, i) => {
          const expected = oracle(script, input, mode);
          const header = result.headers[i]!;
          if (expected === "unchanged") {
            // Assert: passthrough の汎用ブロックは profile もバイト列も変えない
            expect(header.extensionProfile).toBe(input.profile);
            expect(header.extensions).toEqual(input.extensions);
            exercised.genericPassed++;
            return;
          }
          // Assert: 形式と要素 (TWCC 以外) は oracle どおり
          expect({
            profile: sent[i]!.profile,
            elements: sent[i]!.elements,
          }).toEqual({
            profile: expected.profile,
            elements: expected.elements,
          });
          for (const reason of Object.keys(droppedTotal) as Array<
            keyof DroppedHeaderExtensionStats
          >) {
            droppedTotal[reason] += expected.dropped[reason];
          }
          if (input.kind === "generic") exercised.genericRebuilt++;
        });
        // Assert: 落とした数は理由ごとに oracle の合計と同じで、再送では増えない
        expect(result.dropped).toEqual(droppedTotal);
        expect(result.droppedAfterResend).toEqual(droppedTotal);
        exercised.notNegotiated += droppedTotal.notNegotiated;
        exercised.idCollision += droppedTotal.idCollision;
        exercised.unsupportedForm += droppedTotal.unsupportedForm;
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
            // Assert: passthrough の汎用ブロックは再送でも profile もバイト列も変えない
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

      const negotiatedIds = [
        TWCC_ID,
        script.midId,
        ...script.negotiated.map((e) => e.id),
      ];
      const stream2 = negotiatedIds.some((id) => id > 14);
      if (stream2) exercised.twoByteStream++;
      script.packets.forEach((input, i) => {
        const s = summarize(standard.headers[i]!);
        // Assert: standard が送るのは交渉済みの ID だけ
        for (const [id] of s.elements) expect(negotiatedIds).toContain(id);
        if (input.kind === "generic") return;
        // Assert: standard が送った要素は passthrough も同じ値で送る
        const p = summarize(passthrough.headers[i]!);
        expect(p.elements).toEqual(expect.arrayContaining(s.elements));
        if (
          !script.allowMixed &&
          !stream2 &&
          isTwoByteProfile(p.profile) &&
          !isTwoByteProfile(s.profile)
        ) {
          exercised.passthroughOnlyTwoByte++;
        }
        if (
          script.source &&
          s.elements.some(
            ([id]) =>
              id !== script.midId && !input.extensions.some((e) => e.id === id),
          )
        ) {
          exercised.remapped++;
        }
        if (
          input.kind === "rfc8285" &&
          isTwoByteProfile(input.profile) &&
          input.profile !== 0x1000 &&
          s.profile === input.profile
        ) {
          exercised.appbitsKept++;
        }
      });
    },
  );

  test.each(cases)(
    title(
      "rtpHeaderExtensionMode の未知の値は PeerConfig・sender options・setter で同じ TypeError になり、sender の値は変わらない",
    ),
    ({ seed }) => {
      // Arrange: 既知の値と大文字小文字や綴りだけ違う値を引く
      const rng = seededRandom(seed);
      const invalid = rng.pick([
        "Passthrough",
        "forward",
        "STANDARD",
        "",
        " standard",
        "pass-through",
        `passthrough${rng.int(0, 100)}`,
      ]) as RtpHeaderExtensionMode;
      const initial = rng.pick(["standard", "passthrough"] as const);
      const sender = new RTCRtpSender("audio", {
        rtpHeaderExtensionMode: initial,
      });

      // Act: 3 か所に同じ不正値を渡す
      const errors = [
        () => new RTCPeerConnection({ rtpHeaderExtensionMode: invalid }),
        () => new RTCRtpSender("audio", { rtpHeaderExtensionMode: invalid }),
        () => {
          sender.rtpHeaderExtensionMode = invalid;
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
          "rtpHeaderExtensionMode must be one of standard, passthrough",
        );
      }
      expect(sender.rtpHeaderExtensionMode).toBe(initial);
      sender.stop();
    },
  );

  test.skipIf(seedSelected)("引いた入力が各分岐に届いている", () => {
    // Assert: passthrough 固有の two-byte、ID の付け替え、落とす理由の各種、appbits の保持、汎用ブロックの両扱い、two-byte ストリーム、RTX と汎用ブロックの再送がどれも出る
    for (const [branch, count] of Object.entries(exercised)) {
      expect(count, branch).toBeGreaterThan(0);
    }
  });
});
