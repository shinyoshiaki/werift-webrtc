import { createWebRtcDomException } from "../errors";
import {
  hasCommonPrimaryMimeType,
  isCodecCompatible,
  normalizeCodecMimeType,
  pairCodecs,
  resolveCodecs,
} from "../media/codecCompatibility";
import type { RTCRtpCodecParameters } from "../media/parameters";
import type { MediaDirection } from "../media/rtpTransceiver";
import { codecParametersFromString } from "../sdp";
import type { Kind } from "../types/domain";

/**
 * The codecs one m-line of a description negotiates, split by use.
 * - `send`: what the sender may send with, in the remote description's
 *   order (the first non-RTX codec is the send codec).
 * - `receive`: what the receiver, the router and the depacketizer accept.
 *
 * Both are the remote description's codec objects (its payload types, fmtp
 * and rtcp-fb). Outside a remote answer / pranswer they are the same array.
 */
export type NegotiatedCodecs = {
  send: RTCRtpCodecParameters[];
  receive: RTCRtpCodecParameters[];
};

/** @internal An m-line that negotiates nothing (port 0, stopped, rejected). */
export function noNegotiatedCodecs(): NegotiatedCodecs {
  return { send: [], receive: [] };
}

/** @internal The same codecs for sending and receiving. */
export function sameNegotiatedCodecs(
  codecs: RTCRtpCodecParameters[],
): NegotiatedCodecs {
  return { send: codecs, receive: codecs };
}

const codecName = (codec: RTCRtpCodecParameters) => codec.name.toLowerCase();

const isAuxiliary = (codec: RTCRtpCodecParameters) =>
  ["rtx", "red"].includes(codecName(codec));

// The pairing keeps the rule it had before send and receive were split
// (`"".split("/")` reads as payload type 0), so werift's own answers do not
// change.
const redPayloadTypes = (codec: RTCRtpCodecParameters) =>
  (codec.parameters ?? "")
    .split("/")
    .map(Number)
    .filter((payloadType) => !Number.isNaN(payloadType));

/** The primaries a RED of a codec the offer did not list references. */
const unofferedRedPayloadTypes = (codec: RTCRtpCodecParameters) =>
  (codec.parameters ?? "")
    .split("/")
    .filter((value) => value.trim() !== "")
    .map(Number)
    .filter((payloadType) => !Number.isNaN(payloadType));

/**
 * Pairs `localCodecs` with `remoteCodecs` and returns the remote codecs that
 * negotiate: each local primary takes at most one remote codec (`pairCodecs`:
 * the same format first, then a compatible one, then the same MIME type),
 * a RED follows when the remote has a RED of the paired primaries, and an RTX
 * follows when the remote has an RTX whose `apt` is the paired primary.
 * `source` (a fixed track source) limits the primaries. `order: "remote"`
 * keeps the remote list's order (a remote answer: RFC 3264 §6.1), `"local"`
 * the local one (an answer werift creates). Returns `[]` when nothing pairs.
 * @internal
 */
