import { isSupportedMediaKind } from "../const";
import { createWebRtcDomException } from "../errors";
import type { NegotiationTransaction } from "../negotiationTransaction";
import type { MediaDescription, SessionDescription } from "../sdp";
import type { SDPManager } from "../sdpManager";
import type { SecureTransportManager } from "../secureTransportManager";
import type { RTCDtlsTransport } from "../transport/dtls";
import type {
  RTCIceCandidate,
  RTCIceCandidateInit,
  RTCIceTransport,
} from "../transport/ice";
import type { RTCSignalingState } from "../types/domain";
import type { BundleTopology } from "./bundleTopology";

/**
 * The ICE generation of a candidate is its ufrag, given either as the
 * `usernameFragment` property or as the `ufrag` token of the candidate
 * string. Both forms route the same way; conflicting values are rejected.
 */
export function normalizeCandidateUfrag(
  message: RTCIceCandidate | RTCIceCandidateInit | null,
): RTCIceCandidate | RTCIceCandidateInit | null {
  if (!message) return message;
  const fromString = message.candidate?.match(/\bufrag\s+(\S+)/)?.[1];
  const fromProperty = message.usernameFragment ?? undefined;
  if (fromString && fromProperty && fromString !== fromProperty) {
    throw createWebRtcDomException(
      "OperationError",
      "Candidate ufrag does not match usernameFragment",
    );
  }
  if (!fromString || fromProperty) return message;
  const init = "toJSON" in message ? message.toJSON() : { ...message };
  return { ...init, usernameFragment: fromString };
}

/**
 * Pion (`ICECandidate.ToJSON()`) and SFUs built on it can send a candidate
 * without a recorded MID as `sdpMid: ""` with a numeric `sdpMLineIndex`. An empty
 * MID names no m-line (an RFC 5888 identification-tag is a non-empty token),
 * so werift resolves such a candidate by its `sdpMLineIndex`, as libwebrtc and
 * Firefox do for an empty MID. The W3C steps reject it with OperationError (a
 * non-null `sdpMid` that matches no m-line); werift keeps the
 * interoperable behavior and no upstream WPT subtest covers it (add a strict
 * wrapper in `tools/wpt-runner` if one appears).
 *
 * Only `""` with a numeric index is normalized: `""` without an index stays
 * an error, and a non-empty MID (even whitespace) is looked up as given. The
 * caller's object is not modified.
 */
export function normalizeEmptyCandidateMid(
  message: RTCIceCandidate | RTCIceCandidateInit | null,
): RTCIceCandidate | RTCIceCandidateInit | null {
  if (
    !message ||
    message.sdpMid !== "" ||
    typeof message.sdpMLineIndex !== "number"
  ) {
    return message;
  }
  const init = "toJSON" in message ? message.toJSON() : { ...message };
  return { ...init, sdpMid: null };
}

/**
 * Trickle ICE for remote candidates: routes each candidate or
 * end-of-candidates to the ICE generation (current or pending) of the m-line
 * it targets, records it in that SDP and hands it to the live, pending-only or
 * provisional checklist. Candidates added before any remote description wait
 * in a queue (werift convenience; the WPT runner keeps the strict rejection).
 *
 * - The generation is chosen by the ufrag of the m-line the candidate targets
 *   (`sdpMid`, else `sdpMLineIndex`): in a partial BUNDLE split one m-line can
 *   keep the current ufrag while another moves to a new one. An empty
 *   `sdpMid` with a numeric `sdpMLineIndex` (Pion) targets the m-line of the
 *   index; `addIceCandidate()` normalizes it with
 *   {@link normalizeEmptyCandidateMid} before queueing, so this choice and
 *   the m-line `SecureTransportManager` resolves always agree.
 * - During a remote re-offer, a candidate for an m-line whose ufrag is
 *   unchanged belongs to both the pending proposal and the live generation:
 *   it is recorded in both SDPs and handed to the live checklist once, and a
 *   rollback keeps it.
 * - End-of-candidates ends one generation (RFC 8838): every m-line sharing
 *   its transport and ufrag is marked complete, in the current or pending SDP,
 *   and a later candidate of it reaches neither an SDP nor a checklist. A
 *   pending restart ufrag on the same transport stays open; an m-line a
 *   proposal splits off stays open even with the same credentials (RFC 8839
 *   section 5.4).
 * - Queued candidates are checked against an incoming remote description
 *   before any state change; one it cannot place rejects
 *   setRemoteDescription and stays queued for a retry.
 * - Duplicates within a generation are idempotent; a callback of a retired
 *   generation cannot reach its replacement.
 * @internal
 */
