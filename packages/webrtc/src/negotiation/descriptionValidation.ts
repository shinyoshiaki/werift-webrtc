import { SCTP_STATE } from "../../../sctp/src";
import type { PeerConfig } from "../api/peerConfig";
import { createWebRtcDomException } from "../errors";
import type { TransceiverManager } from "../media";
import type { NegotiationTransaction } from "../negotiationTransaction";
import type { SctpTransportManager } from "../sctpManager";
import type { MediaDescription, SessionDescription } from "../sdp";
import type { SDPManager } from "../sdpManager";
import type { RTCDtlsTransport } from "../transport/dtls";
import { sameFingerprintSet } from "../transport/dtls-fingerprint";
import type { RTCSignalingState } from "../types/domain";
import type { NegotiatedCodecs } from "./answerCodecs";
import type { BundleTopology } from "./bundleTopology";
import { planDtlsAssociation } from "./dtlsAssociationPlan";

/**
 * Validation of a description before any transaction or live state changes.
 * A description that fails here leaves the signaling state, both
 * descriptions and every transport as they were.
 * @internal
 */
export class DescriptionValidation {
  private readonly config: PeerConfig;
  private readonly sdp: SDPManager;
  private readonly transceivers: TransceiverManager;
  private readonly sctp: SctpTransportManager;
  private readonly negotiation: NegotiationTransaction;
  private readonly topology: BundleTopology;

  constructor(
    config: PeerConfig,
    sdp: SDPManager,
    transceivers: TransceiverManager,
    sctp: SctpTransportManager,
    negotiation: NegotiationTransaction,
    topology: BundleTopology,
  ) {
    this.config = config;
    this.sdp = sdp;
    this.transceivers = transceivers;
    this.sctp = sctp;
    this.negotiation = negotiation;
    this.topology = topology;
  }

  /**
   * A local description must use the ICE credentials of the transports
   * prepared for it and keep the DTLS role of a live association.
   */
  /**
   * Validate a local description without changing anything. `transportForMid`
   * resolves the transport of an m-line the description associates with a
   * transceiver that is not associated yet.
   */
  validateLocal(
    description: SessionDescription,
    transportForMid: (mid: string) => RTCDtlsTransport | undefined = () =>
      undefined,
  ) {
    for (const media of description.media) {
      if (media.port === 0 || !media.iceParams) continue;
      const prepared =
        media.rtp.muxId && this.negotiation.transportByMid.get(media.rtp.muxId);
      const live =
        (media.kind === "application"
          ? this.sctp.sctpTransport?.dtlsTransport
          : this.transceivers
              .getTransceivers()
              .find((transceiver) => transceiver.mid === media.rtp.muxId)
              ?.dtlsTransport) ?? transportForMid(media.rtp.muxId ?? "");
      // The credentials are the transport's live ones, or a restart
      // generation a created description carries that is still valid.
      const matches = (transport?: RTCDtlsTransport) =>
        !!transport?.iceTransport.localGenerationFor(
          media.iceParams!.usernameFragment,
          media.iceParams!.password,
        );
      // An answer must use the transport prepared for it. A (replacement)
      // offer is built from the live transports; re-applying the previous
      // pending offer may carry its prepared credentials instead.
      const acceptable =
        description.type === "offer"
          ? [prepared, live].filter(Boolean)
          : [prepared || live].filter(Boolean);
      if (
        acceptable.length > 0 &&
        !acceptable.some((transport) => matches(transport || undefined))
      ) {
        throw createWebRtcDomException(
          "InvalidModificationError",
          "Local SDP must use prepared ICE credentials",
        );
      }
      // Like a remote one, a local answer or pranswer keeps the DTLS role
      // of a live association (RFC 8842 section 5.5); an edited a=setup is
      // refused before it can change the running transport.
      const bundledNonTag = this.topology.isBundledNonTag(
        description,
        media.rtp.muxId,
      );
      const localRole = media.dtlsParams?.role;
      if (
        description.type !== "offer" &&
        !bundledNonTag &&
        localRole &&
        localRole !== "auto" &&
        live &&
        (!prepared || prepared === live) &&
        !this.negotiation.startsNewDtlsAssociation(live) &&
        ["connecting", "connected"].includes(live.state) &&
        live.role !== "auto" &&
        live.role !== localRole
      ) {
        throw createWebRtcDomException(
          "InvalidModificationError",
          "Changing the DTLS role of a connected association is unsupported",
        );
      }
    }
  }

