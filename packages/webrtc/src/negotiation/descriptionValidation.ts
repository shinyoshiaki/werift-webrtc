import { SCTP_STATE } from "../../../sctp/src";
import type { PeerConfig } from "../api/peerConfig";
import { createWebRtcDomException } from "../errors";
import { negotiateRemoteCodecs, type TransceiverManager } from "../media";
import type { NegotiationTransaction } from "../negotiationTransaction";
import type { SctpTransportManager } from "../sctpManager";
import type { MediaDescription, SessionDescription } from "../sdp";
import type { SDPManager } from "../sdpManager";
import type { RTCDtlsTransport } from "../transport/dtls";
import { sameFingerprintSet } from "../transport/dtls-fingerprint";
import type { RTCSignalingState } from "../types/domain";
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
        // The answer to an offer that starts a new association (RFC 8842
        // section 3.1) takes the role of a new one.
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

  /**
   * The live transport an m-line of a remote description describes: the
   * SCTP transport's for `m=application`, else that of the transceiver with
   * its MID.
   */
  private liveTransportOf(media: MediaDescription) {
    return media.kind === "application"
      ? this.sctp.sctpTransport?.dtlsTransport
      : this.transceivers
          .getTransceivers()
          .find((t) => t.mid === media.rtp.muxId)?.dtlsTransport;
  }

  /**
   * Decide, per transport, whether the remote description keeps its DTLS
   * association or starts a new one (`planDtlsAssociation`), and reject a
   * fingerprint change it cannot apply. Only the m-line that carries a
   * transport's parameters counts (a BUNDLE tag, or an m-line outside
   * BUNDLE), and only for the live transport it stays the parameter source
   * of (`describesLiveTransport`): an m-line that moves to another transport
   * (split out of its group, the tag of a new group) gets a new transport
   * with its own fingerprints and changes nothing on the live one. The
   * comparison is against the live association; validateRemote decides once
   * and the staging reuses the result.
   * Returns the transports that start a new association.
   */
  planDtlsAssociations(remoteSdp: SessionDescription) {
    const newAssociations = new Set<RTCDtlsTransport>();
    // A remote offer's owners as the topology will prepare them (each keeps
    // its live transport unless another owner took it first, see
    // `BundleTopology.planPending`); an answer's are already prepared.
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
   * A BUNDLE member m-line does not carry its transport's parameters (the
   * tag does), but on a running association its fingerprints must still be
   * the tag's: a member with other or no fingerprints was rejected before
   * RFC 8842 handovers were supported, and still is.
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
   * Validates a remote description before anything changes. Returns the
   * transports whose DTLS association it replaces at its commit
   * (`planDtlsAssociations`), decided once here so the staging after an
   * implicit rollback or a replacement uses the same result.
   */
  validateRemote(
    remoteSdp: SessionDescription,
    signalingState: RTCSignalingState,
  ) {
    this.sdp.validateRemoteDescription(remoteSdp);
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
        // A new DTLS association carries a new SCTP association, which may
        // use another port.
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
      if (
        remoteSdp.type !== "offer" &&
        media.port !== 0 &&
        media.kind !== "application" &&
        negotiateRemoteCodecs(
          this.transceivers
            .getTransceivers()
            .find((transceiver) => transceiver.mid === media.rtp.muxId)
            ?.pendingLocalOfferCodecs ?? this.localCodecsFor(media),
          media,
        ).length === 0
      ) {
        throw createWebRtcDomException(
          "InvalidAccessError",
          "No supported codec in answer",
        );
      }
      // An answer or pranswer keeps the DTLS role of a live association
      // (RFC 8842 section 5.5), including one a first negotiation connected
      // at its pranswer; only a new association, such as a BUNDLE split owner
      // prepared for this proposal or one whose fingerprints and ICE
      // credentials changed (section 3.1), may take another role. A non-tag
      // BUNDLE member never sets a role, so it is not checked.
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
    return { newAssociations };
  }

  /**
   * Local codecs an answer m-line without a recorded local offer is checked
   * against: the configured codecs (a sender track's codec is not adopted).
   */
  private localCodecsFor(media: MediaDescription) {
    return this.config.codecs[media.kind as "audio" | "video"] ?? [];
  }
}
