// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import {
  RTP_EXTENSION_URI,
  serializeAbsSendTime,
  serializeRepairedRtpStreamId,
  serializeSdesMid,
  serializeSdesRTPStreamID,
  serializeTransportWideCC,
} from "./headerExtension";
import {
  type Extension,
  ExtensionProfiles,
  HeaderExtensionLimits,
  isTwoByteExtensionProfile,
} from "./rtp";

type RtpHeaderTarget = { extensions: Extension[] };

/** A negotiated header extension: its id and URI (`a=extmap`). */
export type NegotiatedHeaderExtension = { id: number; uri: string };

/** Identifiers a sender writes into its own header extensions. */
export type SendStreamIds = {
  mid?: string;
  rtpStreamId?: string;
  repairedRtpStreamId?: string;
};

/** Extensions that identify the stream on one connection (RFC 8852, RFC 9143). */
const isStreamIdUri = (uri: string) =>
  uri === RTP_EXTENSION_URI.sdesMid ||
  uri === RTP_EXTENSION_URI.sdesRTPStreamID ||
  uri === RTP_EXTENSION_URI.repairedRtpStreamId;

/** Extensions rewritten on every hop. */
const isHopByHopUri = (uri: string) =>
  uri === RTP_EXTENSION_URI.transportWideCC ||
  uri === RTP_EXTENSION_URI.absSendTime;

/** Extensions skipped on forward: hop-by-hop always, stream IDs with `source`, repaired RID otherwise. */
function isSkippedForwardedUri(uri: string, hasSource: boolean): boolean {
  if (isHopByHopUri(uri)) return true;
  if (hasSource) return isStreamIdUri(uri);
  return uri === RTP_EXTENSION_URI.repairedRtpStreamId;
}

/** Result of {@link mapForwardedHeaderExtensions}. */
export type MappedHeaderExtensions = {
  extensions: Extension[];
  /** Elements dropped because the outgoing side did not negotiate them. */
  notNegotiated: number;
  /** Unnegotiated elements dropped because their ID names another URI there. */
  idCollision: number;
};

/**
 * Translate the RFC 8285 elements of a forwarded packet to the IDs the
 * outgoing side negotiated (`negotiated`). An ID only has a meaning on the
 * connection that negotiated it, so elements are matched by URI.
 *
 * - `source` is the ID → URI list of the connection the packet came from. The
 *   MID / RID / repaired RID / TWCC / abs-send-time of that connection are
 *   not carried over (not counted as dropped: the sender writes its own).
 *   Without `source` the packet's IDs are read as IDs of `negotiated`, and
 *   its TWCC / abs-send-time are left out, as is a repaired RID: it names the
 *   stream an RTX packet repairs (RFC 8852 §3.2), so it must not follow a
 *   packet recovered from RTX (`unwrapRtx`) onto a media SSRC.
 * - An element whose URI is not negotiated is dropped, or with
 *   `keepUnnegotiated` keeps its ID unless `negotiated` uses that ID.
 *
 * @see tests/rtp/sendPath.test.ts "mapForwardedHeaderExtensions: 対応を渡さなくても repaired RID は引き継がず、MID / RID は残す"
 * @see tests/rtp/sendPath.test.ts "mapForwardedHeaderExtensions: 上流の ID を URI で下流の ID に付け替え、上流の MID / RID / TWCC / abs-send-time は引き継がない"
 */
export function mapForwardedHeaderExtensions(
  original: Extension[],
  negotiated: readonly NegotiatedHeaderExtension[],
  source: readonly NegotiatedHeaderExtension[] | undefined,
  keepUnnegotiated: boolean,
): MappedHeaderExtensions {
  const extensions: Extension[] = [];
  let notNegotiated = 0;
  let idCollision = 0;
  const hasSource = source !== undefined;
  let lookup = negotiated;
  if (source !== undefined) lookup = source;

  for (const { id, payload } of original) {
    const uri = lookup.find((e) => e.id === id)?.uri;
    if (uri !== undefined) {
      if (isSkippedForwardedUri(uri, hasSource)) continue;
      let targetId: number | undefined = id;
      if (hasSource) targetId = negotiated.find((e) => e.uri === uri)?.id;
      if (targetId !== undefined) {
        extensions.push({ id: targetId, payload });
        continue;
      }
    }
    if (!keepUnnegotiated) {
      notNegotiated++;
    } else if (negotiated.some((e) => e.id === id)) {
      idCollision++;
    } else {
      extensions.push({ id, payload });
    }
  }
  return { extensions, notNegotiated, idCollision };
}