  /**
   * A remote description: common codecs with the pending local offer, shared
   * transports, media kinds, SCTP port, codecs, DTLS fingerprint and role, and
   * SCTP binding are all checked before any state changes.
   */
  /**
   * A new MID on an existing m-line recycles it (JSEP 5.2.2). An m-line the
   * current session did not reject belongs to a local transceiver; only a
   * stopped one gives its slot up, an inactive one the application keeps
   * does not.
   */
  private assertRecyclesOnlyStoppedMLines(remoteSdp: SessionDescription) {
    const current = this.sdp.currentRemoteDescription;
    if (remoteSdp.type !== "offer" || !current) return;
    for (const [index, media] of remoteSdp.media.entries()) {
      const previous = current.media[index];
      const committedLocal = this.sdp.currentLocalDescription?.media[index];
      if (
        !previous?.rtp.muxId ||
        media.rtp.muxId === previous.rtp.muxId ||
        previous.port === 0 ||
        committedLocal?.port === 0
      ) {
        continue;
      }
      const owner = this.transceivers
        .getTransceivers()
        .find((t) => t.mid === previous.rtp.muxId);
      if (owner && !owner.stopped && !owner.stopping) {
        throw createWebRtcDomException(
          "InvalidModificationError",
          "An m-line of a transceiver that is not stopped cannot be recycled",
        );
      }
    }
  }

  private liveTransportOf(media: MediaDescription) {
    return media.kind === "application"
      ? this.sctp.sctpTransport?.dtlsTransport
      : this.transceivers
          .getTransceivers()
          .find((t) => t.mid === media.rtp.muxId)?.dtlsTransport;
  }

  /**
   * Decides per transport whether the remote description keeps, replaces or rejects its DTLS association.
   * @see tests/issue/927.test.ts "a remote $type without a=fingerprint (bundlePolicy $bundlePolicy, DataChannel $dataChannel, ICE restart $restart) is rejected and the running association stays connected"
   * @see tests/issue/927.test.ts "a remote re-offer splitting an m-line out of BUNDLE with new ICE credentials and $change keeps the shared transport's association"
   */
  planDtlsAssociations(remoteSdp: SessionDescription) {
    const newAssociations = new Set<RTCDtlsTransport>();
    const owners =
      remoteSdp.type === "offer"
        ? this.topology.planPending(remoteSdp).owners
        : undefined;
    for (const media of remoteSdp.media) {
      if (media.port === 0) continue;
      if (this.topology.isBundledNonTag(remoteSdp, media.rtp.muxId)) {
        this.assertMemberFingerprintsOfTag(remoteSdp, media);
        continue;
      }
      const transport = this.liveTransportOf(media);
      if (!transport) continue;
      const mid = media.rtp.muxId ?? "";
      const prepared = this.negotiation.transportByMid.get(mid);
      const describesLiveTransport = owners
        ? !owners.has(mid) || owners.get(mid)!.reuse === transport
        : !prepared || prepared === transport;
      const decision = planDtlsAssociation(
        transport,
        media,
        remoteSdp.type,
        describesLiveTransport,
      );
      if (decision.kind === "reject") {
        throw createWebRtcDomException(
          "InvalidModificationError",
          decision.message,
        );
      }
      if (decision.kind === "newAssociation") newAssociations.add(transport);
    }
    return newAssociations;
  }

  /**
   * Rejects a BUNDLE member whose fingerprints differ from its tag's while the association runs.
   * @see tests/issue/927.test.ts "a BUNDLE member whose fingerprint differs from its tag's is rejected and the running association stays connected"
   */
  private assertMemberFingerprintsOfTag(
    remoteSdp: SessionDescription,
    media: MediaDescription,
  ) {
    const transport = this.liveTransportOf(media);
    if (
      !transport ||
      !media.dtlsParams ||
      !transport.hasRemoteParameters ||
      !["connecting", "connected"].includes(transport.state)
    ) {
      return;
    }
    const tagMid = this.topology.bundleTagOf(remoteSdp, media.rtp.muxId);
    const tag = remoteSdp.media.find((m) => m.rtp.muxId === tagMid);
    if (
      tag?.dtlsParams &&
      !sameFingerprintSet(
        tag.dtlsParams.fingerprints,
        media.dtlsParams.fingerprints,
      )
    ) {
      throw createWebRtcDomException(
        "InvalidModificationError",
        `The fingerprints of a BUNDLE member differ from its tag's on a ${transport.state} DTLS association`,
      );
    }
  }

