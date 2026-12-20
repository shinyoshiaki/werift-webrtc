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
  type ExtensionProfile,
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

/**
 * Header extensions of an outgoing packet: the negotiated ones this sender
 * writes (MID, RID, repaired RID, placeholders for TWCC / abs-send-time),
 * then the input packet's other extensions, sorted by id.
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
  const extensions = negotiated
    .map((extension) => {
      const extPayload = (() => {
        switch (extension.uri) {
          case RTP_EXTENSION_URI.sdesMid:
            if (ids.mid) {
              return serializeSdesMid(ids.mid);
            }
            return;
          case RTP_EXTENSION_URI.sdesRTPStreamID:
            if (ids.rtpStreamId) {
              return serializeSdesRTPStreamID(ids.rtpStreamId);
            }
            return;
          case RTP_EXTENSION_URI.repairedRtpStreamId:
            if (ids.repairedRtpStreamId) {
              return serializeRepairedRtpStreamId(ids.repairedRtpStreamId);
            }
            return;
          case RTP_EXTENSION_URI.transportWideCC:
            return serializeTransportWideCC(0);
          case RTP_EXTENSION_URI.absSendTime:
            return serializeAbsSendTime(0n);
        }
      })();

      if (extPayload) return { id: extension.id, payload: extPayload };
    })
    .filter((v) => v) as Extension[];
  const hopByHopIds = new Set(
    negotiated
      .filter(
        (e) =>
          e.uri === RTP_EXTENSION_URI.transportWideCC ||
          e.uri === RTP_EXTENSION_URI.absSendTime,
      )
      .map((e) => e.id),
  );
  for (const ext of original) {
    if (hopByHopIds.has(ext.id)) continue;
    const exist = extensions.find((v) => v.id === ext.id);
    if (exist) {
      exist.payload = ext.payload;
    } else {
      extensions.push(ext);
    }
  }
  return extensions.sort((a, b) => a.id - b.id);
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
 * omitted instead of mixing the forms. Its `"forward"` mode keeps such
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
 * `"forward"` mode. A two-byte profile's appbits
 * (0x1001-0x100F) are kept: an input in that form stays two-byte with the
 * same profile, also when every element fits the one-byte form.
 * @see tests/rtp/sendPath.test.ts "selectSendExtensionProfile: ストリームが two-byte なら全パケットを two-byte にし、one-byte に収まらない要素は two-byte を選べる (extmap-allow-mixed で混在可)"
 */
export function selectSendExtensionProfile(
  current: number,
  extensions: Extension[],
  streamUsesTwoByte: boolean,
): ExtensionProfile {
  if (
    current !== ExtensionProfiles.OneByte &&
    !isTwoByteExtensionProfile(current)
  ) {
    return current as ExtensionProfile;
  }
  const currentTwoByte = isTwoByteExtensionProfile(current);
  const hasTwoByteAppbits =
    currentTwoByte && current !== ExtensionProfiles.TwoByte;
  if (streamUsesTwoByte || !extensions.every(fitsOneByteExtensionForm)) {
    return (
      currentTwoByte ? current : ExtensionProfiles.TwoByte
    ) as ExtensionProfile;
  }
  // Keep a two-byte profile's appbits instead of dropping them when the
  // elements would also fit the one-byte form.
  return (
    hasTwoByteAppbits ? current : ExtensionProfiles.OneByte
  ) as ExtensionProfile;
}
