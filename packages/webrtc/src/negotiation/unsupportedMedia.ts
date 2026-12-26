import { isSupportedMediaKind } from "../const";
import type {
  BundlePolicy,
  GroupDescription,
  MediaDescription,
  SessionDescription,
} from "../sdp";

/** m-lines by MID (unique in a validated description), built once per call. */
const mediaByMid = (description: SessionDescription) =>
  new Map(description.media.map((media) => [media.rtp.muxId, media]));

/**
 * The BUNDLE tag of `group`: its first MID. An m-line of an unsupported media
 * type owns no transport, so when it is offered as the tag, the first other
 * member werift can answer as the tag takes its place (not an accepted
 * bundle-only one while another exists, RFC 8843 section 7.3.1). The members
 * then keep their transport when such an offer is repeated.
 * @see tests/issue/985.test.ts "未対応 m-line が BUNDLE tag の offer を繰り返しても transport と ICE ufrag を保つ ($name)"
 * @internal
 */
export function groupTagOf(
  description: SessionDescription,
  group: GroupDescription,
): string | undefined {
  const [tag, ...members] = group.items;
  const tagMedia = description.media.find((media) => media.rtp.muxId === tag);
  if (!tagMedia || isSupportedMediaKind(tagMedia.kind)) return tag;
  const byMid = mediaByMid(description);
  const usable = members.filter((mid) => {
    const media = byMid.get(mid);
    return !!media && media.port !== 0 && isSupportedMediaKind(media.kind);
  });
  return (
    usable.find((mid) => !byMid.get(mid)?.acceptedBundleOnly) ??
    usable[0] ??
    tag
  );
}

/**
 * The m-line whose transport takes the remote candidates and
 * end-of-candidates written on `media`: `media` itself for a supported media
 * type. An offerer that bundles writes them on the BUNDLE tag only, so when
 * the tag (or another member) is of an unsupported media type, they belong to
 * the m-line that gives the group its ICE parameters, provided both carry the
 * same ufrag. Otherwise (`undefined`) they are only recorded in the SDP: no
 * transport of this connection belongs to them.
 *
 * `isRejected` tells the members this endpoint rejects (no common codec);
 * their parameters are not the group's unless no other member is left.
 * @see tests/issue/985.test.ts "未対応の BUNDLE tag に載る候補を共有 transport に渡す ($name)"
 * @internal
 */
export function candidateCarrierOf(
  description: SessionDescription,
  media: MediaDescription,
  bundlePolicy: BundlePolicy | undefined,
  isRejected: (media: MediaDescription) => boolean,
): MediaDescription | undefined {
  if (isSupportedMediaKind(media.kind)) return media;
  const mid = media.rtp.muxId;
  const ufrag = media.iceParams?.usernameFragment;
  if (bundlePolicy === "disable" || !mid || !ufrag) return;
  const group = description.group.find(
    ({ semantic, items }) => semantic === "BUNDLE" && items.includes(mid),
  );
  if (!group) return;
  const byMid = mediaByMid(description);
  const members = group.items
    .map((item) => byMid.get(item))
    .filter(
      (member): member is MediaDescription =>
        !!member && member.port !== 0 && isSupportedMediaKind(member.kind),
    );
  const carrier =
    members.find(
      (member) => !member.acceptedBundleOnly && !isRejected(member),
    ) ?? members[0];
  return carrier?.iceParams?.usernameFragment === ufrag ? carrier : undefined;
}
