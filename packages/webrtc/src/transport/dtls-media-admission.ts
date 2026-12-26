import type { IceDatagramContext } from "../../../ice/src/internal/datagram";
import { isMedia } from "../imports/rtp";

/** @internal What `RTCDtlsTransport` knows when an ICE datagram arrives. */
export interface MediaAdmissionState {
  /** The ICE generation of the live ICE transport. */
  liveIceGeneration: number;
  /**
   * A new DTLS association replaced the previous one and has not received on
   * a current pair yet: media from the previous selected pair belongs to the
   * replaced peer.
   */
  previousPairOfReplacedAssociation: boolean;
}

/** @internal The decision of {@link admitIceMedia}. */
export interface MediaAdmission {
  /** The next `previousPairOfReplacedAssociation`. */
  previousPairOfReplacedAssociation: boolean;
  /** The datagram is media that may be counted and buffered / delivered. */
  admitted: boolean;
}

/**
 * @internal Receive decision of an ICE datagram for the media path of
 * `RTCDtlsTransport`, without side effects.
 *
 * Any datagram from an authenticated pair, DTLS / SCTP included, ends the
 * "previous pair belongs to the replaced association" state, then only media
 * of the live ICE generation from the authenticated selected pair (or from the
 * previous selected pair after an ICE restart, RFC 8445 section 9, unless it
 * belongs to the replaced association) is admitted.
 * @see tests/pbt/mediaAdmission/mediaAdmissionProperty.test.ts "the decision and the replaced-pair flag match the develop order for every datagram sequence"
 * @see tests/issue/927.test.ts "after a handover with a DataChannel-only new peer and an ICE restart, RTP the new peer sends on the previous selected pair reaches a"
 */
export function admitIceMedia(
  ctx: IceDatagramContext,
  state: MediaAdmissionState,
): MediaAdmission {
  // 認証済み pair からの datagram は種類 (DTLS / SCTP / media) を問わず、
  // 新しい association が現 pair で受信した証拠になる。
  const previousPairOfReplacedAssociation = ctx.authenticated
    ? false
    : state.previousPairOfReplacedAssociation;
  const decision = (admitted: boolean): MediaAdmission => ({
    previousPairOfReplacedAssociation,
    admitted,
  });
  if (!isMedia(ctx.bytes)) return decision(false);
  if (ctx.generation !== state.liveIceGeneration) return decision(false);
  if (ctx.fromPreviousSelectedPair) {
    return decision(!previousPairOfReplacedAssociation);
  }
  if (!ctx.authenticated || !ctx.pair) return decision(false);
  if (ctx.protocol !== ctx.pair.protocol) return decision(false);
  const remote = ctx.pair.remoteAddr;
  return decision(ctx.source[0] === remote[0] && ctx.source[1] === remote[1]);
}
