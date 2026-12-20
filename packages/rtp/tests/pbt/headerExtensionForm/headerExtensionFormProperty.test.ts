import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import {
  buildSendHeaderExtensions,
  type Extension,
  type ExtensionProfile,
  ExtensionProfiles,
  HeaderExtensionLimits,
  isTwoByteExtensionProfile,
  RTP_EXTENSION_URI,
  RtpHeader,
  RtpPacket,
  selectSendExtensionProfile,
  sendStreamNeedsTwoByteForm,
} from "../../../src";

/**
 * RTP header extension form of an outgoing packet (RFC 8285 §4.2, §4.3), for
 * any negotiated extensions, MID / RID values and packet extensions a seed
 * draws (IDs 1-255, elements of 0-255 octets as a forwarded packet may carry,
 * one-byte / two-byte with appbits / generic current profiles):
 * `selectSendExtensionProfile` keeps a profile that is neither RFC 8285 form,
 * picks two-byte for every packet of a stream `sendStreamNeedsTwoByteForm`
 * marks and one-byte only when every element fits it (a two-byte input keeps
 * its profile and appbits 0x1001-0x100F);
 * `RtpPacket.serialize` then never throws, `serializeSize` is the written
 * length, and `deSerialize` gives back the profile and the extensions.
 * The form is chosen per packet, so a stream mixes the forms only through a
 * forwarded element the one-byte form cannot hold: with the elements
 * `buildSendHeaderExtensions` writes plus forwarded elements that fit, every
 * packet of a stream has one profile (no need for `a=extmap-allow-mixed`,
 * RFC 8285 §6).
 *
 * CI runs `WERIFT_RTP_EXTENSION_FORM_SEEDS` (default 200) seeds from
 * `WERIFT_RTP_EXTENSION_FORM_SEED` (default 1), each sending
 * `WERIFT_RTP_EXTENSION_FORM_STEPS` (default 20) packets. Deterministic, so no
 * retry.
 */
const { cases, title, steps, seedSelected } = propertySeeds(
  "WERIFT_RTP_EXTENSION_FORM",
  { seeds: 200, steps: 20 },
);

const SDES = [
  RTP_EXTENSION_URI.sdesMid,
  RTP_EXTENSION_URI.sdesRTPStreamID,
  RTP_EXTENSION_URI.repairedRtpStreamId,
];

const drawId = (rng: SeededRandom) =>
  rng.chance(0.85) ? rng.int(1, 15) : rng.int(15, 256);
const drawLength = (rng: SeededRandom) =>
  rng.chance(0.85) ? rng.int(1, 17) : rng.chance(0.3) ? 0 : rng.int(17, 256);
const drawText = (rng: SeededRandom) =>
  "m".repeat(rng.chance(0.8) ? rng.int(1, 17) : rng.int(17, 40));

function drawStream(rng: SeededRandom) {
  const negotiated: { id: number; uri: string }[] = [];
  for (let i = rng.int(0, 6); i > 0; i--) {
    const id = drawId(rng);
    if (negotiated.some((e) => e.id === id)) continue;
    const uri = rng.chance(0.4) ? rng.pick(SDES) : `urn:pbt:${id}`;
    if (negotiated.some((e) => e.uri === uri)) continue;
    negotiated.push({ id, uri });
  }
  const ids = {
    mid: rng.chance(0.7) ? drawText(rng) : undefined,
    rtpStreamId: rng.chance(0.5) ? drawText(rng) : undefined,
    repairedRtpStreamId: rng.chance(0.3) ? drawText(rng) : undefined,
  };
  return { negotiated, ids };
}

function drawExtensions(rng: SeededRandom): Extension[] {
  const extensions: Extension[] = [];
  for (let i = rng.int(1, 6); i > 0; i--) {
    const id = drawId(rng);
    if (extensions.some((e) => e.id === id)) continue;
    extensions.push({
      id,
      payload: Buffer.alloc(drawLength(rng), id),
    });
  }
  return extensions;
}

const fitsOneByte = ({ id, payload }: Extension) =>
  id <= HeaderExtensionLimits.oneByteMaxId &&
  payload.length >= 1 &&
  payload.length <= HeaderExtensionLimits.oneByteMaxLength;

const exercised = {
  streamTwoByte: 0,
  packetTwoByte: 0,
  oneByte: 0,
  kept: 0,
  appbits: 0,
  appbitsKept: 0,
  steadyOneByteStream: 0,
  steadyTwoByteStream: 0,
};

