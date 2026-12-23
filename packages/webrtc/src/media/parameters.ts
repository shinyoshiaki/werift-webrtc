// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { MediaDirection } from "./rtpTransceiver";

export interface RTCRtpParameters {
  codecs: RTCRtpCodecParameters[];
  headerExtensions: RTCRtpHeaderExtensionParameters[];
  muxId?: string;
  rtpStreamId?: string;
  repairedRtpStreamId?: string;
  rtcp?: RTCRtcpParameters;
}

export type RTCPFB = { type: string; parameter?: string };

export class RTCRtpCodecParameters {
  /**
   * When specifying a codec with a fixed payloadType such as PCMU,
   * it is necessary to set the correct PayloadType in RTCRtpCodecParameters in advance.
   */
  payloadType!: number;
  mimeType!: string;
  clockRate!: number;
  channels?: number;
  rtcpFeedback: RTCPFB[] = [];
  parameters?: string;
  /**
   * Directions this codec may be used in when configured on a
   * `PeerConnection` (`PeerConfig.codecs`): `"all"` (default) for both
   * sending and receiving, `"sendrecv"` the same, `"sendonly"` only on a
   * transceiver that can send, `"recvonly"` only on a transceiver that can
   * receive, and `"inactive"` for neither. The transceiver's own direction
   * still applies.
   */
  direction: MediaDirection | "all" = "all";

  constructor(
    props: Pick<RTCRtpCodecParameters, "mimeType" | "clockRate"> &
      Partial<RTCRtpCodecParameters>,
  ) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("payloadType")) this.payloadType = props.payloadType!;
    if (keys.includes("mimeType")) this.mimeType = props.mimeType!;
    if (keys.includes("clockRate")) this.clockRate = props.clockRate!;
    if (keys.includes("channels")) this.channels = props.channels!;
    if (keys.includes("rtcpFeedback")) this.rtcpFeedback = props.rtcpFeedback!;
    if (keys.includes("parameters")) this.parameters = props.parameters!;
    if (keys.includes("direction")) this.direction = props.direction!;
  }

  get name() {
    return this.mimeType.split("/")[1];
  }

  get contentType() {
    return this.mimeType.split("/")[0];
  }

  get str() {
    let s = `${this.name}/${this.clockRate}`;
    if (this.channels === 2) s += "/2";
    return s;
  }
}

/**
 * W3C webrtc-pc `RTCRtpCodec` dictionary, the form a browser application
 * passes to `setCodecPreferences()` (for example an entry of
 * `RTCRtpSender.getCapabilities()` in a browser): no payload type and no
 * RTCP feedback.
 */
export interface RTCRtpCodec {
  /** `type/subtype`, for example `video/VP8`. */
  mimeType: string;
  clockRate: number;
  /** Audio channels, when the codec has them. */
  channels?: number;
  /** The `a=fmtp` parameters, without `a=fmtp:<pt> `. */
  sdpFmtpLine?: string;
}

/**
 * W3C webrtc-pc `RTCRtpCodecParameters` dictionary, an entry of
 * `RTCRtpSender.getParameters().codecs`. werift's
 * {@link RTCRtpCodecParameters} class is its internal codec form; this is
 * the plain dictionary it returns to applications.
 */
export interface RTCRtpCodecDictionary extends RTCRtpCodec {
  payloadType: number;
}

export class RTCRtpHeaderExtensionParameters {
  id!: number;
  uri!: string;

  constructor(
    props: Partial<RTCRtpHeaderExtensionParameters> &
      Pick<RTCRtpHeaderExtensionParameters, "uri">,
  ) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("id")) this.id = props.id!;
    if (keys.includes("uri")) this.uri = props.uri!;
  }
}

export class RTCRtcpParameters {
  cname?: string;
  mux = false;
  ssrc?: number;

  constructor(props: Partial<RTCRtcpParameters> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("cname")) this.cname = props.cname!;
    if (keys.includes("mux")) this.mux = props.mux!;
    if (keys.includes("ssrc")) this.ssrc = props.ssrc!;
  }
}

export class RTCRtcpFeedback {
  type!: string;
  parameter?: string;

  constructor(props: Partial<RTCRtcpFeedback> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("type")) this.type = props.type!;
    if (keys.includes("parameter")) this.parameter = props.parameter!;
  }
}
export class RTCRtpRtxParameters {
  ssrc!: number;

  constructor(props: Partial<RTCRtpRtxParameters> = {}) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("ssrc")) this.ssrc = props.ssrc!;
  }
}

export class RTCRtpCodingParameters {
  ssrc!: number;
  payloadType!: number;
  rtx?: RTCRtpRtxParameters;

  constructor(
    props: Partial<RTCRtpCodingParameters> &
      Pick<RTCRtpCodingParameters, "ssrc" | "payloadType">,
  ) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("ssrc")) this.ssrc = props.ssrc!;
    if (keys.includes("payloadType")) this.payloadType = props.payloadType!;
    if (keys.includes("rtx")) this.rtx = props.rtx!;
  }
}

export interface RTCRtpReceiveParameters extends RTCRtpParameters {
  encodings: RTCRtpCodingParameters[];
  /**
   * `a=ssrc-group:FID` pairs of an m-line the remote sends by RID: they route
   * the RTX SSRC only, tracks come from the RIDs
   * (tests/media/firefoxSimulcastSsrc.test.ts "Firefox の offer を受けても、トラックは RID ごとの 1 本だけで、両レイヤーの RTX は RID のトラックへ復元される").
   * @internal
   */
  ridRtxPairs?: { ssrc: number; rtxSsrc: number }[];
}

export type RTCRtpSendParameters = RTCRtpParameters;

export class RTCRtpSimulcastParameters {
  rid!: string;
  direction!: "send" | "recv";
  /**
   * `a=rid` restrictions after the direction, RFC 8851
   * (tests/sdp.test.ts "a=rid の方向と制約を分けて読み、書き戻すと元の行になる").
   */
  restrictions?: string;
  constructor(
    props: Pick<
      RTCRtpSimulcastParameters,
      "rid" | "direction" | "restrictions"
    >,
  ) {
    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("rid")) this.rid = props.rid!;
    if (keys.includes("direction")) this.direction = props.direction!;
    if (keys.includes("restrictions")) this.restrictions = props.restrictions;
  }
}
