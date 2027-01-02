import { createWebRtcDomException } from "../errors";
import type { RTCRtpCodecParameters } from "../media/parameters";
import type { MediaDescription, SessionDescription } from "../sdp";

/**
 * Local offer SDP munging: an intentional deviation from W3C webrtc-pc.
 *
 * W3C `setLocalDescription()` rejects an offer whose SDP differs from
 * `[[LastCreatedOffer]]` with `InvalidModificationError`. werift, like
 * Chrome, accepts a modified ("munged") offer and negotiates with the
 * modified content, because browser libraries rewrite the codecs of the
 * offer they created and apply it again. werift also accepted such offers
 * before the check was added in v0.26.0 (2026-09). The upstream WPT run reproduces the
 * strict check in its wrapper (`tools/wpt-runner`).
 *
 * The modified offer is applied against the last created offer (its ICE /
 * DTLS generation record), so only changes that narrow what the offer
 * proposes are applied:
 *
 * - reordering or removing codecs of an m-line (at least one primary codec,
 *   not RTX / RED / FEC / telephone-event / CN, stays), changing their fmtp,
 *   removing their rtcp-fb;
 * - removing header extensions;
 * - any other line werift does not interpret (it is kept as written).
 *
 * Changes werift cannot apply to its transports and transceivers are
 * rejected with `InvalidModificationError` naming the change, before any
 * state changes:
 *
 * - an offer another `createOffer()` created (its `o=` line differs from
 *   the last created offer): it carries an older state (for instance the
 *   streams before `setStreams()`), and its answer would mark the changes
 *   made since as negotiated;
 * - the number of m-lines, an m-line's kind, MID, rejection (port 0) or
 *   direction;
 * - the `a=msid` lines of an m-line or the `msid` of its SSRCs (the streams
 *   of the sender);
 * - a codec or payload type the created offer did not have (or a changed
 *   name / clock rate / channels of a payload type), an rtcp-fb or header
 *   extension the created offer did not have, an RTX codec left without its
 *   primary codec;
 * - the BUNDLE groups;
 * - ICE ufrag / pwd, DTLS fingerprint, or a setup role other than the
 *   created one (`actpass` is accepted only while the m-line's transport has
 *   not connected, as werift's own localDescription writes it then);
 * - SSRCs, SSRC groups, simulcast RIDs, the SCTP port.
 *
 * @see docs/browser-api-compatibility.md "Remaining differences"
 * @see tests/negotiation/cases/offerMunging.test.ts
 */
export function assertApplicableOfferModification(
  created: SessionDescription,
  modified: SessionDescription,
  /** Whether the transport of `mid` has never connected (state `new`). */
  isNewAssociation: (mid: string | undefined) => boolean,
) {
  const unsupported = (what: string) =>
    createWebRtcDomException(
      "InvalidModificationError",
      `setLocalDescription: the modified offer cannot be applied (${what})`,
    );

  if (created.origin !== modified.origin) {
    throw unsupported("the offer is not the last created offer (o= line)");
  }
  if (created.media.length !== modified.media.length) {
    throw unsupported("the number of m-lines changed");
  }
  if (!sameStrings(groupKeys(created), groupKeys(modified))) {
    throw unsupported("the BUNDLE group changed");
  }
  if (
    created.iceUsernameFragment !== modified.iceUsernameFragment ||
    created.icePassword !== modified.icePassword
  ) {
    throw unsupported("the ICE credentials changed");
  }
  if (
    fingerprintKey(created.dtlsFingerprints) !==
    fingerprintKey(modified.dtlsFingerprints)
  ) {
    throw unsupported("the DTLS fingerprint changed");
  }
  if (!sameStrings(created.hpke, modified.hpke)) {
    throw unsupported("the a=hpke lines changed");
  }

  created.media.forEach((createdMedia, index) => {
    const media = modified.media[index];
    const at = `m-line ${index}`;
    if (
      media.kind !== createdMedia.kind ||
      media.rtp.muxId !== createdMedia.rtp.muxId
    ) {
      throw unsupported(`the kind or MID of ${at} changed`);
    }
    if ((media.port === 0) !== (createdMedia.port === 0)) {
      throw unsupported(`the rejection of ${at} changed`);
    }
    if (media.direction !== createdMedia.direction) {
      throw unsupported(`the direction of ${at} changed`);
    }
    if (
      media.iceParams?.usernameFragment !==
        createdMedia.iceParams?.usernameFragment ||
      media.iceParams?.password !== createdMedia.iceParams?.password
    ) {
      throw unsupported(`the ICE credentials of ${at} changed`);
    }
    // `actpass` in place of the created role is accepted for a transport
    // that has not connected yet: werift's own localDescription writes it
    // then (libraries modify `pc.localDescription`), and the answer decides
    // the role of the new association. A connected association keeps its
    // role.
    const role = media.dtlsParams?.role;
    if (
      fingerprintKey(media.dtlsParams?.fingerprints ?? []) !==
        fingerprintKey(createdMedia.dtlsParams?.fingerprints ?? []) ||
      (role !== createdMedia.dtlsParams?.role &&
        !(role === "auto" && isNewAssociation(media.rtp.muxId)))
    ) {
      throw unsupported(`the DTLS parameters of ${at} changed`);
    }
    if (
      !sameStrings(ssrcKeys(media), ssrcKeys(createdMedia)) ||
      !sameStrings(
        media.ssrcGroup.map((group) => group.str),
        createdMedia.ssrcGroup.map((group) => group.str),
      ) ||
      !sameStrings(simulcastKeys(media), simulcastKeys(createdMedia))
    ) {
      throw unsupported(`the SSRCs or RIDs of ${at} changed`);
    }
    if (!sameStrings(msidKeys(media), msidKeys(createdMedia))) {
      throw unsupported(`the msid of ${at} changed`);
    }
    if (media.kind === "application") {
      if (media.sctpPort !== createdMedia.sctpPort) {
        throw unsupported(`the SCTP port of ${at} changed`);
      }
      return;
    }
    assertCodecsNarrowed(createdMedia, media, at, unsupported);
    for (const extension of media.rtp.headerExtensions) {
      const offered = createdMedia.rtp.headerExtensions.some(
        (created) =>
          created.id === extension.id && created.uri === extension.uri,
      );
      if (!offered) {
        throw unsupported(
          `header extension ${extension.id} ${extension.uri} of ${at} was not offered`,
        );
      }
    }
  });
}

