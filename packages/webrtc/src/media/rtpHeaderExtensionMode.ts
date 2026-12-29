// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { createWebRtcTypeError } from "../errors";

/**
 * How an {@link RTCRtpSender} treats the header extensions of a packet given
 * to `sendRtp()` or received on its track. See
 * {@link PeerConfig.rtpHeaderExtensionMode}.
 * - `"standard"` (default): for WebRTC peers, also when forwarding a received
 *   track. Elements this connection negotiated are sent under its IDs
 *   (matched by URI when the source's IDs are known); every other element and
 *   a generic RFC 3550 profile block are dropped. One RFC 8285 form per
 *   stream unless `a=extmap-allow-mixed` was negotiated.
 * - `"passthrough"`: for a receiver of your own that reads data the SDP does
 *   not describe. Negotiated elements are handled as in `"standard"`;
 *   unnegotiated ones keep their ID unless this connection uses that ID. A
 *   generic RFC 3550 profile block is sent unchanged, without werift's
 *   extensions on that packet. An RFC 8285 element that does not fit one-byte
 *   switches its packet to two-byte, also without `a=extmap-allow-mixed`.
 */
export type RtpHeaderExtensionMode = "standard" | "passthrough";
export const RtpHeaderExtensionModes: readonly RtpHeaderExtensionMode[] = [
  "standard",
  "passthrough",
];

/**
 * Header extension data an {@link RTCRtpSender} did not send, by reason
 * (`getDroppedHeaderExtensionStats()`). Elements are counted at the first
 * send of a packet, not again for a NACK retransmission. The MID / RID / TWCC /
 * abs-send-time of the source are replaced by the sender's own, not dropped.
 */
export type DroppedHeaderExtensionStats = {
  /** Elements this connection did not negotiate (`"standard"`). */
  notNegotiated: number;
  /** Unnegotiated elements whose ID this connection uses (`"passthrough"`). */
  idCollision: number;
  /**
   * Elements whose ID or length the header form cannot carry: one-byte for a
   * one-byte stream without `a=extmap-allow-mixed` in `"standard"`, else
   * two-byte.
   */
  unsupportedForm: number;
  /** Generic RFC 3550 profile blocks (`"standard"`). */
  genericProfile: number;
};

/**
 * Check a header extension mode given by the application. The same
 * `TypeError` is thrown for {@link PeerConfig.rtpHeaderExtensionMode},
 * `RTCRtpSenderOptions.rtpHeaderExtensionMode` and the
 * `RTCRtpSender.rtpHeaderExtensionMode` setter.
 * @internal
 * @see tests/media/rtpSender.test.ts "rtpHeaderExtensionMode の不正値は PeerConfig・sender options・setter のどこでも同じ TypeError になり、値は変わらない"
 */
export function assertRtpHeaderExtensionMode(
  value: unknown,
): asserts value is RtpHeaderExtensionMode {
  if (!RtpHeaderExtensionModes.includes(value as RtpHeaderExtensionMode)) {
    throw createWebRtcTypeError(
      `rtpHeaderExtensionMode must be one of ${RtpHeaderExtensionModes.join(", ")}`,
    );
  }
}
