import { HeaderExtensionLimits } from "../imports/rtp";
import { RTCRtpHeaderExtensionParameters } from "../media/parameters";

/** An m-line of the session as far as header extension IDs go. */
export type SessionHeaderExtensions = {
  kind: string;
  headerExtensions: readonly { id: number; uri: string }[];
};

/**
 * Whether `id` can name a header extension in RTP: an integer in 1-255
 * (RFC 8285 §5; 0 is padding, 4096-4351 are offer/answer-only, §7).
 */
export const isRtpHeaderExtensionId = (id: number | undefined) =>
  id !== undefined &&
  Number.isInteger(id) &&
  id >= 1 &&
  id <= HeaderExtensionLimits.twoByteMaxId;

/**
 * Fit the configured header extensions of a new m-line of `kind` to the IDs
 * the session already uses (RFC 8285 §6, RFC 8843 §9.1: in a BUNDLE group an
 * ID names one URI, and the router's ID map is shared by every m-line).
 * `session` lists the other transceivers and every m-line of the session's
 * descriptions; only IDs in 1-255 count from it (a remote offer's 4096-4351
 * is never negotiated, so it is neither reused nor reserved).
 *
 * For each extension, in this order: the ID another m-line of the same kind
 * uses for the URI (as Chrome does); the configured ID unless another URI of
 * the session holds it (so per-kind IDs stay); the ID an m-line of the other
 * kind uses for the URI; the smallest ID in 1-255 free in the session. An
 * extension with no free ID left is not offered on this m-line. Returns
 * `configured` itself when nothing changes, else new objects (`configured`
 * is never modified).
 * @see tests/issue/googleMeetInterop.test.ts "setConfiguration で外した URI の ID は、新しく足した URI に振られない"
 * @see tests/issue/googleMeetInterop.test.ts "answer した後に足した m-line は、交渉済みの extension ID を使う"
 * @see tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts "新しい m-line の extension ID は 1〜255 に収まり、session の別 URI と重ならない"
 */
export function fitHeaderExtensionsToSession(
  kind: string,
  configured: RTCRtpHeaderExtensionParameters[],
  session: readonly SessionHeaderExtensions[],
): RTCRtpHeaderExtensionParameters[] {
  // ID -> URI of the session, and URI -> ID per kind (first one wins).
  const taken = new Map<number, string>();
  const sameKindIdOf = new Map<string, number>();
  const otherKindIdOf = new Map<string, number>();
  for (const other of session) {
    const idOf = other.kind === kind ? sameKindIdOf : otherKindIdOf;
    for (const { id, uri } of other.headerExtensions) {
      if (!isRtpHeaderExtensionId(id)) continue;
      if (!taken.has(id)) taken.set(id, uri);
      if (!idOf.has(uri)) idOf.set(uri, id);
    }
  }
  const isFreeFor = (id: number | undefined, uri: string) => {
    if (!isRtpHeaderExtensionId(id)) return false;
    const owner = taken.get(id!);
    return owner === undefined || owner === uri;
  };

  const ids: (number | undefined)[] = configured.map(() => undefined);
  const passes: ((
    extension: RTCRtpHeaderExtensionParameters,
  ) => number | undefined)[] = [
    ({ uri }) => sameKindIdOf.get(uri),
    ({ id }) => id,
    ({ uri }) => otherKindIdOf.get(uri),
    ({ uri }) => {
      for (let id = 1; id <= HeaderExtensionLimits.twoByteMaxId; id++) {
        if (isFreeFor(id, uri)) return id;
      }
      return undefined;
    },
  ];
  for (const candidateOf of passes) {
    configured.forEach((extension, i) => {
      if (ids[i] !== undefined) return;
      const id = candidateOf(extension);
      if (!isFreeFor(id, extension.uri)) return;
      ids[i] = id;
      taken.set(id!, extension.uri);
    });
  }

  if (configured.every(({ id }, i) => ids[i] === id)) return configured;
  return configured.flatMap((extension, i) => {
    const id = ids[i];
    return id === undefined
      ? []
      : [new RTCRtpHeaderExtensionParameters({ ...extension, id })];
  });
}
