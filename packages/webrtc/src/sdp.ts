import { randomBytes } from "crypto";
import { isIPv4 } from "net";

import {
  DTLS_ROLE_SETUP,
  DTLS_SETUP_ROLE,
  FMTP_INT_PARAMETERS,
  SSRC_INFO_ATTRS,
} from "./const";
import { createWebRtcDomException, createWebRtcTypeError } from "./errors";
import { divide } from "./helper";
import { Candidate } from "./imports/ice";
import {
  RTCRtcpFeedback,
  RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
  type RTCRtpParameters,
  RTCRtpSimulcastParameters,
} from "./media/parameters";
import type { MediaDirection } from "./media/rtpTransceiver";
import {
  type DtlsRole,
  RTCDtlsFingerprint,
  RTCDtlsParameters,
} from "./transport/dtls";
import {
  candidateFromIce,
  type IceCandidate,
  RTCIceParameters,
} from "./transport/ice";
import { RTCSctpCapabilities } from "./transport/sctp";
import type { Kind } from "./types/domain";
import { toDOMString, toEnum } from "./webidl";

/**
 * Tokens of an `a=ice-options` value (RFC 8839 §5.6: space-separated
 * ice-option-tags, e.g. `trickle ice2`).
 */
export function parseIceOptions(value: string | undefined): string[] {
  return (value ?? "").split(/\s+/).filter((token) => token.length > 0);
}

/**
 * Every `a=ice-options` token of `description`, session level and each
 * m-line (an m-line inherits the session value when it has none).
 */
export function descriptionIceOptions(description: SessionDescription) {
  return [
    description.iceOptions,
    ...description.media.map((media) => media.iceOptions),
  ].flatMap(parseIceOptions);
}

/**
 * Bounds {@link SessionDescription.parse} enforces on every description it
 * reads: remote offers / answers, and local ones passed to
 * `setLocalDescription()` (also a munged SDP). A description outside them
 * makes `parse()` throw an `OperationError` `DOMException` naming the limit, so
 * `setRemoteDescription()` / `setLocalDescription()` reject and the
 * negotiation stays where it was.
 *
 * Without them one offer of a few hundred KiB (N `a=rtpmap` lines with the
 * same payload type and N `a=rtcp-fb:*` lines) made the parser build N²
 * feedback objects synchronously until the process aborted out of heap
 * (security audit 2026-12, SEC-05), and session-level `a=fingerprint` lines
 * copied into every m-line did the same with session fingerprints × m-lines.
 *
 * The rules follow RFC 8866 / RFC 3550 / RFC 5761 and libwebrtc's SDP parser
 * (`api/webrtc_sdp.cc`, `pc/sdp_offer_answer.cc`):
 *
 * - Payload types are 7 bit (RFC 8866 §6.6, RFC 3550 §5.1): on an RTP `m=`
 *   line, every format of the fmt list and the payload type of every
 *   `a=rtpmap`, `a=fmtp` and `a=rtcp-fb` (other than `*`) must be an integer
 *   in 0–127, or the description is rejected (libwebrtc
 *   `GetPayloadTypeFromString`). An m-line therefore has at most 128 codecs.
 * - On an m-line with `a=rtcp-mux` (not rejected with port 0), a codec with a
 *   payload type in 64–95 is rejected: those values collide with RTCP packet
 *   types (RFC 5761 §4 "MUST NOT be used", libwebrtc `ValidatePayloadTypes`).
 * - An `a=rtpmap` whose payload type is not in the fmt list of its `m=` line
 *   is ignored (libwebrtc `ParseRtpmapAttribute`).
 * - RFC 8866 §6.6 allows one `a=rtpmap` per format. A repeated one is handled
 *   as libwebrtc does: an encoding name that differs (ASCII case-insensitive),
 *   or on video a clock rate that differs, is rejected; otherwise the later
 *   line updates the codec (clock rate and channels on audio).
 * - An `a=fmtp` / `a=rtcp-fb` naming a payload type that has no `a=rtpmap`
 *   rejects the description (libwebrtc: "Failed to parse codecs correctly"),
 *   except a static audio payload type (0–18, RFC 3551 §6) listed in the fmt
 *   list: libwebrtc creates that codec from the static table, werift has no
 *   codec for it, so the line is ignored.
 * - `a=rtcp-fb` entries repeating a (type, parameter) the codec already has,
 *   compared ASCII case-insensitively, are dropped and the first spelling is
 *   kept (`a=rtcp-fb:*` and `a=rtcp-fb:<pt>` alike), as libwebrtc's
 *   `FeedbackParams::Add` does. Distinct entries are all kept.
 * - `a=fingerprint` lines past {@link SDP_PARSE_LIMITS.maxFingerprints} at the
 *   session level or in one m-line are rejected.
 *
 * The numeric limits in this object are werift's own: neither RFC 8866 nor
 * libwebrtc bounds the SDP size, the number of `a=rtcp-fb` entries or the
 * number of `a=fingerprint` lines. Each is set well above what browsers and
 * RFC-conformant peers send.
 *
 * Scope: these limits bound what the attributes above make the parser
 * allocate per line of SDP. They do not bound the number of m-lines, nor the
 * time of the BUNDLE lookup an m-line without ICE credentials makes over the
 * earlier m-lines; those (an SDP with many m-lines blocking the event loop)
 * are handled separately (security audit 2026-12, SEC-06).
 */