function assertCodecsNarrowed(
  createdMedia: MediaDescription,
  media: MediaDescription,
  at: string,
  unsupported: (what: string) => Error,
) {
  if (media.port === 0) return;
  const codecs = media.rtp.codecs;
  if (!codecs.some(isPrimary)) {
    throw unsupported(`${at} has no codec left`);
  }
  for (const codec of codecs) {
    const offered = createdMedia.rtp.codecs.find(
      (created) => created.payloadType === codec.payloadType,
    );
    if (
      !offered ||
      offered.mimeType.toLowerCase() !== codec.mimeType.toLowerCase() ||
      offered.clockRate !== codec.clockRate ||
      (offered.channels ?? 1) !== (codec.channels ?? 1)
    ) {
      throw unsupported(
        `codec ${codec.payloadType} ${codec.mimeType} of ${at} was not offered`,
      );
    }
    for (const feedback of codec.rtcpFeedback) {
      const has = offered.rtcpFeedback.some(
        (created) =>
          created.type === feedback.type &&
          (created.parameter ?? "") === (feedback.parameter ?? ""),
      );
      if (!has) {
        throw unsupported(
          `rtcp-fb ${feedback.type} of codec ${codec.payloadType} of ${at} was not offered`,
        );
      }
    }
    if (isRtx(codec)) {
      const apt = /(?:^|;)\s*apt=(\d+)/.exec(codec.parameters ?? "")?.[1];
      const primary = codecs.find(
        (candidate) =>
          !isRtx(candidate) && String(candidate.payloadType) === apt,
      );
      if (!primary) {
        throw unsupported(
          `RTX codec ${codec.payloadType} of ${at} has no primary codec`,
        );
      }
    }
  }
}

function isRtx(codec: RTCRtpCodecParameters) {
  return codec.mimeType.toLowerCase().endsWith("/rtx");
}

/** A codec that carries media by itself (not a repair / redundancy format). */
function isPrimary(codec: RTCRtpCodecParameters) {
  const name = codec.mimeType.toLowerCase().split("/")[1] ?? "";
  return !(
    ["rtx", "red", "ulpfec", "telephone-event", "cn"].includes(name) ||
    name.startsWith("flexfec")
  );
}

/** The `a=msid` lines and the `msid` of each SSRC of an m-line. */
function msidKeys(media: MediaDescription) {
  return [
    ...media.msids.map((msid) => `msid ${msid}`),
    ...media.ssrc
      .filter((ssrc) => ssrc.msid != undefined)
      .map((ssrc) => `ssrc ${ssrc.ssrc} ${ssrc.msid}`),
  ];
}

function groupKeys(description: SessionDescription) {
  return description.group.map((group) => group.str);
}

function ssrcKeys(media: MediaDescription) {
  return [...new Set(media.ssrc.map((ssrc) => String(ssrc.ssrc)))];
}

function simulcastKeys(media: MediaDescription) {
  return media.simulcastParameters.map(
    (parameters) => `${parameters.direction} ${parameters.rid}`,
  );
}

function fingerprintKey(
  fingerprints: readonly { algorithm: string; value: string }[],
) {
  return fingerprints
    .map(
      ({ algorithm, value }) =>
        `${algorithm.toLowerCase()}:${value.replaceAll(":", "").toLowerCase()}`,
    )
    .sort()
    .join("|");
}

function sameStrings(a: readonly string[], b: readonly string[]) {
  const left = [...a].sort();
  const right = [...b].sort();
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}
