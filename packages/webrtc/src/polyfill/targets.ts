// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * Everything `installPolyfill()` can install. Each one can be turned off
 * with `installPolyfill({ polyfills: { <target>: false } })`.
 *
 * - the 17 global constructors (`RTCPeerConnection` … `RTCErrorEvent`);
 * - `mediaDevices`: `navigator.mediaDevices`;
 * - `userAgent`: `navigator.userAgent`;
 * - `window`: `window = globalThis` (or `target`) when there is none;
 * - `windowEvents`: `addEventListener` / `removeEventListener` /
 *   `dispatchEvent` on `window` (for `beforeunload` and other window events).
 */
export const PolyfillTargets = {
  RTCPeerConnection: "RTCPeerConnection",
  RTCSessionDescription: "RTCSessionDescription",
  RTCIceCandidate: "RTCIceCandidate",
  RTCDataChannel: "RTCDataChannel",
  MediaStream: "MediaStream",
  MediaStreamTrack: "MediaStreamTrack",
  RTCRtpSender: "RTCRtpSender",
  RTCRtpReceiver: "RTCRtpReceiver",
  RTCRtpTransceiver: "RTCRtpTransceiver",
  RTCIceTransport: "RTCIceTransport",
  RTCDtlsTransport: "RTCDtlsTransport",
  RTCTrackEvent: "RTCTrackEvent",
  RTCDataChannelEvent: "RTCDataChannelEvent",
  RTCPeerConnectionIceErrorEvent: "RTCPeerConnectionIceErrorEvent",
  OverconstrainedError: "OverconstrainedError",
  RTCError: "RTCError",
  RTCErrorEvent: "RTCErrorEvent",
  mediaDevices: "mediaDevices",
  userAgent: "userAgent",
  window: "window",
  windowEvents: "windowEvents",
} as const;
/** @enum */
export type PolyfillTarget =
  (typeof PolyfillTargets)[keyof typeof PolyfillTargets];

/**
 * `installPolyfill({ polyfills })`: `false` leaves that target alone (it is
 * neither installed nor restored by the uninstall function); an omitted
 * target or `true` installs it.
 */
export type PolyfillTargetOptions = Partial<Record<PolyfillTarget, boolean>>;

/** The global constructors, in the order `installPolyfill()` installs them. */
export const POLYFILL_GLOBAL_CONSTRUCTORS = [
  PolyfillTargets.RTCPeerConnection,
  PolyfillTargets.RTCSessionDescription,
  PolyfillTargets.RTCIceCandidate,
  PolyfillTargets.RTCDataChannel,
  PolyfillTargets.MediaStream,
  PolyfillTargets.MediaStreamTrack,
  PolyfillTargets.RTCRtpSender,
  PolyfillTargets.RTCRtpReceiver,
  PolyfillTargets.RTCRtpTransceiver,
  PolyfillTargets.RTCIceTransport,
  PolyfillTargets.RTCDtlsTransport,
  PolyfillTargets.RTCTrackEvent,
  PolyfillTargets.RTCDataChannelEvent,
  PolyfillTargets.RTCPeerConnectionIceErrorEvent,
  PolyfillTargets.OverconstrainedError,
  PolyfillTargets.RTCError,
  PolyfillTargets.RTCErrorEvent,
] as const;

/**
 * Validates `polyfills` before anything is installed and returns whether each
 * target is installed.
 */
export function resolvePolyfillTargets(
  polyfills: unknown,
): (target: PolyfillTarget) => boolean {
  if (polyfills === undefined) {
    return () => true;
  }
  if (
    polyfills === null ||
    typeof polyfills !== "object" ||
    Array.isArray(polyfills)
  ) {
    throw new TypeError("polyfills must be an object");
  }
  const known = new Set<string>(Object.values(PolyfillTargets));
  const disabled = new Set<string>();
  for (const [key, value] of Object.entries(polyfills)) {
    if (!known.has(key)) {
      throw new TypeError(`polyfills has an unknown target: ${key}`);
    }
    if (value === undefined) continue;
    if (typeof value !== "boolean") {
      throw new TypeError(`polyfills.${key} must be a boolean`);
    }
    if (!value) disabled.add(key);
  }
  return (target) => !disabled.has(target);
}