export const SDP_PARSE_LIMITS = {
  /**
   * UTF-8 bytes of the whole SDP, checked before parsing. Neither RFC 8866
   * nor libwebrtc sets a limit; a Chrome video m-line with every codec is
   * about 4 KiB, so this leaves room for offers of several hundred
   * transceivers (large SFUs) while bounding the input every other limit is
   * measured against.
   */
  maxSdpBytes: 4 * 1024 * 1024,
  /**
   * Distinct `a=rtcp-fb` entries of the whole description (every codec of
   * every m-line); a description over it is rejected. RFC 4585 and libwebrtc
   * set no limit and keep every distinct entry, so werift bounds only the
   * total: a Chrome video m-line has about 100, so this allows more than
   * 2000 such m-lines, and caps what `a=rtcp-fb:*` lines (each applied to up
   * to 128 codecs) repeated over many m-lines can allocate (about 20 MB of
   * feedback objects).
   */
  maxRtcpFeedbackPerDescription: 262144,
  /**
   * `a=fingerprint` lines at the session level, and in each m-line; a
   * description over it is rejected. Browsers send one. RFC 8122 §5.1 allows
   * several (one per hash function for each certificate the endpoint may
   * use) without an upper bound; libwebrtc keeps only one (a second one at
   * the session level is a parse error, in an m-line the last wins). werift
   * keeps all of them up to this bound. Every m-line copies the
   * session-level fingerprints, so without it session fingerprints × m-lines
   * (about 240 KiB of SDP for 8000 × 8000) filled the heap.
   */
  maxFingerprints: 16,
} as const;

/**
 * Highest static audio payload type libwebrtc creates a codec for without
 * an `a=rtpmap` (`kStaticPayloadAudioCodecs`, RFC 3551 §6: 0 PCMU … 18 G729).
 */
const MAX_STATIC_AUDIO_PAYLOAD_TYPE = 18;

function sdpLimitError(message: string) {
  return createWebRtcDomException("OperationError", message);
}

/** Throws when one more `a=fingerprint` would pass the limit of its level. */
function checkFingerprintCount(count: number) {
  if (count >= SDP_PARSE_LIMITS.maxFingerprints) {
    throw sdpLimitError(
      `SDP exceeds SDP_PARSE_LIMITS.maxFingerprints (${SDP_PARSE_LIMITS.maxFingerprints} a=fingerprint lines at the session level or in one m-line)`,
    );
  }
}

export class SessionDescription {
  version = 0;
  origin?: string;
  name = "-";
  time = "0 0";
  host?: string;
  group: GroupDescription[] = [];
  extMapAllowMixed = true;
  msidSemantic: GroupDescription[] = [];
  media: MediaDescription[] = [];
  type!: "offer" | "answer" | "pranswer";
  dtlsRole!: DtlsRole;
  iceOptions!: string;
  iceLite!: boolean;
  icePassword!: string;
  iceUsernameFragment!: string;
  dtlsFingerprints: RTCDtlsFingerprint[] = [];
  private cachedJson?: RTCSessionDescription;

