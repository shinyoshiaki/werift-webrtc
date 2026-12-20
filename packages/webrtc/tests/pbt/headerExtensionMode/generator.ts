import type { SeededRandom } from "../../../../pbt/src";
import {
  type Extension,
  type ExtensionProfile,
  RTCRtpHeaderExtensionParameters,
  RTP_EXTENSION_URI,
  RtpHeader,
  RtpPacket,
} from "../../../src";
import { createAudioCodec, createRtxCodec } from "../../fixture";

/** TWCC is always negotiated as id 3 (hop-by-hop: forwarded values are not kept). */
export const TWCC_ID = 3;

/** One drawn stream: its negotiation and the forwarded packets sent on it. */
export type HeaderExtensionModeScript = {
  allowMixed: boolean;
  /** MID id: 1-14 keeps a one-byte stream, 15 or above makes it two-byte. */
  midId: number;
  packets: ForwardedInput[];
  /** RTX negotiated: retransmissions go out wrapped on the RTX SSRC. */
  rtx: boolean;
  /** Indices of `packets` NACKed (once each) after every packet was sent. */
  nacks: number[];
};

export type ForwardedInput = {
  kind: "rfc8285" | "generic" | "emptyGeneric" | "none";
  profile: number;
  extensions: Extension[];
};

const lengthNear = (rng: SeededRandom) =>
  rng.pick([0, 1, 2, 15, 16, 17, 254, 255, 256, rng.int(0, 257)]);
const idNear = (rng: SeededRandom) =>
  rng.pick([0, 1, 2, TWCC_ID, 4, 13, 14, 15, 16, 20, 254, 255, 256]);

/** RFC 8285 elements with distinct ids around the one-byte / two-byte limits. */
function drawElements(rng: SeededRandom): Extension[] {
  const count = rng.int(0, 4);
  const elements: Extension[] = [];
  for (let i = 0; i < count; i++) {
    const id = idNear(rng);
    if (elements.some((e) => e.id === id)) continue;
    elements.push({
      id,
      payload: Buffer.alloc(lengthNear(rng), rng.int(0, 256)),
    });
  }
  return elements;
}

function drawPacket(rng: SeededRandom): ForwardedInput {
  const kind = rng.pick([
    "rfc8285",
    "rfc8285",
    "rfc8285",
    "generic",
    "emptyGeneric",
    "none",
  ] as const);
  switch (kind) {
    case "rfc8285":
      return {
        kind,
        profile: rng.pick([0xbede, 0x1000, 0x1000 + rng.int(1, 16)]),
        extensions: drawElements(rng),
      };
    case "generic":
      // A received generic block is a whole number of 32-bit words (RFC 3550 §5.3.1).
      return {
        kind,
        profile: rng.pick([0xabcd, 0x0001]),
        extensions: [
          {
            id: rng.pick([0, TWCC_ID]),
            payload: Buffer.alloc(4 * rng.int(1, 5), rng.int(0, 256)),
          },
        ],
      };
    case "emptyGeneric":
      return { kind, profile: 0xabcd, extensions: [] };
    case "none":
      return { kind, profile: 0xbede, extensions: [] };
  }
}

export function drawScript(
  rng: SeededRandom,
  steps: number,
): HeaderExtensionModeScript {
  return {
    allowMixed: rng.chance(0.5),
    midId: rng.pick([4, 14, 15, 20]),
    packets: Array.from({ length: steps }, () => drawPacket(rng)),
    rtx: rng.chance(0.5),
    nacks: Array.from({ length: steps }, (_, i) => i).filter(() =>
      rng.chance(0.4),
    ),
  };
}

/** The `prepareSend` parameters of a script: opus (+ RTX), MID "0", TWCC 3, MID `midId`. */
export function negotiationOf(script: HeaderExtensionModeScript) {
  return {
    codecs: script.rtx
      ? [createAudioCodec(), createRtxCodec()]
      : [createAudioCodec()],
    muxId: "0",
    headerExtensions: [
      new RTCRtpHeaderExtensionParameters({
        id: TWCC_ID,
        uri: RTP_EXTENSION_URI.transportWideCC,
      }),
      new RTCRtpHeaderExtensionParameters({
        id: script.midId,
        uri: RTP_EXTENSION_URI.sdesMid,
      }),
    ],
  };
}

export function packetOf(input: ForwardedInput, seq: number) {
  return new RtpPacket(
    new RtpHeader({
      sequenceNumber: seq,
      timestamp: seq * 960,
      payloadType: 96,
      extension: input.kind !== "none",
      extensionProfile: input.profile as ExtensionProfile,
      extensions: input.extensions.map((e) => ({
        id: e.id,
        payload: Buffer.from(e.payload),
      })),
    }),
    Buffer.from("payload"),
  );
}
