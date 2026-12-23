import type { MediaDescription, SessionDescription } from "../sdp";
import type { RTCDtlsTransport } from "../transport/dtls";
import {
  hasSupportedFingerprint,
  sameFingerprintSet,
} from "../transport/dtls-fingerprint";

/** @internal What a remote description does to one transport's DTLS association (RFC 8842 section 3.1). */
export type DtlsAssociationDecision =
  | { kind: "reuse" }
  | { kind: "newAssociation" }
  | { kind: "reject"; message: string };

/**
 * Decides whether `media` keeps, replaces or rejects the DTLS association of `transport`.
 * @see tests/pbt/dtlsAssociationPlan/dtlsAssociationPlanProperty.test.ts "a new association needs an offer / answer, new ICE credentials and a supported fingerprint; anything else develop rejected stays rejected"
 * @see tests/issue/927.test.ts "$direction handover with SPED: a new SPED association connects, both DataChannels close, and the old peer gets close_notify"
 * @see tests/issue/927.test.ts "a remote $type without a=fingerprint (bundlePolicy $bundlePolicy, DataChannel $dataChannel, ICE restart $restart) is rejected and the running association stays connected"
 * @see tests/issue/927.test.ts "a fingerprint change with the same ICE credentials is rejected while the first handshake is still connecting"
 * @see tests/issue/927.test.ts "a pranswer that changes the fingerprint and the ICE credentials is rejected while the first handshake is still connecting"
 * @internal
 */
export function planDtlsAssociation(
  transport: RTCDtlsTransport,
  media: MediaDescription,
  type: SessionDescription["type"],
  // An m-line that moves to another transport leaves this one's association alone.
  // Test: tests/issue/927.test.ts "a remote re-offer splitting an m-line out of BUNDLE with new ICE credentials and $change keeps the shared transport's association"
  describesTransport = true,
): DtlsAssociationDecision {
  if (!describesTransport) return { kind: "reuse" };
  // SDP HPKE: one association for the transport's lifetime, no fingerprint
  if (transport.usesHpke) return { kind: "reuse" };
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
    // The same certificate with the other setup role and new ICE credentials also needs a new association.
    // Test: tests/issue/927.test.ts "$direction handover to a peer with the same certificate that changes the setup role establishes a new association (RFC 8842 section 3.1)"
    // werift has no a=tls-id: tests/issue/927.test.ts "a peer with the same certificate cannot be told from an ICE restart (no tls-id): the association is kept"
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

function changesSetupRole(
  transport: RTCDtlsTransport,
  remoteRole: RTCDtlsTransport["role"] | undefined,
) {
  if (!remoteRole || remoteRole === "auto" || transport.role === "auto") {
    return false;
  }
  return (remoteRole === "client" ? "server" : "client") !== transport.role;
}
