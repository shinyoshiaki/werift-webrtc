import type { MediaDescription, SessionDescription } from "../sdp";
import type { RTCDtlsTransport } from "../transport/dtls";
import {
  hasSupportedFingerprint,
  sameFingerprintSet,
} from "../transport/dtls-fingerprint";

/**
 * What a remote description does to the DTLS association of one transport
 * (its BUNDLE tag m-line, or an m-line outside BUNDLE):
 *
 * - `reuse`: the association stays (the same fingerprints, also across an
 *   ICE restart; or a transport with no running association yet, which just
 *   takes the parameters);
 * - `newAssociation`: RFC 8842 section 3.1, the description changed the
 *   fingerprints or the negotiated setup role, so a new association is established on the same
 *   `RTCDtlsTransport` (`RTCDtlsTransport.beginNewAssociation`). Only with
 *   new remote ICE credentials: the packets of the old and the new
 *   association are told apart by the new ICE generation (sections 5.1 and
 *   6), so the peer's credentials must change too;
 * - `reject`: the description has no fingerprint of a supported algorithm
 *   for a running (connecting or connected) association; or its
 *   fingerprints change without new remote ICE credentials
 *   (indistinguishable from tampering and not demultiplexable), or a
 *   pranswer changes them (provisional associations are not replaced).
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
 * it is `reuse`, and the existing association is kept, unless the remote
 * `a=setup` names the other role (then `newAssociation`).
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
  /**
   * After this description the m-line still carries the parameters of
   * `transport` (its BUNDLE tag, or an m-line outside BUNDLE that keeps
   * it). An m-line that moves to another transport (a BUNDLE split, the tag
   * of a new group) describes that new transport, never `transport`: the
   * plan is `reuse` whatever its fingerprints, role or ICE credentials.
   */
  describesTransport = true,
): DtlsAssociationDecision {
  if (!describesTransport) return { kind: "reuse" };
  const live = transport.remoteDtlsParameters;
  const proposed = media.dtlsParams;
  if (
    !proposed ||
    !live ||
    live.fingerprints.length === 0 ||
    !["connecting", "connected"].includes(transport.state)
  ) {
    return { kind: "reuse" };
  }
  // Nothing could authenticate a new association with these parameters (no
  // a=fingerprint, or none of a supported algorithm), and they are not the
  // live ones: rejected whatever the ICE credentials, as before RFC 8842
  // handovers were supported, so the running association stays.
  if (!hasSupportedFingerprint(proposed.fingerprints)) {
    return {
      kind: "reject",
      message: `A description without a supported DTLS fingerprint cannot change a ${transport.state} DTLS association`,
    };
  }
  const liveIce = transport.iceTransport.getRemoteParameters();
  const iceChanged =
    !!media.iceParams &&
    !!liveIce &&
    (liveIce.usernameFragment !== media.iceParams.usernameFragment ||
      liveIce.password !== media.iceParams.password);
  if (sameFingerprintSet(live.fingerprints, proposed.fingerprints)) {
    // RFC 8842 section 3.1: a change of the negotiated setup role also needs
    // a new association. With new remote ICE credentials it gets one; with
    // the same ones it stays `reuse`, and an answer / pranswer that changes
    // the role is rejected by the role check of `DescriptionValidation`
    // (as before this plan existed).
    return iceChanged &&
      (type === "offer" || type === "answer") &&
      changesSetupRole(transport, proposed.role)
      ? { kind: "newAssociation" }
      : { kind: "reuse" };
  }
  if (iceChanged && (type === "offer" || type === "answer")) {
    return { kind: "newAssociation" };
  }
  // A pranswer never replaces an association (provisional ones are not
  // replaced) and never retargets a running one (connecting or connected),
  // whatever the ICE credentials.
  if (type === "pranswer") {
    return {
      kind: "reject",
      message: iceChanged
        ? "A new DTLS association is unsupported in a pranswer"
        : `Changing the fingerprint of a ${transport.state} DTLS association is unsupported`,
    };
  }
  // The same ICE credentials: nothing tells the two associations apart, and
  // swapping what a running association (connecting or connected) is
  // authenticated against would look like tampering.
  return {
    kind: "reject",
    message: `Changing the fingerprint of a ${transport.state} DTLS association is unsupported`,
  };
}

/**
 * `remoteRole` (the remote `a=setup`: `client` = active, `server` = passive,
 * `auto` = actpass names no role) gives `transport` the other DTLS role than
 * the one its association runs with.
 */
function changesSetupRole(
  transport: RTCDtlsTransport,
  remoteRole: RTCDtlsTransport["role"] | undefined,
) {
  if (!remoteRole || remoteRole === "auto" || transport.role === "auto") {
    return false;
  }
  return (remoteRole === "client" ? "server" : "client") !== transport.role;
}