  /**
   * Parse an SDP. Throws an `OperationError` `DOMException` when the
   * description is outside {@link SDP_PARSE_LIMITS}.
   */
  static parse(sdp: string) {
    if (
      sdp.length > SDP_PARSE_LIMITS.maxSdpBytes ||
      Buffer.byteLength(sdp, "utf8") > SDP_PARSE_LIMITS.maxSdpBytes
    ) {
      throw sdpLimitError(
        `SDP exceeds SDP_PARSE_LIMITS.maxSdpBytes (${SDP_PARSE_LIMITS.maxSdpBytes} bytes)`,
      );
    }
    const [sessionLines, mediaGroups] = groupLines(sdp);
    // a=rtcp-fb entries kept in the whole description
    // (SDP_PARSE_LIMITS.maxRtcpFeedbackPerDescription)
    let feedbackCount = 0;

    const session = new SessionDescription();
    sessionLines.forEach((line) => {
      if (line.startsWith("v=")) {
        session.version = Number.parseInt(line.slice(2), 10);
      } else if (line.startsWith("o=")) {
        session.origin = line.slice(2);
      } else if (line.startsWith("s=")) {
        session.name = line.slice(2);
      } else if (line.startsWith("c=")) {
        session.host = ipAddressFromSdp(line.slice(2));
      } else if (line.startsWith("t=")) {
        session.time = line.slice(2);
      } else if (line.startsWith("a=")) {
        const [attr, value] = parseAttr(line);
        switch (attr) {
          case "fingerprint":
            {
              const [algorithm, fingerprint] = value?.split(" ") || [];
              checkFingerprintCount(session.dtlsFingerprints.length);
              session.dtlsFingerprints.push(
                new RTCDtlsFingerprint(algorithm, fingerprint),
              );
            }
            break;
          case "ice-lite":
            session.iceLite = true;
            break;
          case "ice-options":
            session.iceOptions = value;
            break;
          case "ice-pwd":
            session.icePassword = value;
            break;
          case "ice-ufrag":
            session.iceUsernameFragment = value;
            break;
          case "group":
            parseGroup(session.group, value);
            break;
          case "msid-semantic":
            parseGroup(session.msidSemantic, value);
            break;
          case "setup":
            session.dtlsRole = DTLS_SETUP_ROLE[value];
            break;
          case "extmap-allow-mixed":
            session.extMapAllowMixed = true;
            break;
        }
      }
    });

    const bundle = session.group.find((g) => g.semantic === "BUNDLE");

    mediaGroups.forEach((mediaLines) => {
      const target = mediaLines[0];
      const m = target.match(/^m=([^ ]+) ([0-9]+) ([A-Z/]+) (.+)/);
      if (!m) {
        throw new Error("m line not found");
      }

      const kind = m[1] as Kind;
      const fmt = m[4].split(" ");
      const isRtpMedia = ["audio", "video"].includes(kind);
      // an RTP fmt list holds 7-bit payload types (libwebrtc rejects others)
      if (isRtpMedia && m[3].includes("RTP/")) {
        for (const format of fmt) {
          if (parseRtpPayloadType(format) === undefined) {
            throw sdpLimitError(
              `Invalid m=${kind} format ${JSON.stringify(format.slice(0, 16))} (must be an integer in 0-127)`,
            );
          }
        }
      }
      // todo fix
      const fmtInt = isRtpMedia ? fmt.map((v) => Number(v)) : undefined;

      const currentMedia = new MediaDescription(
        kind,
        Number.parseInt(m[2]),
        m[3],
        fmtInt || fmt,
      );
      currentMedia.dtlsParams = new RTCDtlsParameters(
        [...session.dtlsFingerprints],
        session.dtlsRole,
      );

      currentMedia.iceParams = new RTCIceParameters({
        iceLite: session.iceLite,
        usernameFragment: session.iceUsernameFragment,
        password: session.icePassword,
      });

      currentMedia.iceOptions = session.iceOptions;
      session.media.push(currentMedia);

      // a=fingerprint lines of this m-line (SDP_PARSE_LIMITS.maxFingerprints)
      let mediaFingerprintCount = 0;
      // a=ssrc id -> its SsrcDescription on this m-line
      const ssrcById = new Map<number, SsrcDescription>();
      // payload type -> codec of this m-line
      const codecByPayloadType = new Map<number, RTCRtpCodecParameters>();

      mediaLines.slice(1).forEach((line) => {
        if (line.startsWith("c=")) {
          currentMedia.host = ipAddressFromSdp(line.slice(2));
        } else if (line.startsWith("a=")) {
          const [attr, value] = parseAttr(line);

          switch (attr) {
            case "candidate":
              if (!value) throw new Error();
              currentMedia.iceCandidates.push(candidateFromSdp(value));
              break;
            case "end-of-candidates":
              currentMedia.iceCandidatesComplete = true;
              break;
            case "bundle-only":
              currentMedia.bundleOnly = true;
              break;
            case "extmap":
              {
                // eslint-disable-next-line prefer-const
                let [extId, extUri] = value.split(" ");
                if (extId.includes("/")) {
                  [extId] = extId.split("/");
                }
                currentMedia.rtp.headerExtensions.push(
                  new RTCRtpHeaderExtensionParameters({
                    id: Number.parseInt(extId),
                    uri: extUri,
                  }),
                );
              }
              break;
            case "fingerprint":
              {
                if (!value) throw new Error();
                const [algorithm, fingerprint] = value.split(" ");
                checkFingerprintCount(mediaFingerprintCount++);
                currentMedia.dtlsParams?.fingerprints.push(
                  new RTCDtlsFingerprint(algorithm, fingerprint),
                );
              }
              break;
            case "ice-options":
              currentMedia.iceOptions = value;
              break;
            case "ice-pwd":
              currentMedia.iceParams!.password = value;
              break;
            case "ice-ufrag":
              currentMedia.iceParams!.usernameFragment = value;
              break;
            case "ice-lite":
              currentMedia.iceParams!.iceLite = true;
              break;
            case "max-message-size":
              currentMedia.sctpCapabilities = new RTCSctpCapabilities(
                Number.parseInt(value, 10),
              );
              break;
            case "mid":
              currentMedia.rtp.muxId = value;
              break;
            case "msid":
              currentMedia.msids.push(value);
              break;
            case "rtcp":
              {
                const { port, host, addrType } = rtcpAttributeFromSdp(value);
                currentMedia.rtcpPort = port;
                currentMedia.rtcpHost = host;
                currentMedia.rtcpAddrType = addrType;
              }
              break;
            case "rtcp-mux":
              currentMedia.rtcpMux = true;
              break;
            case "setup":
              currentMedia.dtlsParams!.role = DTLS_SETUP_ROLE[value];
              break;
            case "recvonly":
            case "sendonly":
            case "sendrecv":
            case "inactive":
              currentMedia.direction = attr;
              break;
            case "rtpmap":
              {
                const [formatId, formatDesc] = divide(value ?? "", " ");
                const payloadType = parseRtpPayloadType(formatId);
                if (payloadType === undefined) {
                  throw sdpLimitError(
                    `Invalid a=rtpmap payload type ${JSON.stringify(formatId?.slice(0, 16))} (must be an integer in 0-127)`,
                  );
                }
                // an rtpmap for a format the m= line does not list describes
                // nothing: ignored, as libwebrtc does
                if (fmtInt && !fmtInt.includes(payloadType)) break;
                const [type, clock, channel] = (formatDesc ?? "").split("/");
                let channels: number | undefined;
                if (currentMedia.kind === "audio") {
                  channels = channel ? Number.parseInt(channel) : 1;
                }
                const clockRate = Number.parseInt(clock);
                const mimeType = currentMedia.kind + "/" + type;
                const previous = codecByPayloadType.get(payloadType);
                if (previous) {
                  // RFC 8866 §6.6: one rtpmap per format. As libwebrtc: a
                  // different encoding name (or video clock rate) is
                  // rejected, otherwise the later line updates the codec.
                  if (
                    previous.mimeType.toLowerCase() !==
                      mimeType.toLowerCase() ||
                    (currentMedia.kind === "video" &&
                      previous.clockRate !== clockRate)
                  ) {
                    throw sdpLimitError(
                      `Duplicate a=rtpmap for payload type ${payloadType} with a conflicting encoding name or clock rate`,
                    );
                  }
                  previous.mimeType = mimeType;
                  previous.clockRate = clockRate;
                  previous.channels = channels;
                  break;
                }
                const codec = new RTCRtpCodecParameters({
                  mimeType,
                  channels,
                  clockRate,
                  payloadType,
                });
                codecByPayloadType.set(payloadType, codec);
                currentMedia.rtp.codecs.push(codec);
              }
              break;
            case "sctpmap":
              {
                if (!value) throw new Error();
                const [formatId, formatDesc] = divide(value, " ");
                currentMedia.sctpMap[Number.parseInt(formatId)] = formatDesc;
                currentMedia.sctpPort = Number.parseInt(formatId);
              }
              break;
            case "sctp-port":
              if (!value) throw new Error();
              currentMedia.sctpPort = Number.parseInt(value);
              break;
            case "ssrc":
              {
                const [ssrcStr, ssrcDesc] = divide(value, " ");
                const ssrc = Number.parseInt(ssrcStr);
                const [ssrcAttr, ssrcValue] = divide(ssrcDesc, ":");
                let ssrcInfo = ssrcById.get(ssrc);
                if (!ssrcInfo) {
                  ssrcInfo = new SsrcDescription({ ssrc });
                  ssrcById.set(ssrc, ssrcInfo);
                  currentMedia.ssrc.push(ssrcInfo);
                }
                if (SSRC_INFO_ATTRS.includes(ssrcAttr)) {
                  ssrcInfo[ssrcAttr] = ssrcValue;
                }
              }
              break;
            case "ssrc-group":
              parseGroup(currentMedia.ssrcGroup, value);
              break;
            case "rid":
              {
                const [rid, rest] = divide(value, " ");
                // (tests/sdp.test.ts "a=rid の方向と制約を分けて読み、書き戻すと元の行になる")
                const [direction, ...restrictions] = (rest ?? "").split(" ");

                currentMedia.simulcastParameters.push(
                  new RTCRtpSimulcastParameters({
                    rid,
                    direction: direction as any,
                    ...(restrictions.length
                      ? { restrictions: restrictions.join(" ") }
                      : {}),
                  }),
                );
              }
              break;
          }
        }
      });

      if (
        !currentMedia.iceParams.usernameFragment ||
        !currentMedia.iceParams.password
      ) {
        if (
          currentMedia.rtp.muxId &&
          bundle &&
          bundle.items.includes(currentMedia.rtp.muxId)
        ) {
          // An m-line without ICE credentials (a bundle-only one may omit
          // them, RFC 8843 §6) takes those of an earlier member of its
          // BUNDLE group, looked up by MID in group order.
          for (const mid of bundle.items) {
            const check = session.media.find(
              (media) => media !== currentMedia && media.rtp.muxId === mid,
            );
            if (
              check?.iceParams?.usernameFragment &&
              check.iceParams.password
            ) {
              currentMedia.iceParams = {
                ...check.iceParams,
              };
              break;
            }
          }
        }
      }

      if (!currentMedia.dtlsParams.role) {
        currentMedia.dtlsParams = undefined;
      }

      // RFC 5761 §4: under rtcp-mux, payload types 64-95 "MUST NOT be used"
      // (they collide with RTCP packet types); libwebrtc's
      // ValidatePayloadTypes rejects them on an m-line that is not rejected
      if (currentMedia.rtcpMux && currentMedia.port !== 0) {
        for (const codec of currentMedia.rtp.codecs) {
          if (codec.payloadType >= 64 && codec.payloadType <= 95) {
            throw sdpLimitError(
              `Invalid payload type ${codec.payloadType} for ${codec.mimeType} on an m-line with a=rtcp-mux (64-95 collide with RTCP packet types, RFC 5761)`,
            );
          }
        }
      }

      /**
       * The codec an `a=fmtp` / `a=rtcp-fb` names. A payload type outside
       * 0-127, or one without `a=rtpmap`, rejects the description as in
       * libwebrtc; a static audio payload type of the fmt list (libwebrtc's
       * codec from the static table, which werift does not model) is ignored.
       */
      const codecForAttribute = (
        attr: string,
        formatId: string | undefined,
      ) => {
        const payloadType = parseRtpPayloadType(formatId);
        if (payloadType === undefined) {
          throw sdpLimitError(
            `Invalid a=${attr} payload type ${JSON.stringify(formatId?.slice(0, 16))} (must be an integer in 0-127)`,
          );
        }
        const codec = codecByPayloadType.get(payloadType);
        if (codec) return codec;
        if (
          currentMedia.kind === "audio" &&
          payloadType <= MAX_STATIC_AUDIO_PAYLOAD_TYPE &&
          fmtInt?.includes(payloadType)
        ) {
          return undefined;
        }
        throw sdpLimitError(
          `a=${attr} for payload type ${payloadType} without a=rtpmap`,
        );
      };

      // (type, parameter) pairs each codec already has, keyed by
      // `${payloadType} ${type} ${parameter}` (a=rtcp-fb deduplication)
      const feedbackKeys = new Set<string>();
      // a=rtcp-fb:* (type, parameter) pairs already applied to every codec
      const wildcardKeys = new Set<string>();
      const addFeedback = (
        codec: RTCRtpCodecParameters,
        type: string,
        parameter: string | undefined,
      ) => {
        // ASCII case-insensitive, as libwebrtc's FeedbackParam::operator==
        // (`nack PLI` repeats `nack pli`); the first spelling is kept
        const key =
          `${codec.payloadType} ${type} ${parameter ?? ""}`.toLowerCase();
        if (feedbackKeys.has(key)) return;
        if (feedbackCount >= SDP_PARSE_LIMITS.maxRtcpFeedbackPerDescription) {
          throw sdpLimitError(
            `SDP exceeds SDP_PARSE_LIMITS.maxRtcpFeedbackPerDescription (${SDP_PARSE_LIMITS.maxRtcpFeedbackPerDescription} a=rtcp-fb entries)`,
          );
        }
        feedbackKeys.add(key);
        feedbackCount++;
        codec.rtcpFeedback.push(new RTCRtcpFeedback({ type, parameter }));
      };

      if (!isRtpMedia) return;
      mediaLines.slice(1).forEach((line) => {
        if (line.startsWith("a=")) {
          const [attr, value] = parseAttr(line);
          if (attr === "fmtp") {
            const [formatId, formatDesc] = divide(value ?? "", " ");
            const codec = codecForAttribute(attr, formatId);
            if (codec) codec.parameters = formatDesc;
          } else if (attr === "rtcp-fb") {
            // rtcp-fb-pt SP rtcp-fb-val (RFC 4585 §4.2); the parameter is the
            // rest of the line
            const [payloadType, feedbackType, ...rest] = (value ?? "").split(
              " ",
            );
            if (!feedbackType) {
              throw sdpLimitError(
                `a=rtcp-fb without a feedback type: ${JSON.stringify(line.slice(0, 32))}`,
              );
            }
            const feedbackParam = rest.length ? rest.join(" ") : undefined;
            if (payloadType === "*") {
              // a repeated wildcard adds nothing: skip it without touching
              // every codec (at most 128 per m-line)
              const key =
                `${feedbackType} ${feedbackParam ?? ""}`.toLowerCase();
              if (wildcardKeys.has(key)) return;
              wildcardKeys.add(key);
              for (const codec of currentMedia.rtp.codecs) {
                addFeedback(codec, feedbackType, feedbackParam);
              }
            } else {
              const codec = codecForAttribute(attr, payloadType);
              if (codec) addFeedback(codec, feedbackType, feedbackParam);
            }
          }
        }
      });
    });

    return session;
  }

