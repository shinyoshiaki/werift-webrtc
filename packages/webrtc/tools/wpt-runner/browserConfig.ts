import type { RTCPeerConnectionConfig } from "../../src";
import { defaultCodecs, useH264, useVP8 } from "../../src/media/codec";

/**
 * The constructor configuration closest to a browser `RTCPeerConnection`.
 * upstream WPT assumes browser behavior, so the WPT wrapper creates every
 * `RTCPeerConnection` with it. werift's own defaults (`src`) keep their
 * convenience behavior (root `AGENTS.md` Do 5).
 *
 * - `compatibility: "standard"`: every compatibility option
 *   (`CompatibilityOptionValues`) is `"standard"`: `certificateScope` (a
 *   certificate per connection), `mLineReuse` (accepted `inactive` m-lines
 *   keep their port), `transceiverPairing` (JSEP 5.10, #816),
 *   `keyFrameRequestRouting` (RFC 4585 / RFC 5104 targets),
 *   `dtlsHandshakeValidation` (RFC-strict DTLS 1.2),
 *   `dataChannelBinaryType` (the W3C `binaryType` default `"arraybuffer"`;
 *   werift's own default is `"nodebuffer"`) and `iceGatheringCompletion`
 *   (`setLocalDescription()` resolves before any candidate, which then
 *   trickles; werift's own default `"blocking"` waits for the gathering).
 * - `iceServers: []` and `iceUseDefaultStunServer: false`: a browser has no
 *   STUN server unless one is configured (W3C: `iceServers` defaults to `[]`).
 * - `codecs.video` ({@link browserCompatibleVideoCodecs}, added by
 *   {@link withBrowserCompatibleConfig} when the test configures no video
 *   codecs; audio keeps the test's or werift's default codecs): VP8 then
 *   H264, both mandatory to implement (RFC 7742) and offered by every
 *   browser (upstream tests such as `protocol/codecs-subsequent-offer` and
 *   `protocol/additional-codecs` expect H264); werift's own default is VP8
 *   only. VP8 stays first, so a test that does not choose a codec still sends
 *   VP8. The runner's dummy video track (`tools/wpt-runner/dummyMedia.ts`)
 *   can be sent as either.
 *
 * Not covered, because werift has no browser-equivalent value:
 * `bundlePolicy` (`"balanced"` is read as `"max-compat"`).
 */
export const BROWSER_COMPATIBLE_PEER_CONFIG = {
  compatibility: "standard",
  iceServers: [],
  iceUseDefaultStunServer: false,
} as const satisfies RTCPeerConnectionConfig;

/**
 * The video codecs of the WPT configuration (see
 * {@link BROWSER_COMPATIBLE_PEER_CONFIG}), new codec objects on every call:
 * a connection assigns payload types to the codec objects it is given.
 */
export function browserCompatibleVideoCodecs() {
  return [useVP8(), useH264()];
}

/**
 * The configuration a WPT `new RTCPeerConnection(config)` is created with:
 * a key the test leaves `undefined` takes the browser-compatible value, a key
 * the test gives is kept. A non-object `config` (for a test of the
 * constructor's own conversion) is passed through unchanged.
 */
export function withBrowserCompatibleConfig(config: unknown): unknown {
  if (config != undefined && typeof config !== "object") return config;
  const given = (config ?? {}) as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...given };
  for (const [key, value] of Object.entries(BROWSER_COMPATIBLE_PEER_CONFIG)) {
    if (merged[key] === undefined) {
      merged[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  const codecs = merged.codecs as RTCPeerConnectionConfig["codecs"];
  if (!codecs?.video) {
    merged.codecs = {
      audio: defaultCodecs().audio,
      ...codecs,
      video: browserCompatibleVideoCodecs(),
    };
  }
  return merged;
}
