import { createWebRtcDomException } from "../errors";
import { cloneCodecParameters } from "../media/codec";
import {
  hasCommonPrimaryMimeType,
  isCodecCompatible,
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

/** FEC (ULPFEC, FlexFEC) protects a media codec; it is not one itself. */
const isFec = (codec: RTCRtpCodecParameters) =>
  ["ulpfec", "flexfec", "flexfec-03"].includes(codecName(codec));

const isMediaPrimary = (codec: RTCRtpCodecParameters) =>
  !["rtx", "red"].includes(codecName(codec)) && !isFec(codec);

/**
 * A configured codec this endpoint may send with: its `direction` does not
 * exclude sending (`"all"`, `"sendrecv"`, `"sendonly"`). A `"recvonly"` codec
 * is only ever received (`TransceiverManager.filterCodecsByDirection` offers
 * it only on an m-line that receives), so an answer listing it first does not
 * make this endpoint send it; an `"inactive"` one is never negotiated.
 * @internal
 */
export function canSendCodec(codec: RTCRtpCodecParameters) {
  return codec.direction !== "recvonly" && codec.direction !== "inactive";
}

// The pairing keeps the rule it had before send and receive were split
// (`"".split("/")` reads as payload type 0), so werift's own answers do not
// change.
const redPayloadTypes = (codec: RTCRtpCodecParameters) =>
  (codec.parameters ?? "")
    .split("/")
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
   * any codec of the same MIME type: another H264 profile or packetization
   * mode is not the format that was offered.
   */
  compatibleOnly = false,
  /**
   * Keep only the RTCP feedback the local codec also lists (the
   * intersection of what this endpoint asks for and the remote lists), so
   * feedback neither side negotiated is not enabled.
   */
  intersectFeedback = false,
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

  const negotiated = localCodecs.flatMap((localCodec): Negotiated[] => {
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
      return [{ local: localCodec, remote: remoteRed }];
    }

    if (codecName(localCodec) !== "rtx") {
      const remoteCodec = remoteByLocal.get(localCodec);
      return remoteCodec ? [{ local: localCodec, remote: remoteCodec }] : [];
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
    return [{ local: localCodec, remote: remoteRtx }];
  });
  if (order === "remote") {
    const remoteOrder = new Map(
      remoteCodecs.map((codec, index) => [codec, index]),
    );
    negotiated.sort(
      (left, right) =>
        remoteOrder.get(left.remote)! - remoteOrder.get(right.remote)!,
    );
  }
  return negotiated.map(({ local, remote }) =>
    intersectFeedback ? withLocalFeedback(remote, local) : remote,
  );
}

type Negotiated = {
  local: RTCRtpCodecParameters;
  remote: RTCRtpCodecParameters;
};

/** `remote` with only the RTCP feedback `local` lists (a new codec when it differs). */
function withLocalFeedback(
  remote: RTCRtpCodecParameters,
  local: RTCRtpCodecParameters,
) {
  const kept = remote.rtcpFeedback.filter((feedback) =>
    local.rtcpFeedback.some(
      (own) =>
        own.type === feedback.type && own.parameter === feedback.parameter,
    ),
  );
  if (kept.length === remote.rtcpFeedback.length) return remote;
  const narrowed = cloneCodecParameters(remote);
  narrowed.rtcpFeedback = kept;
  return narrowed;
}

const nonEmptyReferences = (codec: RTCRtpCodecParameters) =>
  (codec.parameters ?? "")
    .split("/")
    .filter((value) => value.trim() !== "")
    .map(Number)
    .filter((value) => !Number.isNaN(value));

/**
 * The send set: walks the answer's codecs in its order and takes every
 * primary this endpoint can send (`sendable`, a configured codec the track
 * `source` can be carried as, and the remote format is compatible with:
 * `isCodecCompatible`; another H264 profile or packetization mode of the
 * same MIME type is not). Every compatible format of the answer counts, so
 * an earlier compatible format is not lost to a later exact match. The RTX of
 * a taken primary (`apt`) and the RED over taken primaries follow when this
 * endpoint has an RTX / RED of its own; RTCP feedback is narrowed to what the
 * local codec lists.
 */