  webrtcTrackId(media: MediaDescription) {
    if (media.msid?.includes(" ")) {
      const bits = media.msid.split(" ");
      for (const group of this.msidSemantic) {
        if (
          group.semantic === "WMS" &&
          (group.items.includes(bits[0]) || group.items.includes("*"))
        ) {
          return bits[1];
        }
      }
    }
    return;
  }

  get string() {
    const lines = [`v=${this.version}`, `o=${this.origin}`, `s=${this.name}`];
    if (this.host) {
      lines.push(`c=${ipAddressToSdp(this.host)}`);
    }
    lines.push(`t=${this.time}`);
    this.group.forEach((group) => lines.push(`a=group:${group.str}`));
    if (this.extMapAllowMixed) {
      lines.push(`a=extmap-allow-mixed`);
    }
    this.msidSemantic.forEach((group) =>
      lines.push(`a=msid-semantic:${group.str}`),
    );
    const media = this.media.map((m) => m.toString()).join("");
    const sdp = lines.join("\r\n") + "\r\n" + media;
    return sdp;
  }

  toJSON() {
    const sdp = this.string;
    if (
      !this.cachedJson ||
      this.cachedJson.sdp !== sdp ||
      this.cachedJson.type !== this.type
    ) {
      this.cachedJson = new RTCSessionDescription(sdp, this.type);
    }
    return this.cachedJson;
  }