export class RemoteCandidates {
  private readonly sdp: SDPManager;
  private readonly secure: SecureTransportManager;
  private readonly negotiation: NegotiationTransaction;
  private readonly topology: BundleTopology;
  private readonly host: {
    signalingState: () => RTCSignalingState;
    hasRemoteDescription: () => boolean;
  };

  /** Candidates added before a remote description was applied. */
  readonly queued: Array<RTCIceCandidate | RTCIceCandidateInit | null> = [];

  constructor(
    sdp: SDPManager,
    secure: SecureTransportManager,
    negotiation: NegotiationTransaction,
    topology: BundleTopology,
    host: {
      signalingState: () => RTCSignalingState;
      hasRemoteDescription: () => boolean;
    },
  ) {
    this.sdp = sdp;
    this.secure = secure;
    this.negotiation = negotiation;
    this.topology = topology;
    this.host = host;
  }

  /** Route a trickled candidate or end-of-candidates to its ICE generation. */
  async apply(candidateMessage: RTCIceCandidate | RTCIceCandidateInit | null) {
    const current = this.sdp.currentRemoteDescription;
    const pending = this.sdp.pendingRemoteDescription;
    const ufrag = candidateMessage?.usernameFragment;
    // The generation is decided by the m-line the candidate targets: with a
    // partial BUNDLE split one m-line may keep the current ufrag while another
    // moves to a new one within the same pending description.
    const sdpMid = candidateMessage?.sdpMid;
    const sdpMLineIndex = candidateMessage?.sdpMLineIndex;
    const targetMedia = (description: SessionDescription) =>
      typeof sdpMid === "string"
        ? description.media.filter((media) => media.rtp.muxId === sdpMid)
        : typeof sdpMLineIndex === "number"
          ? description.media.slice(sdpMLineIndex, sdpMLineIndex + 1)
          : description.media;
    const matchesUfrag = (description: SessionDescription) =>
      targetMedia(description).some(
        (media) => media.iceParams?.usernameFragment === ufrag,
      );
    const sdp =
      ufrag &&
      current &&
      matchesUfrag(current) &&
      (!pending || !matchesUfrag(pending))
        ? current
        : (pending ?? current);
    if (!sdp) {
      return;
    }
    // A new remote generation is only a proposal during a re-offer. Keep its
    // trickle data in the pending SDP until the final answer activates it.
    const stageOnly =
      sdp === pending &&
      !!current &&
      (pending?.type === "offer" || pending?.type === "pranswer");
    const appliedCandidate = await this.secure.addIceCandidate(
      sdp,
      candidateMessage,
      !stageOnly,
    );
    const remoteDescription = sdp;
    if (!remoteDescription || !appliedCandidate) {
      return;
    }
    if (stageOnly) {
      const carrierMids =
        appliedCandidate.kind === "candidate" && appliedCandidate.alreadyShared
          ? []
          : appliedCandidate.mediaIndices.map((index) =>
              this.carrierMidOf(
                remoteDescription,
                remoteDescription.media[index],
              ),
            );
      const targets = new Set(
        carrierMids
          .map((mid) => this.negotiation.transportByMid.get(mid))
          .filter(
            (transport): transport is RTCDtlsTransport =>
              !!transport &&
              this.negotiation.isPendingOnlyTransport(
                transport.iceTransport.id,
              ),
          ),
      );
      for (const transport of targets) {
        transport.iceTransport.deliverRemoteCandidate(
          appliedCandidate.kind === "end-of-candidates"
            ? undefined
            : appliedCandidate.candidate,
        );
      }
      if (current) {
        await this.deliverSameGenerationCandidate(
          remoteDescription,
          current,
          appliedCandidate,
        );
      }
      if (
        this.host.signalingState() === "have-local-pranswer" ||
        this.host.signalingState() === "have-remote-pranswer"
      ) {
        const provisional = new Set(
          carrierMids
            .map(
              (mid) => this.topology.currentTransportForMid(mid)?.iceTransport,
            )
            .filter(
              (transport): transport is RTCIceTransport =>
                !!transport?.hasStagedRestart &&
                !this.negotiation.isPendingOnlyTransport(transport.id),
            ),
        );
        for (const transport of provisional) {
          transport.deliverProvisionalRemoteCandidate(
            appliedCandidate.kind === "end-of-candidates"
              ? undefined
              : appliedCandidate.candidate,
          );
        }
      }
    }

    if (appliedCandidate.kind === "end-of-candidates") {
      for (const mediaIndex of appliedCandidate.mediaIndices) {
        const media = remoteDescription.media[mediaIndex];
        if (media) {
          media.iceCandidatesComplete = true;
        }
      }
      // A pending SDP becomes current at the answer, so it is aligned too.
      this.completeSharedTransportMedia(
        remoteDescription,
        appliedCandidate.mediaIndices,
      );
      return;
    }

    for (const mediaIndex of appliedCandidate.mediaIndices) {
      const media = remoteDescription.media[mediaIndex];
      if (!media) {
        continue;
      }
      media.iceCandidates.push(appliedCandidate.candidate);
    }
  }