describe("RTP header extension form property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "選んだ形式で serialize は例外にならず、deSerialize で同じ extension が戻り、two-byte のストリームは混ざらない",
    ),
    ({ seed }) => {
      // Arrange: 交渉した extension と MID / RID
      const rng = seededRandom(seed);
      const { negotiated, ids } = drawStream(rng);
      const streamTwoByte = sendStreamNeedsTwoByteForm(negotiated, ids);
      const expectedStream =
        negotiated.some(({ id }) => id > HeaderExtensionLimits.oneByteMaxId) ||
        [ids.mid, ids.rtpStreamId, ids.repairedRtpStreamId].some(
          (value, i) =>
            value !== undefined &&
            value.length > HeaderExtensionLimits.oneByteMaxLength &&
            negotiated.some((e) => e.uri === SDES[i]),
        );
      // Assert: ストリーム単位の判定は ID 15 以上か 16 octet を超える SDES のときだけ真
      expect(streamTwoByte).toBe(expectedStream);
      if (streamTwoByte) exercised.streamTwoByte++;

      for (let step = 0; step < steps; step++) {
        const extensions = drawExtensions(rng);
        const roll = rng.next();
        const current =
          roll < 0.6
            ? ExtensionProfiles.OneByte
            : roll < 0.8
              ? ExtensionProfiles.TwoByte
              : roll < 0.9
                ? 0x1000 + rng.int(1, 16)
                : 0xabcd;

        // Act
        const profile = selectSendExtensionProfile(
          current,
          extensions,
          streamTwoByte,
        );

        if (
          current !== ExtensionProfiles.OneByte &&
          !isTwoByteExtensionProfile(current)
        ) {
          // Assert: RFC 8285 でない profile はそのまま
          expect(profile).toBe(current);
          exercised.kept++;
          continue;
        }
        // Assert: two-byte のストリームは全パケット two-byte、one-byte は全要素が入るときだけ。
        // two-byte の appbits は one-byte に収まるときも落とさず、その profile のまま送る
        const allFit = extensions.every(fitsOneByte);
        const currentTwoByte = isTwoByteExtensionProfile(current);
        const hasAppbits =
          currentTwoByte && current !== ExtensionProfiles.TwoByte;
        const expectedProfile =
          streamTwoByte || !allFit || hasAppbits
            ? currentTwoByte
              ? current
              : ExtensionProfiles.TwoByte
            : ExtensionProfiles.OneByte;
        expect(profile).toBe(expectedProfile);
        if (profile === ExtensionProfiles.OneByte) exercised.oneByte++;
        else if (!streamTwoByte) exercised.packetTwoByte++;
        if (current > ExtensionProfiles.TwoByte) exercised.appbits++;
        if (hasAppbits && profile === current) exercised.appbitsKept++;

        // Act: 選んだ形式で書いて読み戻す
        const packet = new RtpPacket(
          new RtpHeader({
            sequenceNumber: step,
            timestamp: step * 960,
            extension: true,
            extensionProfile: profile as ExtensionProfile,
            extensions,
          }),
          Buffer.from("payload"),
        );
        const buf = packet.serialize();
        const parsed = RtpPacket.deSerialize(buf);

        // Assert: 書いた長さは serializeSize と一致し、profile と extension が戻る
        expect(buf.length).toBe(packet.serializeSize);
        expect(parsed.header.extensionProfile).toBe(profile);
        expect(
          parsed.header.extensions.map(({ id, payload }) => ({
            id,
            payload: payload.toString("hex"),
          })),
        ).toEqual(
          extensions.map(({ id, payload }) => ({
            id,
            payload: payload.toString("hex"),
          })),
        );
        expect(parsed.payload.toString()).toBe("payload");
      }
    },
  );

  test.each(cases)(
    title(
      "one-byte に入る要素だけを転送するストリームは、extmap-allow-mixed がなくても 1 つの SSRC で形式が混ざらない",
    ),
    ({ seed }) => {
      // Arrange: 交渉した extension と MID / RID
      const rng = seededRandom(seed);
      const { negotiated, ids } = drawStream(rng);
      const streamTwoByte = sendStreamNeedsTwoByteForm(negotiated, ids);

      // Act: one-byte に入る転送要素に、送信側が書く要素を足して各パケットの形式を選ぶ
      const profiles = new Set<number>();
      for (let step = 0; step < steps; step++) {
        const forwarded = drawExtensions(rng).filter(fitsOneByte);
        const extensions = buildSendHeaderExtensions(
          forwarded,
          negotiated,
          ids,
        );
        profiles.add(
          selectSendExtensionProfile(
            ExtensionProfiles.OneByte,
            extensions,
            streamTwoByte,
          ),
        );
      }

      // Assert: 1 つのストリームの全パケットが同じ形式で、それはストリーム単位の判定どおり
      expect([...profiles]).toEqual([
        streamTwoByte ? ExtensionProfiles.TwoByte : ExtensionProfiles.OneByte,
      ]);
      if (streamTwoByte) exercised.steadyTwoByteStream++;
      else exercised.steadyOneByteStream++;
    },
  );

  test.skipIf(seedSelected)("各分岐を seed が通っている", () => {
    // Assert: ストリーム単位の two-byte、パケット単位の two-byte、one-byte、profile の保持、appbits とその保持、形式が混ざらないストリーム (one-byte / two-byte) を通っている
    for (const [name, count] of Object.entries(exercised)) {
      expect({ name, count: count > 0 }).toEqual({ name, count: true });
    }
  });
});