  toSdp() {
    return {
      type: this.type,
      sdp: this.string,
    };
  }
}

export class MediaDescription {
  public kind: Kind;
  public port: number;
  public profile: string;
  public fmt: string[] | number[];

  // rtp
  host?: string;
  direction?: MediaDirection;
  msids: string[] = [];

  // rtcp
  /**
   * `a=rtcp` の RTCP port (RFC 3605)。`undefined` のときは `a=rtcp` を出力しない。
   */
  rtcpPort?: number;
  /**
   * `a=rtcp` の connection-address (RFC 3605)。
   * `a=rtcp:<port>` のようにアドレスが省略された場合は `undefined` のまま保持し、
   * 有効な RTCP アドレスは media-level の `c=` (`host`)、それもなければ
   * session-level の `c=` を継承する (`rtcpHost ?? media.host ?? session.host`)。
   */
  rtcpHost?: string;
  /**
   * `a=rtcp` の addrtype。パースした値を保持して再出力に使う (ホスト名の
   * `IN IP4 host.example.com` が `IP6` に変わらない)。未設定なら `rtcpHost` から推定する。
   */
  rtcpAddrType?: "IP4" | "IP6";
  /**
   * `a=rtcp-mux` (RFC 5761)。`a=rtcp` の有無とは独立して入出力する。
   */
  rtcpMux = false;

  // ssrc
  ssrc: SsrcDescription[] = [];
  ssrcGroup: GroupDescription[] = [];

  // formats
  rtp: RTCRtpParameters = { codecs: [], headerExtensions: [] };

  // sctp
  sctpCapabilities?: RTCSctpCapabilities;
  sctpMap: { [key: number]: string } = {};
  sctpPort?: number;

  // DTLS
  dtlsParams?: RTCDtlsParameters;

  // ICE
  iceParams?: RTCIceParameters;
  iceCandidates: IceCandidate[] = [];
  iceCandidatesComplete = false;
  iceOptions?: string;

  /**
   * `a=bundle-only` (RFC 8843 §6): the offerer writes the m-line with port 0
   * so that an answerer without BUNDLE rejects it. werift itself never offers
   * it (Chrome does not either).
   */
  bundleOnly = false;
  /**
   * Set when the port 0 of a remote offer's bundle-only m-line was replaced
   * by `DISCARD_PORT` because werift accepts it into BUNDLE (see
   * `SDPManager.acceptBundleOnlyMedia`). The m-line is still written with
   * port 0, as received.
   */
  acceptedBundleOnly = false;

