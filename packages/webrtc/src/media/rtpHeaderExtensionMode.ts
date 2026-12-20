/**
 * How an {@link RTCRtpSender} treats the header extensions of a packet given
 * to `sendRtp()` (a forwarded packet). See {@link PeerConfig.rtpHeaderExtensionMode}.
 * - `"standard"` (default): every packet carries the negotiated extensions
 *   werift writes (MID / RID / TWCC / abs-send-time) in one RFC 8285 form
 *   per stream unless `a=extmap-allow-mixed` was negotiated. Forwarded
 *   elements that do not fit that form, and a generic RFC 3550 profile block,
 *   are dropped.
 * - `"forward"`: keeps the forwarded data. A generic RFC 3550 profile block
 *   is sent unchanged, without werift's extensions on that packet; an RFC
 *   8285 element that does not fit one-byte switches its packet to
 *   two-byte, also without `a=extmap-allow-mixed`.
 */
export type RtpHeaderExtensionMode = "standard" | "forward";
export const RtpHeaderExtensionModes: readonly RtpHeaderExtensionMode[] = [
  "standard",
  "forward",
];
