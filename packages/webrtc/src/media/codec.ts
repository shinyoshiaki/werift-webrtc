// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { useNACK, usePLI, useREMB } from "./extension/rtcpFeedback";
import { type RTCRtpCodec, RTCRtpCodecParameters } from "./parameters";

/**
 * Options common to the `use*` codec declarations: `PeerConfig.codecs`
 * parameters plus direction.
 *
 * - `direction`: defaults to `"all"` (both sending and receiving).
 *   `"sendonly"` / `"recvonly"` limit the codec to a transceiver that can
 *   send / receive; `"sendrecv"` is the same as both. The transceiver's own
 *   direction still applies.
 *
 * `use*` only declares negotiation and RTP packetization support. The core
 * `PeerConnection` does not encode or decode raw media: to send a declared
 * codec provide an encoder (or a built-in Player source), and to receive it
 * provide a decoder (or a built-in Recorder sink). See
 * `packages/webrtc/README.md` "Codecs (`use...`) and media sources/sinks".
 */
export type UseCodecOptions = Partial<RTCRtpCodecParameters>;

/**
 * H.264 (RFC 6184). SDP encoding name must be **`H264`** (case-sensitive for
 * Chrome-as-answerer software encode). Lowercase `h264` in a=rtpmap causes
 * Chrome to negotiate H.264 but emit zero outbound RTP packets.
 */
export const useH264 = (props: UseCodecOptions = {}) =>
  new RTCRtpCodecParameters({
    mimeType: "video/H264",
    clockRate: 90000,
    rtcpFeedback: [useNACK(), usePLI(), useREMB()],
    parameters:
      "profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1",
    ...props,
  });

/** VP8 video codec declaration (see {@link UseCodecOptions}). */
export const useVP8 = (props: UseCodecOptions = {}) =>
  new RTCRtpCodecParameters({
    mimeType: "video/VP8",
    clockRate: 90000,
    rtcpFeedback: [useNACK(), usePLI(), useREMB()],
    ...props,
  });

/** VP9 video codec declaration (see {@link UseCodecOptions}). */
export const useVP9 = (props: UseCodecOptions = {}) =>
  new RTCRtpCodecParameters({
    mimeType: "video/VP9",
    clockRate: 90000,
    rtcpFeedback: [useNACK(), usePLI(), useREMB()],
    ...props,
  });

/**
 * Standard AV1 SDP name (`video/AV1`). Prefer this for Chrome and other
 * modern browsers. See AV1 RTP payload format SDP mapping and
 * {@link UseCodecOptions}.
 */
export const useAV1 = (props: UseCodecOptions = {}) =>
  new RTCRtpCodecParameters({
    mimeType: "video/AV1",
    clockRate: 90000,
    rtcpFeedback: [useNACK(), usePLI(), useREMB()],
    ...props,
  });

/**
 * Legacy experimental name (`video/AV1X`). Kept for backward compatibility
 * with older peers; prefer {@link useAV1} for new code (see
 * {@link UseCodecOptions}).
 */
export const useAV1X = (props: UseCodecOptions = {}) =>
  new RTCRtpCodecParameters({
    mimeType: "video/AV1X",
    clockRate: 90000,
    rtcpFeedback: [useNACK(), usePLI(), useREMB()],
    ...props,
  });

/** Opus audio codec declaration (see {@link UseCodecOptions}). */
export const useOPUS = (props: UseCodecOptions = {}) =>
  new RTCRtpCodecParameters({
    mimeType: "audio/OPUS",
    clockRate: 48000,
    channels: 2,
    ...props,
  });

/** PCMU audio codec declaration (see {@link UseCodecOptions}). */
export const usePCMU = (props: UseCodecOptions = {}) =>
  new RTCRtpCodecParameters({
    mimeType: "audio/PCMU",
    clockRate: 8000,
    channels: 1,
    payloadType: 0,
    ...props,
  });

/**
 * RFC 3551 static PT 8 / 8000 Hz. Not added to supportedCodecs (negotiation
 * optional). See {@link UseCodecOptions}.
 */
export const usePCMA = (props: UseCodecOptions = {}) =>
  new RTCRtpCodecParameters({
    mimeType: "audio/PCMA",
    clockRate: 8000,
    channels: 1,
    payloadType: 8,
    ...props,
  });

/**
 * RFC 3551 static PT 9 / RTP clock 8000 Hz (codec samples at 16 kHz). See
 * {@link UseCodecOptions}.
 */
export const useG722 = (props: UseCodecOptions = {}) =>
  new RTCRtpCodecParameters({
    mimeType: "audio/G722",
    clockRate: 8000,
    channels: 1,
    payloadType: 9,
    ...props,
  });

export function defaultCodecs() {
  return {
    audio: [useOPUS(), usePCMU()],
    // Default remains VP8 for negotiation stability; AV1/VP9/H264 are opt-in
    // via useAV1() / PeerConnection codecs config (see supportedCodecs).
    video: [useVP8()],
  };
}

/**
 * A new {@link RTCRtpCodecParameters} with the same values. A W3C
 * `RTCRtpCodec` dictionary (no `rtcpFeedback`, `sdpFmtpLine` instead of
 * `parameters`, as a browser application passes to `setCodecPreferences()`)
 * is converted: no RTCP feedback, `sdpFmtpLine` as `parameters`.
 */
export function cloneCodecParameters(
  codec: RTCRtpCodecParameters | RTCRtpCodec,
) {
  const werift = codec as Partial<RTCRtpCodecParameters>;
  // Read through RTCRtpCodec, not Partial<RTCRtpCodec>: scriptc --lib cannot
  // read a property of a Partial<…> value (SC1090), which breaks the Sans-I/O
  // build of this file.
  const parameters = werift.parameters ?? (codec as RTCRtpCodec).sdpFmtpLine;
  return new RTCRtpCodecParameters({
    mimeType: codec.mimeType,
    clockRate: codec.clockRate,
    ...(codec.channels != undefined ? { channels: codec.channels } : {}),
    ...(werift.payloadType != undefined
      ? { payloadType: werift.payloadType }
      : {}),
    rtcpFeedback: (werift.rtcpFeedback ?? []).map((feedback) => ({
      ...feedback,
    })),
    ...(parameters != undefined ? { parameters } : {}),
    ...(werift.direction != undefined ? { direction: werift.direction } : {}),
  });
}

export const supportedCodecs = [
  useAV1(),
  useAV1X(),
  useVP9(),
  useVP8(),
  useH264(),
  useOPUS(),
  usePCMU(),
].map((codec) => codec.mimeType);

export const supportedVideoCodecs = supportedCodecs.filter((codec) =>
  codec.toLowerCase().startsWith("video/"),
);

export const supportedAudioCodecs = supportedCodecs.filter((codec) =>
  codec.toLowerCase().startsWith("audio/"),
);