  /**
   * Validates a remote description before any state changes. For an answer /
   * pranswer, the codecs of its audio / video m-lines are judged by
   * `planAnswerCodecs` (`TransceiverManager.planRemoteRtpCodecs`, whose
   * `resolveAnswerCodecs()` holds the acceptance rules), at the point the
   * first such m-line is checked; the plan it returns is the one the caller
   * applies, so validation and application cannot disagree.
   * @returns the DTLS transports that start a new association and the codec
   * plan of an answer / pranswer (`undefined` for an offer)
   */
  validateRemote(
    remoteSdp: SessionDescription,
    signalingState: RTCSignalingState,
    planAnswerCodecs?: () => Map<number, NegotiatedCodecs>,
  ): {
    newAssociations: Set<RTCDtlsTransport>;
    answerCodecPlan: Map<number, NegotiatedCodecs> | undefined;
  } {
    let answerCodecPlan: Map<number, NegotiatedCodecs> | undefined;
    const planAnswer = () => {
      if (remoteSdp.type === "offer" || !planAnswerCodecs) return;
      answerCodecPlan ??= planAnswerCodecs();
    };
    this.topology.assertAnswerKeepsSharedTransports(remoteSdp, signalingState);
    this.assertRecyclesOnlyStoppedMLines(remoteSdp);
    const newAssociations = this.planDtlsAssociations(remoteSdp);
    for (const [mediaIndex, media] of remoteSdp.media.entries()) {
      if (!["audio", "video", "application"].includes(media.kind)) {
        throw createWebRtcDomException(
          "OperationError",
          "Unsupported media kind",
        );
      }
      if (media.kind === "application" && media.port !== 0) {
        if (!media.sctpPort || media.sctpPort < 1 || media.sctpPort > 65535) {
          throw createWebRtcDomException("OperationError", "Invalid SCTP port");
        }
        // A description that replaces the DTLS association may change the sctp-port.
        // Test: tests/issue/927.test.ts "$direction handover to a peer with another sctp-port: the old SCTP association ends on the old port, the new one uses the new port"
        if (
          this.sctp.sctpRemotePort &&
          this.sctp.sctpRemotePort !== media.sctpPort &&
          !(
            this.sctp.sctpTransport &&
            newAssociations.has(this.sctp.sctpTransport.dtlsTransport)
          )
        ) {
          throw createWebRtcDomException(
            "InvalidModificationError",
            "Changing the port of an existing SCTP association is unsupported",
          );
        }
      }
      if (media.port !== 0 && media.kind !== "application") planAnswer();
      // An answer or pranswer keeps the DTLS role of a live association
      // (RFC 8842 section 5.5), including one a first negotiation connected
      // at its pranswer; only a new association, such as a BUNDLE split owner
      // prepared for this proposal, may take another role. A non-tag BUNDLE
      // member never sets a role, so it is not checked.
      if (media.port !== 0 && remoteSdp.type !== "offer") {
        const transport = this.liveTransportOf(media);
        const prepared = this.negotiation.transportByMid.get(
          media.rtp.muxId ?? "",
        );
        const bundledNonTag = this.topology.isBundledNonTag(
          remoteSdp,
          media.rtp.muxId,
        );
        const remoteRole = media.dtlsParams?.role;
        // An answer's `actpass` (invalid per RFC 5763 section 5) names no role;
        // werift keeps the role of a live association for it.
        if (
          !bundledNonTag &&
          remoteRole &&
          remoteRole !== "auto" &&
          transport &&
          // A new DTLS association may take the other role.
          // Test: tests/issue/927.test.ts "$direction handover to a peer with the same certificate that changes the setup role establishes a new association (RFC 8842 section 3.1)"
          !newAssociations.has(transport) &&
          ["connecting", "connected"].includes(transport.state) &&
          transport.role !== "auto" &&
          (!prepared || prepared === transport) &&
          (remoteRole === "client" ? "server" : "client") !== transport.role
        ) {
          throw createWebRtcDomException(
            "InvalidModificationError",
            "Changing the DTLS role of a connected association is unsupported",
          );
        }
      }
      if (
        media.port !== 0 &&
        this.sdp.pendingRemoteDescription?.type === "pranswer" &&
        !this.sdp.currentRemoteDescription
      ) {
        const provisional = this.sdp.pendingRemoteDescription.media[mediaIndex];
        const transport =
          media.kind === "application"
            ? this.sctp.sctpTransport?.dtlsTransport
            : this.transceivers
                .getTransceivers()
                .find((transceiver) => transceiver.mid === media.rtp.muxId)
                ?.dtlsTransport;
        if (
          transport?.state === "connected" &&
          provisional?.dtlsParams &&
          media.dtlsParams &&
          !sameFingerprintSet(
            provisional.dtlsParams.fingerprints,
            media.dtlsParams.fingerprints,
          )
        ) {
          throw createWebRtcDomException(
            "InvalidModificationError",
            "Changing the fingerprint of a provisional DTLS association is unsupported",
          );
        }
      }
    }
    if (
      remoteSdp.type === "answer" &&
      this.sctp.sctpTransport?.sctp?.associationState === SCTP_STATE.ESTABLISHED
    ) {
      const application = remoteSdp.media.find(
        (media) => media.kind === "application" && media.port !== 0,
      );
      if (application?.rtp.muxId) {
        const bundle = remoteSdp.group.find(
          (group) =>
            group.semantic === "BUNDLE" &&
            group.items.includes(application.rtp.muxId!),
        );
        const owner = bundle?.items[0] ?? application.rtp.muxId;
        const desired =
          this.negotiation.transportByMid.get(owner) ??
          this.transceivers
            .getTransceivers()
            .find((transceiver) => transceiver.mid === owner)?.dtlsTransport ??
          (this.sctp.sctpTransport.mid === owner
            ? this.sctp.sctpTransport.dtlsTransport
            : undefined);
        if (desired && desired !== this.sctp.sctpTransport.dtlsTransport) {
          throw createWebRtcDomException(
            "InvalidModificationError",
            "Moving a connected SCTP association to another DTLS transport is unsupported",
          );
        }
      }
    }

    if (remoteSdp.type === "offer") {
      // Checked before a replacement retires the previous pending offer.
      this.topology.assertPendingSctpBinding(remoteSdp);
    }
    planAnswer();
    return { newAssociations, answerCodecPlan };
  }
}