export function negotiateRemoteCodecSet(
  localCodecs: readonly RTCRtpCodecParameters[],
  remoteCodecs: readonly RTCRtpCodecParameters[],
  order: "local" | "remote",
  source?: readonly RTCRtpCodecParameters[],
  /**
   * Pair only formats the local codec can carry (`isCodecCompatible`), not
   * any codec of the same MIME type: for codecs the offer did not list, so
   * another H264 profile or packetization mode is not taken for sending.
   */
  compatibleOnly = false,
): RTCRtpCodecParameters[] {
  const remoteByLocal = new Map<RTCRtpCodecParameters, RTCRtpCodecParameters>();
  const usedRemote = new Set<RTCRtpCodecParameters>();
  const pairs = pairCodecs(
    localCodecs,
    remoteCodecs,
    (localCodec, codec) =>
      (!compatibleOnly || isCodecCompatible(codec, localCodec)) &&
      (source == undefined ||
        source.some((sourceCodec) => isCodecCompatible(sourceCodec, codec))),
  );
  for (const [localCodec, remoteCodec] of pairs) {
    remoteByLocal.set(localCodec, remoteCodec);
    usedRemote.add(remoteCodec);
  }

  const negotiated = localCodecs.flatMap((localCodec) => {
    if (codecName(localCodec) === "red") {
      const remotePrimaryPayloadTypes = redPayloadTypes(localCodec).flatMap(
        (payloadType) => {
          const localPrimary = localCodecs.find(
            (codec) => codec.payloadType === payloadType,
          );
          const remotePrimary = localPrimary
            ? remoteByLocal.get(localPrimary)
            : undefined;
          return remotePrimary ? [remotePrimary.payloadType] : [];
        },
      );
      const remoteRed = remoteCodecs.find((codec) => {
        if (codecName(codec) !== "red" || usedRemote.has(codec)) return false;
        const referenced = redPayloadTypes(codec);
        return (
          referenced.length === remotePrimaryPayloadTypes.length &&
          referenced.every(
            (payloadType, index) =>
              payloadType === remotePrimaryPayloadTypes[index],
          )
        );
      });
      if (!remoteRed) return [];
      usedRemote.add(remoteRed);
      return [remoteRed];
    }

    if (codecName(localCodec) !== "rtx") {
      const remoteCodec = remoteByLocal.get(localCodec);
      return remoteCodec ? [remoteCodec] : [];
    }

    const localApt = codecParametersFromString(localCodec.parameters ?? "").apt;
    const localPrimary = localCodecs.find(
      (codec) => codec.payloadType === localApt,
    );
    if (!localPrimary) return [];
    const remotePrimary = remoteByLocal.get(localPrimary);
    if (!remotePrimary) return [];
    const remoteRtx = remoteCodecs.find((codec) => {
      if (codecName(codec) !== "rtx" || usedRemote.has(codec)) {
        return false;
      }
      return (
        codecParametersFromString(codec.parameters ?? "").apt ===
        remotePrimary.payloadType
      );
    });
    if (!remoteRtx) return [];
    usedRemote.add(remoteRtx);
    return [remoteRtx];
  });
  if (order === "remote") sortByRemoteOrder(negotiated, remoteCodecs);
  return negotiated;
}

function sortByRemoteOrder(
  codecs: RTCRtpCodecParameters[],
  remoteCodecs: readonly RTCRtpCodecParameters[],
) {
  const remoteOrder = new Map(
    remoteCodecs.map((codec, index) => [codec, index]),
  );
  codecs.sort(
    (left, right) => remoteOrder.get(left)! - remoteOrder.get(right)!,
  );
}

/**
 * Configured codecs this transceiver can send but did not offer: every
 * configured codec the fixed track source can be carried as (no codec
 * preferences: `setCodecPreferences()` orders what this endpoint receives
 * and offers, W3C webrtc-pc 5.4), except a primary whose MIME type the offer
 * lists (the offered one pairs first), with the RTX / RED of the kept
 * primaries.
 */
function unofferedSendableCodecs(
  configured: readonly RTCRtpCodecParameters[],
  offered: readonly RTCRtpCodecParameters[],
  source: readonly RTCRtpCodecParameters[] | undefined,
) {
  const sendable = resolveCodecs([...configured], source, undefined);
  const offeredMimeTypes = new Set(
    offered
      .filter((codec) => !isAuxiliary(codec))
      .map((codec) => normalizeCodecMimeType(codec.mimeType)),
  );
  const primaries = sendable.filter(
    (codec) =>
      !isAuxiliary(codec) &&
      !offeredMimeTypes.has(normalizeCodecMimeType(codec.mimeType)),
  );
  const primaryPayloadTypes = new Set(
    primaries.map((codec) => codec.payloadType),
  );
  return sendable.filter((codec) => {
    if (!isAuxiliary(codec)) return primaries.includes(codec);
    const referenced =
      codecName(codec) === "rtx"
        ? [Number(codecParametersFromString(codec.parameters ?? "").apt)]
        : unofferedRedPayloadTypes(codec);
    return (
      referenced.length > 0 &&
      referenced.every((payloadType) => primaryPayloadTypes.has(payloadType))
    );
  });
}