  /**
   * MID of the m-line whose transport takes the candidates of `media`
   * (`candidateCarrierOf`), `""` when no transport does.
   */
  private carrierMidOf(
    description: SessionDescription,
    media: MediaDescription | undefined,
  ) {
    const carrier = media && this.secure.candidateCarrier(description, media);
    return carrier?.rtp.muxId ?? "";
  }

  /**
   * A re-offer or pranswer that keeps the current transports may still carry
   * new candidates or end-of-candidates for an m-line whose ufrag is
   * unchanged. They belong to the live generation too, so they reach the live
   * checklist and the current SDP (once, and not after its end-of-candidates),
   * exactly like trickled ones. A pending-only transport receives its own.
   */
  async deliverSameGenerationDescription(proposal: SessionDescription) {
    const current = this.sdp.currentRemoteDescription;
    if (!current) return;
    const shared = [...proposal.media.entries()].filter(([, media]) => {
      const mid = this.carrierMidOf(proposal, media);
      if (isSupportedMediaKind(media.kind) ? media.port === 0 : !mid) {
        return false;
      }
      const prepared = this.negotiation.transportByMid.get(mid);
      return !(
        prepared &&
        this.negotiation.isPendingOnlyTransport(prepared.iceTransport.id)
      );
    });
    // Candidates first (a non-tag BUNDLE member carries none of its own),
    // then end-of-candidates from any m-line, since it ends the shared
    // generation for the whole group.
    for (const [index, media] of shared) {
      if (
        isSupportedMediaKind(media.kind) &&
        this.topology.isBundledNonTag(proposal, media.rtp.muxId)
      ) {
        continue;
      }
      for (const candidate of media.iceCandidates) {
        await this.deliverSameGenerationCandidate(proposal, current, {
          kind: "candidate",
          candidate,
          mediaIndices: [index],
          alreadyShared: false,
        });
      }
    }
    for (const [index, media] of shared) {
      if (!media.iceCandidatesComplete) continue;
      await this.deliverSameGenerationCandidate(proposal, current, {
        kind: "end-of-candidates",
        mediaIndices: [index],
      });
    }
  }

  /**
   * End-of-candidates ends an ICE generation on its transport, not one
   * m-line: every m-line of `sdp` on the same finished transport with the
   * same ufrag as `completed` (the rest of its BUNDLE group) is marked
   * complete, so the SDP never promises more candidates to it.
   */
  completeSharedTransportMedia(sdp: SessionDescription, completed: number[]) {
    const current = this.sdp.currentRemoteDescription;
    if (sdp === current) {
      // The current description is laid out on the committed transports:
      // only the live generation that ended on a transport counts (a pending
      // restart ufrag on the same transport is still open).
      const transportFor = (media: MediaDescription | undefined) =>
        this.topology.liveTransportForMid(this.carrierMidOf(sdp, media))
          ?.iceTransport;
      const ended = completed.flatMap((index) => {
        const media = sdp.media[index];
        const transport = transportFor(media);
        const ufrag = media?.iceParams?.usernameFragment;
        return transport?.connection.remoteCandidatesEnd &&
          transport.connection.remoteUsername === ufrag
          ? [{ transport, ufrag }]
          : [];
      });
      for (const media of sdp.media) {
        const transport = transportFor(media);
        if (
          ended.some(
            (generation) =>
              generation.transport === transport &&
              generation.ufrag === media.iceParams?.usernameFragment,
          )
        ) {
          media.iceCandidatesComplete = true;
        }
      }
      return;
    }
    // A pending proposal: a generation is identified by the proposal's own
    // BUNDLE ownership (the group tag, or the m-line itself) and ufrag, so an
    // m-line the proposal splits off stays open even with the same
    // credentials (RFC 8839 section 5.4), before any transport is prepared.
    const ownerIn = (description: SessionDescription, mid: string) =>
      this.topology.bundleTagOf(description, mid) ?? mid;
    const keyOf = (media: SessionDescription["media"][number]) =>
      `${ownerIn(sdp, media.rtp.muxId ?? "")}\u0000${media.iceParams?.usernameFragment ?? ""}`;
    const ended = new Set<string>();
    for (const index of completed) {
      const media = sdp.media[index];
      const mid = media?.rtp.muxId;
      const ufrag = media?.iceParams?.usernameFragment;
      if (!media || !mid || !ufrag) continue;
      // Its end-of-candidates arrived for this proposal, or the proposal
      // repeats a live generation that already ended, on an m-line it keeps
      // with the same owner.
      const live = this.topology.liveTransportForMid(mid)?.iceTransport;
      const repeatsEndedLive =
        !!current &&
        ownerIn(current, mid) === ownerIn(sdp, mid) &&
        !!live?.connection.remoteCandidatesEnd &&
        live.connection.remoteUsername === ufrag;
      if (media.iceCandidatesComplete || repeatsEndedLive) {
        ended.add(keyOf(media));
      }
    }
    for (const media of sdp.media) {
      if (ended.has(keyOf(media))) media.iceCandidatesComplete = true;
    }
  }