  // Simulcast
  simulcastParameters: RTCRtpSimulcastParameters[] = [];

  constructor(
    kind: Kind,
    port: number,
    profile: string,
    fmt: string[] | number[],
  ) {
    this.kind = kind;
    this.port = port;
    this.profile = profile;
    this.fmt = fmt;
  }

  get msid() {
    return this.msids[0];
  }

  set msid(value: string | undefined) {
    this.msids = value ? [value] : [];
  }

  toString() {
    const lines: string[] = [];
    lines.push(
      `m=${this.kind} ${this.acceptedBundleOnly ? 0 : this.port} ${this.profile} ${(
        this.fmt as number[]
      )
        .map((v) => v.toString())
        .join(" ")}`,
    );
    if (this.host) {
      lines.push(`c=${ipAddressToSdp(this.host)}`);
    }
    // ice
    this.iceCandidates.forEach((candidate) => {
      lines.push(`a=candidate:${candidateToSdp(candidate)}`);
    });
    if (this.iceCandidatesComplete) {
      lines.push("a=end-of-candidates");
    }
    if (this.iceParams?.usernameFragment) {
      lines.push(`a=ice-ufrag:${this.iceParams.usernameFragment}`);
    }
    if (this.iceParams?.password) {
      lines.push(`a=ice-pwd:${this.iceParams.password}`);
    }
    if (this.iceParams?.iceLite) {
      lines.push(`a=ice-lite`);
    }
    if (this.iceOptions) {
      lines.push(`a=ice-options:${this.iceOptions}`);
    }
    if (this.bundleOnly) {
      lines.push("a=bundle-only");
    }

    // dtls
    if (this.dtlsParams) {
      this.dtlsParams.fingerprints.forEach((fingerprint) => {
        lines.push(
          `a=fingerprint:${fingerprint.algorithm} ${fingerprint.value}`,
        );
      });
      lines.push(`a=setup:${DTLS_ROLE_SETUP[this.dtlsParams.role]}`);
    }

    if (this.direction) {
      lines.push(`a=${this.direction}`);
    }
    if (this.rtp.muxId) {
      lines.push(`a=mid:${this.rtp.muxId}`);
    }
    this.msids.forEach((msid) => lines.push(`a=msid:${msid}`));

    if (this.rtcpPort !== undefined) {
      lines.push(
        `a=rtcp:${rtcpAttributeToSdp({ port: this.rtcpPort, host: this.rtcpHost, addrType: this.rtcpAddrType })}`,
      );
    }
    if (this.rtcpMux) {
      lines.push("a=rtcp-mux");
    }

    this.ssrcGroup.forEach((group) => {
      lines.push(`a=ssrc-group:${group.str}`);
    });
    this.ssrc.forEach((ssrcInfo) => {
      SSRC_INFO_ATTRS.forEach((ssrcAttr) => {
        const ssrcValue = ssrcInfo[ssrcAttr];
        if (ssrcValue !== undefined) {
          lines.push(`a=ssrc:${ssrcInfo.ssrc} ${ssrcAttr}:${ssrcValue}`);
        }
      });
    });

    this.rtp.codecs.forEach((codec) => {
      lines.push(`a=rtpmap:${codec.payloadType} ${codec.str}`);

      codec.rtcpFeedback.forEach((feedback) => {
        let value = feedback.type;
        if (feedback.parameter) value += ` ${feedback.parameter}`;
        lines.push(`a=rtcp-fb:${codec.payloadType} ${value}`);
      });

      if (codec.parameters) {
        lines.push(`a=fmtp:${codec.payloadType} ${codec.parameters}`);
      }
    });

    Object.keys(this.sctpMap).forEach((k) => {
      const v = this.sctpMap[Number(k)];
      lines.push(`a=sctpmap:${k} ${v}`);
    });
    if (this.sctpPort) {
      lines.push(`a=sctp-port:${this.sctpPort}`);
    }
    if (this.sctpCapabilities) {
      lines.push(`a=max-message-size:${this.sctpCapabilities.maxMessageSize}`);
    }

    // rtp extension
    this.rtp.headerExtensions.forEach((extension) =>
      lines.push(`a=extmap:${extension.id} ${extension.uri}`),
    );

    // simulcast
    if (this.simulcastParameters.length) {
      this.simulcastParameters.forEach((param) => {
        lines.push(
          `a=rid:${param.rid} ${param.direction}${
            param.restrictions ? ` ${param.restrictions}` : ""
          }`,
        );
      });
      let line = `a=simulcast:`;
      const recv = this.simulcastParameters.filter(
        (v) => v.direction === "recv",
      );
      if (recv.length) {
        line += `recv ${recv.map((v) => v.rid).join(";")} `;
      }
      const send = this.simulcastParameters.filter(
        (v) => v.direction === "send",
      );
      if (send.length) {
        line += `send ${send.map((v) => v.rid).join(";")}`;
      }

      lines.push(line);
    }

    return lines.join("\r\n") + "\r\n";
  }
}

export class GroupDescription {
  public semantic: string;
  public items: string[];

  constructor(semantic: string, items: string[]) {
    this.semantic = semantic;
    this.items = items;
  }

  get str() {
    return `${this.semantic} ${this.items.join(" ")}`;
  }
}

function ipAddressFromSdp(sdp: string) {
  const m = sdp.match(/^IN (IP4|IP6) ([^ ]+)$/);
  if (!m) throw new Error("exception");
  return m[2];
}

function ipAddressToSdp(addr: string) {
  const version = isIPv4(addr) ? 4 : 6;
  return `IN IP${version} ${addr}`;
}