/**
 * Resolves the codecs a remote answer / pranswer negotiates for one live
 * audio / video m-line of the offer this endpoint applied, without side
 * effects. Both pre-validation and application (`TransceiverManager.
 * planRemoteRtpCodecs`) use it, so a description that passes validation
 * applies and one that fails changes nothing.
 *
 * Send and receive are resolved apart (RFC 9429 §5.3.1, §5.11; W3C
 * webrtc-pc `[[SendCodecs]]`):
 * - receive: the offered codecs (`offered`, the m-line of the local offer)
 *   paired with the answer. An answer may list a format the offer did not
 *   (RFC 9429 §5.3.1 MAY), but this endpoint did not say it can receive it,
 *   so the receiver, the router and the depacketizer never register one.
 * - send: the offered codecs and every other configured codec the track
 *   source can be carried as (codec preferences do not narrow it), paired
 *   with the answer, in the answer's order. A codec the offer did not list
 *   pairs only with a format it can carry (`isCodecCompatible`). So a sendable codec the answer
 *   adds in front is sent (RFC 9429 §5.11: the offerer sends the first format
 *   of the answer it supports). An added codec this endpoint cannot send (not
 *   configured, not the track source's codec, another H264 profile or
 *   packetization mode) is skipped. RTX / RED follow their primaries.
 *
 * Acceptance (checked in this order):
 * 1. No primary codec of the answer has the MIME type of a configured or
 *    offered codec: `InvalidAccessError` (issue #705).
 * 2. Nothing to send although the negotiated `direction` sends and a fixed
 *    track source limits the codecs: `NotSupportedError`.
 * 3. Nothing to send and nothing to receive: `InvalidAccessError`.
 * 4. Otherwise the m-line is accepted, also with an empty receive set (the
 *    answer has no format in common with the offer): nothing is received on
 *    it.
 *
 * Rejected alternatives: rejecting an answer without a format in common
 * with the offer (the earlier behavior), or accepting it only behind a
 * compatibility option. RFC 9429 §5.3.1 "MUST include at least one format
 * of the offer" binds the endpoint that creates the answer, not the one that
 * applies it; Chrome, Firefox and Safari all accept such an answer and send
 * the added codec (WPT `webrtc/protocol/additional-codecs.html`). werift's
 * own answers still list only offered codecs.
 * @internal
 */
export function resolveAnswerCodecs(options: {
  kind: Kind;
  /** The codecs of this m-line in the local offer. */
  offered: readonly RTCRtpCodecParameters[];
  /** `PeerConfig.codecs[kind]`. */
  configured: readonly RTCRtpCodecParameters[];
  /** A fixed track source, `undefined` when the track does not limit codecs. */
  source: readonly RTCRtpCodecParameters[] | undefined;
  /** The codecs of the answer's m-line. */
  remoteCodecs: readonly RTCRtpCodecParameters[];
  /** The direction the answer negotiates, from this endpoint's side. */
  direction: MediaDirection;
}): NegotiatedCodecs {
  const { kind, offered, configured, source, remoteCodecs, direction } =
    options;
  if (!hasCommonPrimaryMimeType([...configured, ...offered], remoteCodecs)) {
    throw createWebRtcDomException(
      "InvalidAccessError",
      `No supported ${kind} codec in answer`,
    );
  }
  const receive = negotiateRemoteCodecSet(
    offered,
    remoteCodecs,
    "remote",
    source,
  );
  const extra = negotiateRemoteCodecSet(
    unofferedSendableCodecs(configured, offered, source),
    remoteCodecs.filter((codec) => !receive.includes(codec)),
    "remote",
    source,
    true,
  );
  const send = extra.length === 0 ? receive : [...receive, ...extra];
  if (extra.length > 0) sortByRemoteOrder(send, remoteCodecs);
  if (
    send.length === 0 &&
    source != undefined &&
    (direction === "sendrecv" || direction === "sendonly")
  ) {
    throw createWebRtcDomException(
      "NotSupportedError",
      `No ${kind} codec of the answer can be sent from the track source.`,
    );
  }
  if (send.length === 0 && receive.length === 0) {
    throw createWebRtcDomException(
      "InvalidAccessError",
      "No supported codec in answer",
    );
  }
  return { send, receive };
}