/**
 * Header extensions of an outgoing packet: the negotiated ones this sender
 * writes (MID, RID, repaired RID, placeholders for TWCC / abs-send-time),
 * then the input packet's other extensions, sorted by id. `original` uses the
 * IDs of `negotiated` (see {@link mapForwardedHeaderExtensions}). A MID / RID /
 * repaired RID given in `ids` is never replaced by one of `original`: a
 * receiver routes the packet by it.
 *
 * TWCC and abs-send-time are hop-by-hop: a forwarded packet's values are not
 * kept, so the new transport-wide sequence assigned at send time is not
 * overwritten (see {@link stampHopByHopExtensions}).
 */
export function buildSendHeaderExtensions(
  original: Extension[],
  negotiated: NegotiatedHeaderExtension[],
  ids: SendStreamIds,
): Extension[] {
  const extensions: Extension[] = [];
  for (const { id, uri } of negotiated) {
    const payload = ownExtensionPayload(uri, ids);
    if (payload) extensions.push({ id, payload });
  }
  // Written by this sender: its own values, and the hop-by-hop placeholders.
  const ownCount = extensions.length;
  for (const ext of original) {
    const at = extensions.findIndex((v) => v.id === ext.id);
    if (at < 0) {
      extensions.push(ext);
    } else if (at >= ownCount) {
      extensions[at].payload = ext.payload;
    }
  }
  return extensions.length > 1
    ? extensions.sort((a, b) => a.id - b.id)
    : extensions;
}

/** What a sender writes itself for the extension `uri`, if anything. */
function ownExtensionPayload(
  uri: string,
  ids: SendStreamIds,
): Buffer | undefined {
  switch (uri) {
    case RTP_EXTENSION_URI.sdesMid:
      return ids.mid ? serializeSdesMid(ids.mid) : undefined;
    case RTP_EXTENSION_URI.sdesRTPStreamID:
      return ids.rtpStreamId
        ? serializeSdesRTPStreamID(ids.rtpStreamId)
        : undefined;
    case RTP_EXTENSION_URI.repairedRtpStreamId:
      return ids.repairedRtpStreamId
        ? serializeRepairedRtpStreamId(ids.repairedRtpStreamId)
        : undefined;
    case RTP_EXTENSION_URI.transportWideCC:
      return serializeTransportWideCC(0);
    case RTP_EXTENSION_URI.absSendTime:
      return serializeAbsSendTime(0n);
    default:
      return undefined;
  }
}

/**
 * Write the send-time values of the hop-by-hop extensions right before the
 * DTLS write: a newly allocated transport-wide sequence (when TWCC is on) and
 * the abs-send-time of `ntpTimestamp`.
 * @returns the extended transport-wide sequence, or undefined without TWCC.
 */
export function stampHopByHopExtensions(
  header: RtpHeaderTarget,
  negotiated: NegotiatedHeaderExtension[],
  {
    twccOn,
    allocateTransportWideSequence,
    ntpTimestamp,
  }: {
    twccOn: boolean;
    allocateTransportWideSequence: () => { wire: number; extended: number };
    ntpTimestamp: bigint;
  },
): number | undefined {
  let packetWideSeq: number | undefined;
  for (const ext of header.extensions) {
    const extension = negotiated.find((e) => e.id === ext.id);
    if (!extension) continue;
    if (extension.uri === RTP_EXTENSION_URI.transportWideCC && twccOn) {
      const allocated = allocateTransportWideSequence();
      packetWideSeq = allocated.extended;
      ext.payload = serializeTransportWideCC(allocated.wire);
    }
    if (extension.uri === RTP_EXTENSION_URI.absSendTime) {
      ext.payload = serializeAbsSendTime(ntpTimestamp);
    }
  }
  return packetWideSeq;
}

/**
 * Whether an element can be written in the one-byte form (RFC 8285 §4.2):
 * ID 1-14 and 1-16 octets.
 * @see tests/rtp/sendPath.test.ts "fitsOneByteExtensionForm / fitsTwoByteExtensionForm は RFC 8285 の ID と長さの境界で判定する"
 */
export const fitsOneByteExtensionForm = ({ id, payload }: Extension) =>
  id >= 1 &&
  id <= HeaderExtensionLimits.oneByteMaxId &&
  payload.length >= 1 &&
  payload.length <= HeaderExtensionLimits.oneByteMaxLength;

/**
 * Whether an element can be written in the two-byte form (RFC 8285 §4.3):
 * ID 1-255 and 0-255 octets.
 * @see tests/rtp/sendPath.test.ts "fitsOneByteExtensionForm / fitsTwoByteExtensionForm は RFC 8285 の ID と長さの境界で判定する"
 */