  /**
   * A candidate trickled for a pending re-offer whose m-line keeps the current
   * ufrag belongs to the live ICE generation as well. Besides the pending SDP,
   * it is recorded in the current SDP and handed to the live checklist once,
   * so the committed session can use it while the proposal is pending.
   *
   * One on an m-line of an unsupported media type belongs to the generation of
   * its carrier (`candidateCarrierOf`); it is recorded on its own m-line, or
   * on the carrier's when the current session does not have that m-line.
   */
  private async deliverSameGenerationCandidate(
    pending: SessionDescription,
    current: SessionDescription,
    applied: NonNullable<
      Awaited<ReturnType<SecureTransportManager["addIceCandidate"]>>
    >,
  ) {
    for (const index of applied.mediaIndices) {
      const proposed = pending.media[index];
      const mid = this.carrierMidOf(pending, proposed);
      const ufrag = proposed?.iceParams?.usernameFragment;
      const currentMedia = mid
        ? current.media.find((media) => media.rtp.muxId === mid)
        : undefined;
      const iceTransport = mid
        ? this.topology.currentTransportForMid(mid)?.iceTransport
        : undefined;
      if (
        !ufrag ||
        !currentMedia ||
        currentMedia.iceParams?.usernameFragment !== ufrag ||
        !iceTransport ||
        this.negotiation.isPendingOnlyTransport(iceTransport.id) ||
        iceTransport.connection.remoteUsername !== ufrag ||
        // RFC 8838: a generation that signalled end-of-candidates is complete,
        // whichever BUNDLE m-line of the shared transport carried it.
        currentMedia.iceCandidatesComplete ||
        iceTransport.connection.remoteCandidatesEnd
      ) {
        continue;
      }
      if (applied.kind === "end-of-candidates") {
        currentMedia.iceCandidatesComplete = true;
        iceTransport.deliverRemoteCandidate(undefined);
        this.completeSharedTransportMedia(current, [
          current.media.indexOf(currentMedia),
        ]);
        continue;
      }
      const text = applied.candidate.toJSON().candidate;
      const recorded =
        current.media.find(
          (media) =>
            media.rtp.muxId === proposed.rtp.muxId &&
            media.iceParams?.usernameFragment === ufrag,
        ) ?? currentMedia;
      if (
        recorded.iceCandidates.some(
          (existing) => existing.toJSON().candidate === text,
        )
      ) {
        continue;
      }
      recorded.iceCandidates.push(applied.candidate);
      if (
        this.secure.isCandidateAlreadyShared(
          current,
          recorded,
          applied.candidate,
        )
      ) {
        continue;
      }
      iceTransport.deliverRemoteCandidate(applied.candidate);
    }
  }

  /**
   * Candidates queued before any remote description are checked against the
   * description during validation, so a bad one rejects setRemoteDescription
   * before any state changes and before any application event fires. The rejected
   * candidates leave the queue: their addIceCandidate already resolved, and a
   * retry of the same description must not fail on them again.
   */
  async validateQueued(sdp: SessionDescription) {
    let firstError: unknown;
    for (const candidate of [...this.queued]) {
      try {
        await this.secure.addIceCandidate(sdp, candidate ?? null, false);
      } catch (error) {
        firstError ??= error;
        this.queued.splice(this.queued.indexOf(candidate), 1);
      }
    }
    if (firstError) throw firstError;
  }

  /** Apply the queued candidates once a remote description exists. */
  async flushQueued() {
    while (this.queued.length > 0 && this.host.hasRemoteDescription()) {
      const candidate = this.queued.shift();
      await this.apply(candidate ?? null);
    }
  }
}