function negotiateSendCodecSet(
  sendable: readonly RTCRtpCodecParameters[],
  remoteCodecs: readonly RTCRtpCodecParameters[],
  source: readonly RTCRtpCodecParameters[] | undefined,
): RTCRtpCodecParameters[] {
  const localPrimaries = sendable.filter(isMediaPrimary);
  const taken = new Map<RTCRtpCodecParameters, RTCRtpCodecParameters>();
  for (const remote of remoteCodecs) {
    if (!isMediaPrimary(remote)) continue;
    if (
      source != undefined &&
      !source.some((sourceCodec) => isCodecCompatible(sourceCodec, remote))
    ) {
      continue;
    }
    // The local codec of exactly the remote's format first, else any
    // compatible one: it only decides the feedback the format may use.
    const local =
      localPrimaries.find(
        (codec) =>
          isCodecCompatible(remote, codec) &&
          (codec.parameters ?? "") === (remote.parameters ?? ""),
      ) ?? localPrimaries.find((codec) => isCodecCompatible(remote, codec));
    if (local) taken.set(remote, local);
  }
  const negotiated: Negotiated[] = [...taken].map(([remote, local]) => ({
    remote,
    local,
  }));
  for (const remote of remoteCodecs) {
    const name = codecName(remote);
    if (name === "rtx") {
      const apt = codecParametersFromString(remote.parameters ?? "").apt;
      const primary = [...taken].find(
        ([codec]) => codec.payloadType === apt,
      )?.[1];
      const local =
        primary &&
        sendable.find(
          (codec) =>
            codecName(codec) === "rtx" &&
            codecParametersFromString(codec.parameters ?? "").apt ===
              primary.payloadType,
        );
      if (local) negotiated.push({ remote, local });
    } else if (name === "red") {
      const referenced = nonEmptyReferences(remote);
      // The RED of the local configuration that references the local
      // formats the answer's RED references (one local primary per slot).
      const local = sendable.find((codec) => {
        if (codecName(codec) !== "red") return false;
        const localReferenced = nonEmptyReferences(codec);
        return (
          localReferenced.length === referenced.length &&
          localReferenced.every((payloadType, index) => {
            const primary = localPrimaries.find(
              (candidate) => candidate.payloadType === payloadType,
            );
            const takenRemote = [...taken].find(
              ([remoteCodec, localCodec]) =>
                localCodec === primary &&
                remoteCodec.payloadType === referenced[index],
            );
            return takenRemote != undefined;
          })
        );
      });
      if (local && referenced.length > 0) negotiated.push({ remote, local });
    }
  }
  const remoteOrder = new Map(
    remoteCodecs.map((codec, index) => [codec, index]),
  );
  negotiated.sort(
    (x, y) => remoteOrder.get(x.remote)! - remoteOrder.get(y.remote)!,
  );
  return negotiated.map(({ remote, local }) =>
    withLocalFeedback(remote, local),
  );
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
 *   paired with the answer (`pairCodecs`, a format of the same MIME type as a
 *   last resort). An answer may list a format the offer did not (RFC 9429
 *   §5.3.1 MAY), but this endpoint did not say it can receive it, so the
 *   receiver, the router and the depacketizer never register one. The track
 *   source does not narrow it: a source limits what is sent, not received.
 * - send: every configured codec whose `direction` includes sending
 *   (`canSendCodec`: a `"recvonly"` codec is never sent) and the fixed track
 *   source can be carried as (codec preferences do not narrow it: they order
 *   what is received and offered), paired with the answer in the answer's order, and only with a
 *   format it can carry (`isCodecCompatible`: another H264 profile or
 *   packetization mode of the same MIME type is not sent). So a sendable codec
 *   the answer adds in front is sent (RFC 9429 §5.11: the offerer sends the
 *   first format of the answer it supports) and one it cannot send is
 *   skipped. RTX / RED follow their primaries.
 * - RTCP feedback of both is the intersection of the local codec's and the
 *   answer's, so a feedback this endpoint did not ask for is not enabled.
 *
 * Acceptance (checked in this order):
 * 1. No primary codec of the answer has the MIME type of a configured or
 *    offered codec: `InvalidAccessError` (issue #705).
 * 2. Nothing to send although the negotiated `direction` sends and a fixed
 *    track source limits the codecs: `NotSupportedError`.
 * 3. Nothing to send and nothing to receive: `InvalidAccessError`.
 * 4. Otherwise the m-line is accepted, also with an empty receive set (the
 *    answer has no format in common with the offer): nothing is received on
 *    it. An empty send set without a fixed track source (the answer lists
 *    only codecs this endpoint receives, e.g. a `"recvonly"` one) is
 *    accepted too: the sender has no send codec and sends nothing.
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
  if (
    !hasCommonPrimaryMimeType(
      [...configured, ...offered].filter((codec) => !isFec(codec)),
      remoteCodecs.filter((codec) => !isFec(codec)),
    )
  ) {
    throw createWebRtcDomException(
      "InvalidAccessError",
      `No supported ${kind} codec in answer`,
    );
  }
  const paired = negotiateRemoteCodecSet(
    offered,
    remoteCodecs,
    "remote",
    undefined,
    true,
    true,
  );
  // A set without a media codec (only FEC / RED / RTX left) receives nothing.
  const receive = paired.some(isMediaPrimary) ? paired : [];
  const send = negotiateSendCodecSet(
    resolveCodecs(configured.filter(canSendCodec), source, undefined),
    remoteCodecs,
    source,
  );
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