/**
 * `a=rtcp` の値 (`a=rtcp:` 以降) をパースする (RFC 3605 §2.1)。
 *
 * `rtcp-attribute = "a=rtcp:" port [nettype space addrtype space connection-address]`
 *
 * - `<port>`: アドレス省略形。`host` は `undefined` (c= を継承する)
 * - `<port> IN IP4|IP6 <address>`: アドレス付き形式
 *
 * port は 1–65535 の 10 進数でなければならず、それ以外の形式はエラーにする。
 *
 * `IP4` / `IP6` の後ろのアドレスは文字列のまま受理する (ホスト名も可)。
 * addrtype は `addrType` として返すので、{@link rtcpAttributeToSdp} に渡せば
 * 元の addrtype のまま再出力できる。
 */
export function rtcpAttributeFromSdp(value: string): {
  port: number;
  host?: string;
  addrType?: "IP4" | "IP6";
} {
  const invalid = () =>
    new Error(`invalid a=rtcp attribute: ${JSON.stringify(value)}`);
  const tokens = value.split(" ");
  if (tokens.length !== 1 && tokens.length !== 4) {
    throw invalid();
  }
  const [portToken, nettype, addrtype, address] = tokens;
  if (!/^\d+$/.test(portToken)) {
    throw invalid();
  }
  const port = Number.parseInt(portToken, 10);
  if (port < 1 || port > 65535) {
    throw invalid();
  }
  if (tokens.length === 1) {
    return { port };
  }
  if (
    nettype !== "IN" ||
    (addrtype !== "IP4" && addrtype !== "IP6") ||
    address === ""
  ) {
    throw invalid();
  }
  return { port, host: address, addrType: addrtype };
}

/**
 * `a=rtcp` の値 (`a=rtcp:` 以降) を生成する (RFC 3605 §2.1)。
 * `host` が `undefined` の場合はアドレス省略形 `<port>` を出力する。
 * `addrType` を省略した場合は `host` が IPv4 リテラルなら `IP4`、それ以外は `IP6` とする。
 */
export function rtcpAttributeToSdp({
  port,
  host,
  addrType,
}: {
  port: number;
  host?: string;
  addrType?: "IP4" | "IP6";
}) {
  if (host === undefined) return `${port}`;
  return addrType === undefined
    ? `${port} ${ipAddressToSdp(host)}`
    : `${port} IN ${addrType} ${host}`;
}

export function candidateToSdp(c: IceCandidate) {
  let sdp = `${c.foundation} ${c.component} ${c.protocol} ${c.priority} ${c.ip} ${c.port} typ ${c.type}`;
  if (c.relatedAddress != undefined) {
    sdp += ` raddr ${c.relatedAddress}`;
  }
  if (c.relatedPort != undefined) {
    sdp += ` rport ${c.relatedPort}`;
  }
  if (c.tcpType != undefined) {
    sdp += ` tcptype ${c.tcpType}`;
  }
  if (c.generation != undefined) {
    sdp += ` generation ${c.generation}`;
  }
  if (c.ufrag != undefined) {
    sdp += ` ufrag ${c.ufrag}`;
  }

  return sdp;
}

/**
 * An RTP payload type written in decimal: 0-127 (RFC 3550 §5.1), or
 * `undefined` for anything else (`-1`, `128`, `abc`, `96x`).
 */
function parseRtpPayloadType(value: string | undefined): number | undefined {
  if (value === undefined || !/^[0-9]{1,3}$/.test(value)) return undefined;
  const payloadType = Number(value);
  return payloadType <= 127 ? payloadType : undefined;
}

function groupLines(sdp: string): [string[], string[][]] {
  const session: string[] = [];
  const media: string[][] = [];

  let lines = sdp.split("\r\n");
  if (lines.length === 1) {
    lines = sdp.split("\n");
  }

  lines.forEach((line) => {
    if (line.startsWith("m=")) {
      media.push([line]);
    } else if (media.length > 0) {
      media[media.length - 1].push(line);
    } else {
      session.push(line);
    }
  });

  return [session, media];
}

function parseAttr(line: string): [string, string] {
  if (line.includes(":")) {
    const bits = divide(line.slice(2), ":");
    return [bits[0], bits[1]];
  } else {
    return [line.slice(2), undefined as any];
  }
}

export function parseGroup(
  dest: GroupDescription[],
  value: string,
  type: (v: string) => any = (v) => v.toString(),
) {
  const bits = value.split(" ");
  if (bits.length > 0) {
    dest.push(new GroupDescription(bits[0], bits.slice(1).map(type)));
  }
}

export function candidateFromSdp(sdp: string) {
  const ice = Candidate.fromSdp(sdp);
  const candidate = candidateFromIce(ice);
  return candidate;
}

export interface RTCSessionDescriptionInit {
  sdp?: string;
  type?: RTCSdpType;
}
/** The W3C constructor input: `type` is required (checked at run time too). */
export interface RTCSessionDescriptionConstructorInit
  extends RTCSessionDescriptionInit {
  type: RTCSdpType;
}
export type RTCSdpType = "answer" | "offer" | "pranswer" | "rollback";

const RTCSdpTypes: readonly RTCSdpType[] = [
  "answer",
  "offer",
  "pranswer",
  "rollback",
];

/**
 * WebIDL conversion of the `RTCSessionDescriptionInit` constructor argument
 * (see {@link RTCSessionDescription}).
 */
