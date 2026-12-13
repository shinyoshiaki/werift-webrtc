import type { MediaDescription, SessionDescription } from "../sdp";
import type { RTCDtlsTransport } from "../transport/dtls";
import { sameFingerprintSet } from "../transport/dtls-fingerprint";

/**
 * What a remote description does to the DTLS association of one transport
 * (its BUNDLE tag m-line, or an m-line outside BUNDLE):
 *
 * - `reuse`: the association stays (the same fingerprints, also across an
 *   ICE restart; or a transport with no running association yet, which just
 *   takes the parameters);
 * - `newAssociation`: RFC 8842 section 3.1, the description changed the
 *   fingerprints, so a new association is established on the same
 *   `RTCDtlsTransport` (`RTCDtlsTransport.beginNewAssociation`). Only with
 *   new remote ICE credentials: the packets of the old and the new
 *   association are told apart by the new ICE generation (sections 5.1 and
 *   6), so the peer's credentials must change too;
 * - `reject`: the fingerprints of a running (connecting or connected)
 *   association change without new remote ICE credentials
 *   (indistinguishable from tampering and not demultiplexable), or a
 *   connected association is offered new ones in a pranswer (provisional
 *   associations are not replaced).
 *
 * A SPED transport decides the same way: its new association runs a new SPED
 * handshake, verified against the new fingerprints like any other.
 *
 * The comparison is against the parameters the transport's association
 * runs with now (`RTCDtlsTransport.remoteDtlsParameters` and the live remote
 * ICE credentials), not against an m-line of the current description, and
 * the fingerprint sets are compared normalized (`sameFingerprintSet`).
 *
 * Without `a=tls-id` (werift neither sends nor reads it), a handover to a
 * peer that uses the same certificate (werift peers in one process with the
 * default `certificateScope: "process"`) cannot be told from an ICE restart:
 * it is `reuse`, and the existing association is kept.
 * @see tests/issue/927.test.ts
 * @internal
 */
export type DtlsAssociationDecision =
  | { kind: "reuse" }
  | { kind: "newAssociation" }
  | { kind: "reject"; message: string };

/**
 * Decides what `media` (a remote description of `type`) does to the DTLS
 * association of `transport` (see `DtlsAssociationDecision`).
 * @internal
 */
export function planDtlsAssociation(
  transport: RTCDtlsTransport,
  media: MediaDescription,
  type: SessionDescription["type"],
): DtlsAssociationDecision {
  const live = transport.remoteDtlsParameters;
  const proposed = media.dtlsParams;
  if (
    !proposed ||
    !live ||
    live.fingerprints.length === 0 ||
    !["connecting", "connected"].includes(transport.state) ||
    sameFingerprintSet(live.fingerprints, proposed.fingerprints)
  ) {
    return { kind: "reuse" };
  }
  const liveIce = transport.iceTransport.getRemoteParameters();
  const iceChanged =
    !!media.iceParams &&
    !!liveIce &&
    (liveIce.usernameFragment !== media.iceParams.usernameFragment ||
      liveIce.password !== media.iceParams.password);
  if (iceChanged && (type === "offer" || type === "answer")) {
    return { kind: "newAssociation" };
  }
  // New fingerprints with new remote ICE credentials in a pranswer: a
  // handshake still connecting verifies against them (a provisional
  // association is not replaced), a connected one cannot take them.
  if (iceChanged) {
    return transport.state === "connected"
      ? {
          kind: "reject",
          message: "A new DTLS association is unsupported in a pranswer",
        }
      : { kind: "reuse" };
  }
  // The same ICE credentials: nothing tells the two associations apart, and
  // swapping what a running association (connecting or connected) is
  // authenticated against would look like tampering.
  return {
    kind: "reject",
    message: `Changing the fingerprint of a ${transport.state} DTLS association is unsupported`,
  };
}
