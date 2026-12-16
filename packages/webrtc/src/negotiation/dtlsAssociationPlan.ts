import type { MediaDescription, SessionDescription } from "../sdp";
import type { RTCDtlsTransport } from "../transport/dtls";
import {
  hasSupportedFingerprint,
  sameFingerprintSet,
} from "../transport/dtls-fingerprint";

/**
 * What a remote description does to the DTLS association of one transport
 * (RFC 8842 section 3.1): keep it, establish a new one on the same
 * `RTCDtlsTransport`, or reject the description.
 *
 * werift neither sends nor reads `a=tls-id`: a peer with the same certificate
 * is told from an ICE restart only by its `a=setup`.
 * @see tests/pbt/dtlsAssociationPlan/dtlsAssociationPlanProperty.test.ts "a new association needs an offer / answer, new ICE credentials and a supported fingerprint; anything else develop rejected stays rejected"
 * @see tests/issue/927.test.ts "a peer with the same certificate cannot be told from an ICE restart (no tls-id): the association is kept"
 * @see tests/issue/927.test.ts "$direction handover to a peer with the same certificate that changes the setup role establishes a new association (RFC 8842 section 3.1)"
 * @see tests/issue/927.test.ts "$direction handover with SPED: a new SPED association connects, both DataChannels close, and the old peer gets close_notify"
 * @internal
 */
export type DtlsAssociationDecision =
  | { kind: "reuse" }
  | { kind: "newAssociation" }
  | { kind: "reject"; message: string };

/**
 * Decides what `media` (a remote description of `type`) does to the DTLS
 * association of `transport`.
 * @see tests/issue/927.test.ts "a remote $type without a=fingerprint (bundlePolicy $bundlePolicy, DataChannel $dataChannel, ICE restart $restart) is rejected and the running association stays connected"
 * @see tests/issue/927.test.ts "a fingerprint change with the same ICE credentials is rejected while the first handshake is still connecting"
 * @see tests/issue/927.test.ts "a pranswer that changes the fingerprint and the ICE credentials is rejected while the first handshake is still connecting"
 * @internal
 */
export function planDtlsAssociation(
  transport: RTCDtlsTransport,
  media: MediaDescription,
  type: SessionDescription["type"],
  // Test: tests/issue/927.test.ts "a remote re-offer splitting an m-line out of BUNDLE with new ICE credentials and $change keeps the shared transport's association"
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
    // RFC 8842 section 3.1: a changed setup role also needs a new association.
    return iceChanged &&
      (type === "offer" || type === "answer") &&
      changesSetupRole(transport, proposed.role)
      ? { kind: "newAssociation" }
      : { kind: "reuse" };
  }
  if (iceChanged && (type === "offer" || type === "answer")) {
    return { kind: "newAssociation" };
  }
  if (type === "pranswer") {
    return {
      kind: "reject",
      message: iceChanged
        ? "A new DTLS association is unsupported in a pranswer"
        : `Changing the fingerprint of a ${transport.state} DTLS association is unsupported`,
    };
  }
  return {
    kind: "reject",
    message: `Changing the fingerprint of a ${transport.state} DTLS association is unsupported`,
  };
}

/** `remoteRole` (the remote `a=setup`; `auto` names no role) gives `transport` the other DTLS role. */
function changesSetupRole(
  transport: RTCDtlsTransport,
  remoteRole: RTCDtlsTransport["role"] | undefined,
) {
  if (!remoteRole || remoteRole === "auto" || transport.role === "auto") {
    return false;
  }
  return (remoteRole === "client" ? "server" : "client") !== transport.role;
}