function convertRTCSessionDescriptionInit(value: unknown): {
  sdp: string;
  type: RTCSdpType;
} {
  if (value !== undefined && value !== null) {
    if (typeof value !== "object" && typeof value !== "function") {
      throw createWebRtcTypeError(
        "RTCSessionDescriptionInit must be a dictionary",
      );
    }
  }
  const dictionary = (value ?? {}) as Record<string, unknown>;
  // Dictionary members are read once each in lexicographic order of their
  // names, not in IDL declaration order (WebIDL "es-dictionary": "for each
  // dictionary member ... in lexicographical order"), so `sdp` comes before
  // the required `type`, also when `type` is missing. Pinned WPT
  // FileAPI/blob/Blob-constructor.any.js checks the same rule ("options
  // properties should be accessed in lexicographic order": `endings` before
  // `type`, declared the other way round); Chromium reads
  // RTCSessionDescriptionInit the same way.
  // Test: tests/webidlConversion.test.ts "members are read once each in lexicographic order (sdp before type), not in IDL declaration order"
  const givenSdp = dictionary.sdp;
  const sdp =
    givenSdp === undefined
      ? ""
      : toDOMString(givenSdp, "RTCSessionDescriptionInit.sdp");
  const givenType = dictionary.type;
  if (givenType === undefined) {
    throw createWebRtcTypeError("RTCSessionDescriptionInit.type is required");
  }
  const type = toEnum(givenType, RTCSdpTypes, "RTCSessionDescriptionInit.type");
  if (type === undefined) {
    throw createWebRtcTypeError(
      `RTCSessionDescriptionInit.type must be one of ${RTCSdpTypes.join(", ")}`,
    );
  }
  return { sdp, type };
}

/**
 * A session description (W3C `RTCSessionDescription`).
 *
 * - `new RTCSessionDescription({ type, sdp })`: the W3C constructor, with
 *   the WebIDL dictionary conversion: `undefined` / `null` is an empty
 *   dictionary and any other non-object is a `TypeError`; the members are
 *   read once each in dictionary order (`sdp`, then `type`); `sdp` defaults
 *   to `""` only when it is `undefined` and is otherwise converted with
 *   `ToString` (`null` is `"null"`, a Symbol is a `TypeError`); `type` is
 *   required and converted with `ToString` before it is matched (a missing
 *   or unknown value is a `TypeError`). Extra arguments are ignored.
 * - `new RTCSessionDescription(sdp, type)`: werift's original form, chosen
 *   only when the first argument is a string; kept for backward
 *   compatibility (not validated).
 *
 * `werift/polyfill` installs this same class as the global
 * `RTCSessionDescription`, so `instanceof` holds from both sides.
 */
export class RTCSessionDescription {
  readonly sdp!: string;
  readonly type!: RTCSdpType;

  constructor(init: RTCSessionDescriptionConstructorInit);
  constructor(sdp: string, type: "offer" | "answer" | "pranswer");
  constructor(
    initOrSdp: RTCSessionDescriptionInit | string,
    legacyType?: "offer" | "answer" | "pranswer",
  ) {
    let sdp: string;
    let type: RTCSdpType;
    if (typeof initOrSdp === "string") {
      sdp = initOrSdp;
      type = legacyType as RTCSdpType;
    } else {
      ({ sdp, type } = convertRTCSessionDescriptionInit(initOrSdp));
    }
    Object.defineProperties(this, {
      sdp: {
        configurable: true,
        enumerable: true,
        value: sdp,
        writable: false,
      },
      type: {
        configurable: true,
        enumerable: true,
        value: type,
        writable: false,
      },
    });
  }

  static isThis(o: any) {
    if (typeof o?.sdp === "string") return true;
  }

  toSdp() {
    return {
      sdp: this.sdp,
      type: this.type,
    };
  }

  /**
   * W3C `toJSON()`: exactly `type` and `sdp`. The key order (`sdp` first)
   * keeps `JSON.stringify` output as it was before `toJSON` existed.
   */
  toJSON(): { sdp: string; type: RTCSdpType } {
    return { sdp: this.sdp, type: this.type };
  }
}

export function addSDPHeader(
  type: "offer" | "answer",
  description: SessionDescription,
) {
  const username = "-";
  const sessionId = randomBytes(8).readBigUInt64BE(0).toString().slice(0, 8);
  const sessionVersion = 0;

  description.origin = `${username} ${sessionId} ${sessionVersion} IN IP4 0.0.0.0`;
  description.msidSemantic.push(new GroupDescription("WMS", ["*"]));
  description.type = type;
}

export function codecParametersFromString(str: string) {
  const parameters: any = {};
  str.split(";").forEach((param) => {
    if (param.length === 0) return;
    if (param.includes("=")) {
      const [k, v] = divide(param, "=");
      if (FMTP_INT_PARAMETERS.includes(k)) {
        parameters[k] = Number(v);
      } else {
        parameters[k] = v;
      }
    } else if (param.includes(":")) {
      const [k, v] = param.split(":");
      parameters[k] = Number.isNaN(Number(v)) ? v : Number(v);
    } else {
      parameters[param] = undefined;
    }
  });
  return parameters;
}

export function codecParametersToString(
  parameters: {
    [key: string]: string | number | undefined;
  },
  joint: string = "=",
) {
  const params = Object.entries(parameters)
    .filter(([key, value]) => key.length > 0 && value !== undefined)
    .map(([key, value]) => `${key}${joint}${value}`);
  if (params.length > 0) {
    return params.join(";");
  }
  return undefined;
}

export class SsrcDescription {
  ssrc!: number;
  cname?: string;
  msid?: string;
  msLabel?: string;
  label?: string;

  constructor(props: Partial<SsrcDescription>) {
    Object.assign(this, props);
  }
}

export type BundlePolicy = "max-compat" | "max-bundle" | "disable";
