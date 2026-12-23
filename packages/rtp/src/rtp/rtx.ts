// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { RtpHeader, RtpPacket } from "./rtp";

/**
 * The original packet of an RTX packet (RFC 4588). Its header extensions are
 * those the RTX packet carries: a sender copies the original's onto it (§4).
 * @see tests/rtp/rtx.test.ts "unwrapRtx は RTX パケットの extension profile と拡張を復元パケットへ引き継ぐ"
 */
export function unwrapRtx(rtx: RtpPacket, payloadType: number, ssrc: number) {
  if (rtx.payload.length < 2) {
    throw new Error("RTX payload too short");
  }
  const packet = new RtpPacket(
    new RtpHeader({
      payloadType,
      marker: rtx.header.marker,
      sequenceNumber: rtx.payload.readUInt16BE(0),
      timestamp: rtx.header.timestamp,
      ssrc,
      extension: rtx.header.extension,
      extensionProfile: rtx.header.extensionProfile,
      extensions: rtx.header.extensions.map(({ id, payload }) => ({
        id,
        payload,
      })),
    }),
    rtx.payload.subarray(2),
  );
  return packet;
}

export function wrapRtx(
  packet: RtpPacket,
  payloadType: number,
  sequenceNumber: number,
  ssrc: number,
) {
  const originalSequence = Buffer.allocUnsafe(2);
  originalSequence.writeUInt16BE(packet.header.sequenceNumber, 0);
  const rtx = new RtpPacket(
    new RtpHeader({
      payloadType,
      marker: packet.header.marker,
      sequenceNumber,
      timestamp: packet.header.timestamp,
      ssrc,
      csrc: packet.header.csrc,
      // The RTX packet carries the original's header extensions in the
      // original's form: profile (a two-byte appbits or a generic RFC 3550
      // profile included) and extension bit, not the default one-byte.
      // Test: tests/rtp/rtx.test.ts "wrapRtx は元パケットの extension profile (appbits 付き two-byte・汎用 profile) と拡張ブロックを引き継ぐ"
      extension: packet.header.extension,
      extensionProfile: packet.header.extensionProfile,
      extensions: packet.header.extensions.map(({ id, payload }) => ({
        id,
        payload,
      })),
    }),
    Buffer.concat([originalSequence, packet.payload]),
  );
  return rtx;
}
