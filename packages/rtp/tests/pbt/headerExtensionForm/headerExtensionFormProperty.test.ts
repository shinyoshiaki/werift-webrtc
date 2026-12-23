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
 * Received bytes: for any extension block (one-byte with ID 0 / 15 elements
 * and padding, two-byte with appbits, a generic profile, well-formed or cut),
 * a packet `deSerialize` accepts is written by `serialize` without an
 * exception and reads back with the same profile, extensions and payload, and
 * the payload starts right after the block.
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

/**
 * The bytes of a received extension block, padded to 32 bits: elements of the
 * form `profile` names, mixed with padding, one-byte ID 0 / 15 elements and,
 * rarely, a length that runs over the block or random bytes.
 */
function drawReceivedBlock(rng: SeededRandom, profile: number) {
  const bytes: number[] = [];
  const random = (length: number) =>
    Array.from({ length }, () => rng.int(0, 256));
  const oneByte = profile === ExtensionProfiles.OneByte;
  if (!oneByte && !isTwoByteExtensionProfile(profile)) {
    return Buffer.from(random(rng.int(0, 5) * 4));
  }
  for (let i = rng.int(0, 6); i > 0; i--) {
    const roll = rng.next();
    if (roll < 0.2) {
      bytes.push(...Array(rng.int(1, 4)).fill(0));
    } else if (roll < 0.25) {
      bytes.push(...random(rng.int(1, 6)));
    } else if (oneByte) {
      const id = roll < 0.35 ? 0 : roll < 0.4 ? 15 : rng.int(1, 15);
      const length = rng.int(id === 0 ? 2 : 1, 17);
      bytes.push((id << 4) | (length - 1), ...random(length));
    } else {
      const length = rng.chance(0.8) ? rng.int(0, 18) : rng.int(18, 256);
      bytes.push(rng.int(1, 256), length, ...random(length));
    }
  }
  while (bytes.length % 4 !== 0) bytes.push(0);
  return Buffer.from(bytes);
}

/** Whether a one-byte block has an ID 0 element with a non-zero length field, or an ID 15 one, that parsing reaches. */
function oneByteTerminator(block: Buffer): "id0" | "id15" | undefined {
  for (let offset = 0; offset < block.length; ) {
    const octet = block[offset];
    if (octet === 0) offset++;
    else if (octet >> 4 === 0) return "id0";
    else if (octet >> 4 === 15) return "id15";
    else offset += 2 + (octet & 0xf);
  }
  return undefined;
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
  receivedOneByte: 0,
  receivedId0: 0,
  receivedId15: 0,
  receivedAppbits: 0,
  receivedGeneric: 0,
  receivedRejected: 0,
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

  test.each(cases)(
    title(
      "deSerialize が受理した受信バイト列は serialize で例外にならず、読み直しても同じ拡張と payload になる",
    ),
    ({ seed }) => {
      const rng = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange: 拡張ブロックの後に payload を置いた受信パケット
        const roll = rng.next();
        const profile =
          roll < 0.6
            ? ExtensionProfiles.OneByte
            : roll < 0.85
              ? 0x1000 + rng.int(0, 16)
              : 0xabcd;
        const block = drawReceivedBlock(rng, profile);
        const fixed = Buffer.alloc(16);
        fixed[0] = 0x90;
        fixed.writeUInt16BE(profile, 12);
        fixed.writeUInt16BE(block.length / 4, 14);
        const raw = Buffer.concat([fixed, block, Buffer.from("payload")]);

        // Act: 読む。ブロックを超える要素は理由つきで拒否される
        let parsed: RtpPacket;
        try {
          parsed = RtpPacket.deSerialize(raw);
        } catch (error) {
          expect((error as Error).message).toBe(
            "RTP header extension truncated",
          );
          exercised.receivedRejected++;
          continue;
        }
        // Act: 書き直して読み戻す
        const again = RtpPacket.deSerialize(parsed.serialize());

        // Assert: payload はブロックの直後から始まり、書き直しても profile・拡張・payload が同じ
        expect(parsed.payload.toString()).toBe("payload");
        expect(again.payload.toString()).toBe("payload");
        expect(again.header.extensionProfile).toBe(profile);
        expect(again.header.extensions).toEqual(parsed.header.extensions);

        // Assert: 分岐の到達を数える
        if (profile === ExtensionProfiles.OneByte) {
          exercised.receivedOneByte++;
          const terminator = oneByteTerminator(block);
          if (terminator === "id0") exercised.receivedId0++;
          if (terminator === "id15") exercised.receivedId15++;
        } else if (profile === 0xabcd) exercised.receivedGeneric++;
        else if (profile > ExtensionProfiles.TwoByte) {
          exercised.receivedAppbits++;
        }
      }
    },
  );

  test.skipIf(seedSelected)("各分岐を seed が通っている", () => {
    // Assert: ストリーム単位の two-byte、パケット単位の two-byte、one-byte、profile の保持、appbits とその保持、形式が混ざらないストリーム (one-byte / two-byte)、受信ブロックの one-byte・ID 0・ID 15・appbits・汎用 profile・拒否を通っている
    for (const [name, count] of Object.entries(exercised)) {
      expect({ name, count: count > 0 }).toEqual({ name, count: true });
    }
  });
});