export const fitsTwoByteExtensionForm = ({ id, payload }: Extension) =>
  id >= 1 &&
  id <= HeaderExtensionLimits.twoByteMaxId &&
  payload.length <= HeaderExtensionLimits.twoByteMaxLength;

/**
 * Whether a sender's RTP stream uses the two-byte header extension form
 * (RFC 8285 §4.3) for every packet: a negotiated ID is above 14, or the
 * MID / RID / repaired RID it writes is longer than the 16 octets one-byte
 * elements carry. The elements werift writes itself then never need a
 * different form, so a stream of such a sender, or of a sender whose
 * negotiated elements all fit the one-byte form, keeps one form and does not
 * depend on the peer's `a=extmap-allow-mixed` (RFC 8285 §4.1.2, §6).
 * `RTCRtpSender` (in its default `"standard"` header extension mode) also
 * tracks the negotiated `a=extmap-allow-mixed`: with it,
 * a forwarded packet whose element does not fit one-byte may alone use the
 * two-byte form (see {@link selectSendExtensionProfile}); without it the
 * stream keeps one form, and forwarded elements outside that form are
 * omitted instead of mixing the forms. Its `"passthrough"` mode keeps such
 * elements by sending their packet in the two-byte form regardless.
 * @see tests/rtp/sendPath.test.ts "selectSendExtensionProfile: ストリームが two-byte なら全パケットを two-byte にし、one-byte に収まらない要素は two-byte を選べる (extmap-allow-mixed で混在可)"
 */
export function sendStreamNeedsTwoByteForm(
  negotiated: NegotiatedHeaderExtension[],
  ids: SendStreamIds,
): boolean {
  return negotiated.some(({ id, uri }) => {
    if (id > HeaderExtensionLimits.oneByteMaxId) return true;
    const value =
      uri === RTP_EXTENSION_URI.sdesMid
        ? ids.mid
        : uri === RTP_EXTENSION_URI.sdesRTPStreamID
          ? ids.rtpStreamId
          : uri === RTP_EXTENSION_URI.repairedRtpStreamId
            ? ids.repairedRtpStreamId
            : undefined;
    return (
      value !== undefined &&
      Buffer.byteLength(value) > HeaderExtensionLimits.oneByteMaxLength
    );
  });
}

/**
 * The header extension profile of an outgoing packet (RFC 8285 §4.1.2):
 * two-byte when the stream uses that form (see
 * {@link sendStreamNeedsTwoByteForm}) or an element of this packet does not
 * fit the one-byte form (ID above 14, or 0 / more than 16 octets, as a
 * forwarded packet's extension may), else one-byte, which every receiver
 * supports. The second case mixes the forms in a one-byte stream: one-byte
 * cannot carry such an element at all, and RFC 8285 §6 allows the mix only
 * when the peer offered `a=extmap-allow-mixed`. In its default
 * `"standard"` header extension mode, `RTCRtpSender` calls this only with
 * elements that fit the stream's form when mixing was not negotiated (it
 * keeps one form for the whole stream in that case). A profile that is
 * neither form (RFC 3550 generic extension of a forwarded packet) is kept by
 * this function; `RTCRtpSender` converts such a packet to the stream's RFC
 * 8285 form before calling it in `"standard"` mode and sends it unchanged in
 * `"passthrough"` mode. A two-byte profile's appbits
 * (0x1001-0x100F) are kept: an input in that form stays two-byte with the
 * same profile, also when every element fits the one-byte form. The result
 * is a `number`, not `ExtensionProfile`: it may be such an appbits or
 * generic profile.
 * @see tests/rtp/sendPath.test.ts "selectSendExtensionProfile: ストリームが two-byte なら全パケットを two-byte にし、one-byte に収まらない要素は two-byte を選べる (extmap-allow-mixed で混在可)"
 */
export function selectSendExtensionProfile(
  current: number,
  extensions: Extension[],
  streamUsesTwoByte: boolean,
): number {
  if (
    current !== ExtensionProfiles.OneByte &&
    !isTwoByteExtensionProfile(current)
  ) {
    return current;
  }
  const currentTwoByte = isTwoByteExtensionProfile(current);
  const hasTwoByteAppbits =
    currentTwoByte && current !== ExtensionProfiles.TwoByte;
  if (streamUsesTwoByte || !extensions.every(fitsOneByteExtensionForm)) {
    return currentTwoByte ? current : ExtensionProfiles.TwoByte;
  }
  // Keep a two-byte profile's appbits instead of dropping them when the
  // elements would also fit the one-byte form.
  return hasTwoByteAppbits ? current : ExtensionProfiles.OneByte;
}
