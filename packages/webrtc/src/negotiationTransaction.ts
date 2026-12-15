import type { RTCRtpTransceiver, RtpRouter, TransceiverManager } from "./media";
import type {
  RouterSnapshot,
  TransceiverNegotiationState,
  TransceiversNegotiationState,
} from "./negotiation/internalState";
import {
  livePairingState,
  livePairingView,
  type PairingState,
  type PairingView,
} from "./negotiation/transceiverPairing";
import type { SctpNegotiationState, SctpTransportManager } from "./sctpManager";
import type { SessionDescription } from "./sdp";
import type { SDPManager } from "./sdpManager";
import type { RTCDtlsTransport } from "./transport/dtls";
import type { RTCSctpTransport } from "./transport/sctp";

/**
 * The reversible state of a negotiation. Each component captures and restores
 * its own part, so a new piece of state is added where it lives (its
 * `snapshot*` / `restore*` pair), not here.
 * @internal
 */
type Baseline = {
  transceivers: TransceiversNegotiationState;
  routes: RouterSnapshot;
  sctp: SctpNegotiationState;
};

/**
 * Resources a pending proposal created or prepared. They belong to the
 * proposal: replacement and rollback drop them, a checkpoint copies them.
 */
class ProposalResources {
  /** Transceivers a remote offer created. */
  readonly remoteCreated = new Set<RTCRtpTransceiver>();
  /** Transceivers whose m-line a remote offer recycled with a new MID. */
  readonly displaced = new Set<RTCRtpTransceiver>();
  /** Transport each MID uses under the proposal (BUNDLE topology). */
  readonly prepared = new Map<string, RTCDtlsTransport>();
  /** Prepared transports no live binding uses yet. */
  readonly pendingOnly = new Set<RTCDtlsTransport>();
  /** Transports a remote offer created to own a BUNDLE group or an m-line. */
  readonly owners = new Set<RTCDtlsTransport>();
  /** Pending-only transports whose candidates were already emitted. */
  readonly emittedCandidates = new Set<string>();
  /** @see tests/transport/iceGatheringCompletion.test.ts "a rollback and a commit release what a standard offer announced for a new BUNDLE owner" */
  readonly trickling = new Set<string>();
  /** @see tests/transport/iceGatheringCompletion.test.ts "a rollback and a commit release what a standard offer announced for a new BUNDLE owner" */
  readonly heldGatheringEvents = new Map<string, (() => void)[]>();
  /**
   * Live transports whose DTLS association the proposal replaces (RFC 8842
   * section 3.1, `planDtlsAssociation`); the final answer's commit starts
   * the new association.
   */
  readonly newDtlsAssociations = new Set<RTCDtlsTransport>();
  /** The description the transports were prepared for. */
  preparedFor?: SessionDescription;

  /** Transports that only this proposal holds. */
  get speculativeTransports() {
    return [...this.pendingOnly, ...this.owners];
  }

  clear() {
    this.assign(new ProposalResources());
  }

  copy() {
    const copy = new ProposalResources();
    copy.assign(this);
    return copy;
  }

  assign(source: ProposalResources) {
    replaceSet(this.remoteCreated, source.remoteCreated);
    replaceSet(this.displaced, source.displaced);
    replaceSet(this.pendingOnly, source.pendingOnly);
    replaceSet(this.owners, source.owners);
    replaceSet(this.emittedCandidates, source.emittedCandidates);
    replaceSet(this.trickling, source.trickling);
    replaceSet(this.newDtlsAssociations, source.newDtlsAssociations);
    this.heldGatheringEvents.clear();
    for (const [id, events] of source.heldGatheringEvents) {
      this.heldGatheringEvents.set(id, [...events]);
    }
    this.prepared.clear();
    for (const [mid, transport] of source.prepared) {
      this.prepared.set(mid, transport);
    }
    this.preparedFor = source.preparedFor;
  }
}

/** @internal */
export type NegotiationCheckpoint = {
  state: Baseline;
  resources: ProposalResources;
};

/** The DTLS transports a baseline binds (transceivers and SCTP). */
function baselineTransports(baseline: Baseline | undefined) {
  if (!baseline) return [];
  return [
    ...[...baseline.transceivers.states.values()].map(
      ({ transceiver }) => transceiver.dtlsTransport,
    ),
    baseline.sctp.dtlsTransport,
  ].filter((transport): transport is RTCDtlsTransport => !!transport);
}

function replaceSet<T>(target: Set<T>, source: Iterable<T>) {
  const values = [...source];
  target.clear();
  for (const value of values) target.add(value);
}

/** Remote ufrags of retired generations kept to reject late callbacks. */
const RETIRED_UFRAG_HISTORY = 64;

/**
 * One owner for the reversible metadata of a PeerConnection negotiation.
 *
 * Invariant: the last pair of descriptions that reached `stable` is
 * **current**. Its RTP routes, BUNDLE owners, ICE selected pair, DTLS session
 * and SCTP association stay usable while another negotiation is pending.
 * Packet-driven state (counters, consent, retransmission) belongs to the live
 * transport and is never part of a snapshot.
 *
 * An applied offer opens the transaction. The state before it is the
 * **rollback baseline**, captured once (first wins): a replacement offer or
 * pranswer replaces only the **pending** proposal and its resources
 * (`ProposalResources`, candidate buckets, provisional routes, new SCTP
 * associations). The final answer is the only commit boundary; a pranswer may
 * run provisional traffic without changing the current pair. An event already
 * delivered to the application (track, candidate, DataChannel) is never
 * retracted, and a repeated description does not deliver it again.
 *
 * Phases (owned here, driven by RTCPeerConnection):
 *
 * | Phase | Rule |
 * | --- | --- |
 * | begin | Capture the baseline once. `createOffer` in stable only records the snapshot its `setLocalDescription` adopts (`snapshotForOffer`); a remote offer captures its own. |
 * | replace/update | Retire the previous proposal's pending-only resources and candidate buckets; keep the baseline and the delivered-event history. A byte-identical description is idempotent. |
 * | validate | Every check (signaling transition, MIDs, BUNDLE, codecs, ICE credentials, DTLS fingerprint and role, SCTP port) runs before any live mutation (`DescriptionValidation`); a failure leaves the previous pending and current state untouched. |
 * | prepare | New transports and media objects are allocated under the proposal; a failure stops only what it allocated. |
 * | commit | Final answer only: switch BUNDLE routing, ICE generation, DTLS parameters (or the DTLS association a staged handover replaces, with its SCTP association), SCTP binding and RTP/router, then publish the current descriptions and `stable`. Every known failure is rejected by validation before any of it; should an unexpected failure still follow a DTLS association switch, the description rejects but the replaced association (whose peer already got its SCTP ABORT and close_notify) is not restored. Asynchronous connect work (the new handshake included) starts afterwards. |
 * | rollback | Stop provisional communication, drop pending candidates and resources, restore the baseline and publish `stable`. Rolling back a first negotiation resets the connection states to `new`. |
 * | cleanup | Stop orphan proposal resources; a transport created during the transaction that no binding holds at commit stops. |
 *
 * Signaling transitions (JSEP 3.2; `have-remote-pranswer` also accepts a
 * replacement local offer, which first rolls back the remote pranswer):
 *
 * | State | Local input | Remote input |
 * | --- | --- | --- |
 * | stable | offer → have-local-offer | offer → have-remote-offer |
 * | have-local-offer | offer, rollback → stable | pranswer → have-remote-pranswer; answer → stable; offer → implicit rollback, have-remote-offer |
 * | have-remote-offer | pranswer → have-local-pranswer; answer → stable | offer; rollback → stable |
 * | have-local-pranswer | pranswer; answer → stable | rollback → stable; offer → implicit rollback, have-remote-offer |
 * | have-remote-pranswer | rollback → stable; offer → have-local-offer | pranswer; answer → stable |
 *
 * What a pending proposal may change, per subsystem (K = final answer
 * commit, R = rollback):
 *
 * - RTP / router: new routing keys at once, conflicting ones staged until K
 *   (`RtpRouter`); codec and direction of current m-lines follow the
 *   effective-value rules. R restores the baseline tables.
 * - RID m-line FID table (`RTCRtpReceiver.ridFidMediaByRtx`, the
 *   `a=ssrc-group:FID` of an m-line the remote sends by RID; no SSRC track or
 *   media route comes from it). Pending: a new pair applies at once; one that
 *   changes a current pair or takes an RTX SSRC bound from a repaired RID is
 *   staged
 *   (tests/media/firefoxSimulcastSsrc.test.ts "保留中の offer が同じ RTX SSRC に別の FID 媒体 SSRC を割り当てても、現行セッションの RTX は復元され、rollback 後も元の対応に戻る";
 *   tests/media/firefoxSimulcastSsrc.test.ts "現行通信が repaired RID で RID high に学習した RTX SSRC を、保留中の offer が RID low の FID に記載しても、確定まで high の RTX は復元され、rollback 後も復元される").
 *   K replaces the table as a whole
 *   (tests/media/firefoxSimulcastSsrc.test.ts "pranswer を 2 回適用してから answer で確定しても、FID 表は最後の answer の組だけになり、repaired RID のない RTX はその組で復元される";
 *   tests/media/firefoxSimulcastSsrc.test.ts "再 offer が FID の組を外して確定したら、repaired RID のない RTX はその組で復元されない"),
 *   drops the repaired-RID binding of each changed pair
 *   (tests/media/firefoxSimulcastSsrc.test.ts "repaired RID で結合を学習した後に FID が加わり、さらに FID の媒体 SSRC が変わって確定しても、新しい媒体を学習するまでは旧媒体の欠落を復元しない")
 *   and the router route of each removed pair
 *   (tests/media/firefoxSimulcastRepairedRidRoute.test.ts "確定で FID の組が外れた RTX SSRC を BUNDLE の別 m-line が MID と repaired RID 付きで使うと、その m-line の RID のトラックへ復元される").
 *   R restores table and routes
 *   (tests/media/firefoxSimulcastSsrc.test.ts "保留中の offer だけが記述した FID の RTX SSRC は、rollback で経路ごと元に戻る").
 *   Orderings: tests/media/firefoxSimulcastFidMatrix.test.ts "simulcast (RID) RTX restore across FID changes (ordering matrix)".
 * - Codecs: every offer lists what each transceiver can use now, whatever
 *   the last answer kept, and the negotiated codecs as negotiated (payload
 *   type, fmtp, rtcp-fb; paired with the configured codecs by the rule
 *   negotiation uses, `pairCodecs`: the same format first, then the same
 *   MIME type)
 *   (`TransceiverManager.resolveOfferCodecs`, issue 818). The negotiated
 *   codecs stay in it whatever the direction is now (`direction`,
 *   `removeTrack()` never take one off the m-line; only an answer does), and
 *   preferences and a fixed source narrow them too. `createOffer` and
 *   applying the local offer leave `transceiver.codecs` (the negotiated
 *   codecs that the sender, receiver and router use) unchanged; the answer
 *   (or pranswer) to it replaces them, and R restores them.
 * - BUNDLE: current owners keep their transports; a changed topology gets
 *   transports prepared for the proposal and switches at K (`BundleTopology`).
 * - ICE: a restart is staged on the live transport, with a provisional
 *   generation during a pranswer (`RTCIceTransport`); K switches, R drops it.
 * - DTLS: the current session and role are kept; only a new association (a
 *   BUNDLE split owner) handshakes during the proposal. A remote offer or
 *   answer whose fingerprints and remote ICE credentials both changed on a
 *   live transport (RFC 8842 section 3.1, a handover to another peer;
 *   `planDtlsAssociation`) is staged (`stageNewDtlsAssociations`) and
 *   replaces the association at K on the same `RTCDtlsTransport`
 *   (`beginNewAssociation`: the old socket says close_notify to the old peer and
 *   goes, with the SRTP keys and authentication,
 *   the transport is `connecting` and the connect after K runs the new
 *   handshake); the answer to such an offer takes the role of a new
 *   association. A pending offer, R and a rejected description change
 *   nothing of the current association; a fingerprint change without new
 *   remote ICE credentials, or in a pranswer, is rejected in validate
 *   (tests/issue/927.test.ts).
 * - SCTP: the current association stays live; a new pending association may
 *   run at a pranswer and closes on R. A port change or move of an
 *   established association is rejected in validate, unless its DTLS
 *   association is replaced: then K ends it (its channels close; the ABORT
 *   goes to the old peer over the pair pinned before the ICE change, never to
 *   the new one) and a new one starts with the new port once the
 *   new DTLS association connects (`resetForNewDtlsAssociation`). In-band DataChannel
 *   stream IDs are reserved from the DTLS role as soon as a pranswer or
 *   answer decides it (before its promise resolves); R gives back the IDs
 *   of channels whose DCEP OPEN was not sent (`SctpTransportManager`;
 *   test: tests/issue/815.test.ts "a rollback gives back the IDs a pranswer reserved").
 * - Candidates / end-of-candidates: kept per generation (ufrag) and per
 *   proposal; replacement and R drop the pending buckets
 *   (`RemoteCandidates`).
 *
 * Which description each live value follows while pending (current,
 * provisional at a pranswer, both, or reject) is tabulated and checked by
 * `expectedLive` and `assertNegotiationInvariants` in
 * tests/negotiation/harness/negotiationTransactionUtils.ts.
 *
 * A remote offer pairs its m-lines with transceivers after its implicit
 * rollback, replacement or unapplied-createOffer revert, but resolves codecs
 * before them (a rejected proposal must leave the old transaction):
 * `pairingViewForRemoteOffer` gives the codec plan the transceiver state the
 * association will see, so both pair every m-line with the same transceiver
 * (a local `addTransceiver()` one that only the rolled-back local offer gave
 * the remote MID is not paired by either).
 *
 * Each component owns the snapshot of its reversible state and the rule for
 * restoring it; this class only composes them. Add new negotiation state to
 * its component's pair:
 *
 * | Component | Snapshot / restore | Kept across rollback |
 * | --- | --- | --- |
 * | `RTCRtpTransceiver` (with sender, receiver) | `snapshotNegotiationState` / `restoreNegotiationState` | an application `stop()` made during the transaction |
 * | `RTCRtpReceiver` | `snapshotNegotiationState` / `restoreNegotiationState` | SSRCs learned from RID packets whose track survives; one packets dropped after the baseline (retired by a media SSRC change of its RID, or evicted) is not restored |
 * | `TransceiverManager` | `snapshotNegotiationState` / `restoreNegotiationState` | transceivers the application uses (`heldByApplication`: one `addTrack()` attached a track to, also after the track was detached, or whose sender has a track); what created each transceiver (`createdBy`), except that a kept remote one `addTrack()` reused becomes `addTrack` |
 * | `RtpRouter` | `snapshotRoutes` / `restoreRoutes` | packet-learned SSRC routes (one packets dropped after the baseline is not restored), every live sender's route |
 * | `SctpTransportManager` | `snapshotNegotiationState` / `restoreNegotiationState` | an application-created SCTP transport (a pending-only association is replaced by an unstarted one) and its channels whose DCEP OPEN was not sent (their reserved stream ID is released) |
 * @internal
 */
export class NegotiationTransaction {
  private readonly sdp: SDPManager;
  private readonly transceivers: TransceiverManager;
  private readonly router: RtpRouter;
  private readonly sctp: SctpTransportManager;

  private baseline?: Baseline;
  private offerSnapshot?: Baseline;
  private readonly resources = new ProposalResources();
  private readonly retiredRemoteUfrags = new Set<string>();
  /**
   * Transports created since the last commit. One that no binding holds at
   * commit (e.g. a data channel's own transport that BUNDLE replaced) stops.
   */
  private readonly createdTransports = new Set<RTCDtlsTransport>();
  /** Negotiation state of each transceiver a remote offer created, at creation. */
  private readonly createdStates = new WeakMap<
    RTCRtpTransceiver,
    TransceiverNegotiationState
  >();
  private revision = 0;
  private phase:
    | "idle"
    | "pending"
    | "validating"
    | "preparing"
    | "committing" = "idle";

  constructor(
    sdp: SDPManager,
    transceivers: TransceiverManager,
    router: RtpRouter,
    sctp: SctpTransportManager,
  ) {
    this.sdp = sdp;
    this.transceivers = transceivers;
    this.router = router;
    this.sctp = sctp;
  }

  // # lifecycle

  /**
   * `createOffer` in stable records the baseline it would roll back to, but
   * does not open a transaction: nothing is pending until the offer is set.
   */
  snapshotForOffer() {
    if (this.baseline) return;
    const fresh = this.capture();
    if (!this.offerSnapshot) {
      this.offerSnapshot = fresh;
      return;
    }
    // Earlier createOffer calls were not applied: keep the state from before
    // the first of them (their MIDs and m-line indexes are not negotiated),
    // and only add transceivers the application created since.
    const { order, states } = this.offerSnapshot.transceivers;
    for (const [transceiver, state] of fresh.transceivers.states) {
      if (!states.has(transceiver)) {
        states.set(transceiver, state);
        order.push(transceiver);
      }
    }
  }

  /**
   * Open the transaction when a description is applied. A local offer uses
   * the snapshot taken by the `createOffer` that produced it, so MIDs that
   * createOffer assigned revert on rollback; anything else captures now.
   */
  begin({ fromCreatedOffer = false }: { fromCreatedOffer?: boolean } = {}) {
    if (!this.baseline && !fromCreatedOffer && this.offerSnapshot) {
      // When a remote offer opens the transaction instead, what an unapplied
      // createOffer associated goes back first.
      this.transceivers.revertUnappliedAssociations(
        this.offerSnapshot.transceivers,
      );
      this.sctp.revertUnappliedAssociation(this.offerSnapshot.sctp);
    }
    if (!this.baseline) {
      this.baseline =
        (fromCreatedOffer ? this.offerSnapshot : undefined) ?? this.capture();
    }
    this.offerSnapshot = undefined;
    this.revision++;
    this.phase = "pending";
    return this.revision;
  }

  /** A description was applied without committing: the proposal is pending. */
  settle() {
    if (this.baseline) this.phase = "pending";
  }

  validate() {
    this.phase = "validating";
  }

  prepare() {
    this.phase = "preparing";
  }

  async commit() {
    this.phase = "committing";
    // Routes and decode entries a pending proposal could not take from the
    // current session switch now, together with the descriptions.
    this.router.commitStaged();
    for (const transceiver of this.transceivers.getTransceivers()) {
      transceiver.receiver.commitStagedReceive();
    }
    // (tests/media/firefoxSimulcastRepairedRidRoute.test.ts "確定で FID の組が外れた RTX SSRC を BUNDLE の別 m-line が MID と repaired RID 付きで使うと、その m-line の RID のトラックへ復元される")
    this.router.releaseDroppedFidRtx();
    this.transceivers.notifyCommittedRemoteTracks();
    // The recycling offer is final: the displaced transceiver stops for good.
    for (const transceiver of this.resources.displaced) {
      if (!transceiver.stopped) continue;
      transceiver.setCurrentDirection("stopped");
      transceiver.receiver.stop();
      transceiver.sender.stop();
    }
    // Every transport the previous session or this transaction used is a
    // candidate; those no live binding holds after the commit stop.
    const candidates = new Set(this.createdTransports);
    for (const { transceiver } of this.baseline?.transceivers.states.values() ??
      []) {
      candidates.add(transceiver.dtlsTransport);
    }
    if (this.baseline?.sctp.dtlsTransport) {
      candidates.add(this.baseline.sctp.dtlsTransport);
    }
    this.createdTransports.clear();
    this.cleanup();
    const inUse = this.transportsInUse({ includeStopped: false });
    await Promise.all(
      [...candidates]
        .filter((transport) => !inUse.has(transport))
        .map((transport) => transport.stop()),
    );
  }

  /**
   * A pranswer replaced an earlier one: a transport the proposal prepared that
   * neither a live binding nor the pranswer (`used`) puts an m-line on stops
   * the checks the earlier pranswer started. It
   * stays held (a final answer may still use it) with its local generation.
   */
  stopUnusedProposalChecks(used: ReadonlySet<RTCDtlsTransport>) {
    const inUse = this.transportsInUse({ includeStopped: false });
    for (const transport of used) inUse.add(transport);
    for (const transport of new Set([
      ...this.createdTransports,
      ...this.resources.speculativeTransports,
    ])) {
      if (inUse.has(transport)) continue;
      if (["new", "closed"].includes(transport.iceTransport.state)) continue;
      transport.iceTransport.resetRemoteGeneration();
    }
  }

  /**
   * A replacement proposal: back to the baseline, which stays for the new one.
   * A transceiver the replaced remote offer created for a MID the replacing
   * one describes again (same kind) is carried over in its created state, so
   * the new offer associates the same object and nothing is notified twice.
   */
  async replace(next?: SessionDescription) {
    if (!this.baseline) return;
    const carried = new Set(
      [...this.resources.remoteCreated].filter((t) => describedAgain(next, t)),
    );
    // A transceiver that existed before the transaction and that the
    // replacing offer describes again keeps the track it already notified,
    // so the replacement fires no second track event (W3C [[FiredDirection]]).
    const notified = new Set(
      this.transceivers
        .getTransceivers()
        .filter(
          (t) =>
            !this.resources.remoteCreated.has(t) && describedAgain(next, t),
        ),
    );
    await this.restoreState(
      this.baseline,
      this.resources.remoteCreated,
      this.resources.speculativeTransports,
      carried,
      notified,
    );
    this.resources.clear();
    for (const transceiver of carried) {
      this.resources.remoteCreated.add(transceiver);
    }
    this.revision++;
    this.phase = "pending";
  }

  /**
   * Internal: the transceiver state a remote offer's m-line association will
   * see once the operations that run before it are done: `"rollback"` (the
   * implicit rollback of a local offer), `"replace"` (a replacement remote
   * offer, `next`), or neither, where opening the transaction reverts what an
   * unapplied `createOffer` associated. It mirrors `restoreState` /
   * `TransceiverManager.restoreNegotiationState` and
   * `revertUnappliedAssociations` without mutating anything.
   */
  pairingViewForRemoteOffer(
    next: SessionDescription,
    restore: "rollback" | "replace" | undefined,
  ): PairingView {
    const baseline = this.baseline;
    if (restore && baseline) {
      const { states } = baseline.transceivers;
      const remoteCreated = this.resources.remoteCreated;
      const restored = (
        transceiver: RTCRtpTransceiver,
        state: TransceiverNegotiationState,
        createdBy = transceiver.createdBy,
      ): PairingState => ({
        mid: state.mid,
        mLineIndex: state.mLineIndex,
        stopping:
          state.stopping ||
          transceiver.applicationStopRevision !== state.applicationStopRevision,
        stopped: state.stopped,
        createdBy,
      });
      return (transceiver) => {
        const base = states.get(transceiver);
        if (base) return restored(transceiver, base.transceiver);
        if (remoteCreated.has(transceiver)) {
          const created = this.createdStates.get(transceiver);
          if (restore === "replace" && describedAgain(next, transceiver)) {
            // Carried over with its MID and m-line, in its created state.
            return created
              ? {
                  ...restored(transceiver, created),
                  mid: transceiver.mid,
                  mLineIndex: transceiver.mLineIndex,
                }
              : livePairingState(transceiver);
          }
          if (!transceiver.heldByApplication) return undefined;
          const createdBy = transceiver.reusedForAddTrack
            ? "addTrack"
            : transceiver.createdBy;
          return {
            ...(created
              ? restored(transceiver, created, createdBy)
              : { ...livePairingState(transceiver), createdBy }),
            mid: null,
            mLineIndex: undefined,
          };
        }
        // Added by the application during the transaction: not committed.
        if (transceiver.stopped) return livePairingState(transceiver);
        return {
          ...livePairingState(transceiver),
          mid: null,
          mLineIndex: undefined,
        };
      };
    }
    const snapshot = this.offerSnapshot;
    if (!this.baseline && snapshot) {
      const { states } = snapshot.transceivers;
      return (transceiver) => {
        const state = states.get(transceiver)?.transceiver;
        if (!state || transceiver.currentDirection || transceiver.stopped) {
          return livePairingState(transceiver);
        }
        return {
          ...livePairingState(transceiver),
          mid: state.mid,
          mLineIndex: state.mLineIndex,
        };
      };
    }
    return livePairingView;
  }

  async rollback() {
    if (!this.baseline) return;
    await this.restoreState(
      this.baseline,
      this.resources.remoteCreated,
      this.resources.speculativeTransports,
    );
    this.cleanup();
  }

  /**
   * The SCTP transports a description operation may change: the current one
   * and the one of the rollback baseline.
   */
  sctpTransports() {
    const transports = new Set<RTCSctpTransport>();
    if (this.sctp.sctpTransport) transports.add(this.sctp.sctpTransport);
    if (this.baseline?.sctp.transport) {
      transports.add(this.baseline.sctp.transport);
    }
    return [...transports];
  }

  /**
   * Record the state before one description operation mutates anything, so a
   * failure inside that operation can undo exactly its own changes.
   */
  checkpoint(): NegotiationCheckpoint {
    return { state: this.capture(), resources: this.resources.copy() };
  }

  /** Undo one failed description operation back to its checkpoint. */
  async restoreCheckpoint(checkpoint: NegotiationCheckpoint) {
    const before = checkpoint.resources;
    const kept = new Set(before.speculativeTransports);
    await this.restoreState(
      checkpoint.state,
      [...this.resources.remoteCreated].filter(
        (transceiver) => !before.remoteCreated.has(transceiver),
      ),
      this.resources.speculativeTransports.filter(
        (transport) => !kept.has(transport),
      ),
    );
    this.resources.assign(before);
    this.phase = "pending";
  }

  /**
   * PeerConnection close: stop every transport only the negotiation holds
   * (created for a proposal, pending-only, BUNDLE owners, prepared for a
   * topology), which no transceiver or SCTP binding would stop, then drop
   * every reference.
   */
  async dispose() {
    const transports = new Set([
      ...this.createdTransports,
      ...this.resources.speculativeTransports,
      ...this.resources.prepared.values(),
      // A transport only the rollback baseline still binds (a pending
      // description moved its m-lines to another transport): no binding
      // stops it at close.
      ...baselineTransports(this.baseline),
      ...baselineTransports(this.offerSnapshot),
    ]);
    this.createdTransports.clear();
    this.offerSnapshot = undefined;
    this.cleanup();
    await Promise.allSettled(
      [...transports].map((transport) => transport.stop()),
    );
  }

  // # proposal resources

  noteCreatedTransport(transport: RTCDtlsTransport) {
    this.createdTransports.add(transport);
    // A stopped transport needs no cleanup; do not keep referencing it.
    transport.onStateChange.subscribe((state) => {
      if (state === "closed") this.createdTransports.delete(transport);
    });
  }

  rememberRemoteTransceiver(transceiver: RTCRtpTransceiver) {
    this.resources.remoteCreated.add(transceiver);
    // Before the offer negotiates anything on it: a rollback that keeps the
    // transceiver (the application uses it) returns it to this state.
    this.createdStates.set(transceiver, transceiver.snapshotNegotiationState());
  }

  /**
   * The live transports whose DTLS association the applied remote offer or
   * answer replaces at its commit (see `planDtlsAssociation`). A replacement
   * offer, rollback and the commit drop them with the other resources.
   */
  stageNewDtlsAssociations(transports: Iterable<RTCDtlsTransport>) {
    replaceSet(this.resources.newDtlsAssociations, transports);
  }

  /**
   * Before the commit changes the remote ICE generation (which clears the
   * selected pair): the replaced associations remember it, so their goodbye
   * (SCTP ABORT, close_notify) still reaches their own peer.
   */
  pinReplacedAssociations() {
    for (const transport of this.resources.newDtlsAssociations) {
      transport.pinAssociationPath();
    }
  }

  /** `transport` starts a new DTLS association at the commit. */
  startsNewDtlsAssociation(transport: RTCDtlsTransport) {
    return this.resources.newDtlsAssociations.has(transport);
  }

  rememberOwnerTransport(transport: RTCDtlsTransport) {
    this.resources.owners.add(transport);
  }

  rememberDisplacedTransceiver(transceiver: RTCRtpTransceiver) {
    this.resources.displaced.add(transceiver);
  }

  get preparedDescription() {
    return this.resources.preparedFor;
  }

  get transportByMid() {
    return this.resources.prepared;
  }

  /**
   * Internal: whether the rollback baseline negotiated SCTP (it has a remote
   * port). A final answer rejecting m=application closes only an association
   * the proposal started (by a pranswer or the remote INIT); one the baseline
   * negotiated keeps running, as for every other rejection.
   */
  get baselineNegotiatedSctp() {
    return this.baseline?.sctp.remotePort !== undefined;
  }

  isPendingOnlyTransport(iceTransportId: string) {
    return [...this.resources.pendingOnly].some(
      (transport) => transport.iceTransport.id === iceTransportId,
    );
  }

  /** @see tests/transport/iceGatheringCompletion.test.ts "gathering events of a new BUNDLE owner transport" */
  holdsGatheringEventsOf(iceTransportId: string) {
    return (
      this.isPendingOnlyTransport(iceTransportId) &&
      !this.resources.trickling.has(iceTransportId)
    );
  }

  /** @see tests/transport/iceGatheringCompletion.test.ts "a new BUNDLE owner transport trickles" */
  markTrickling(transport: RTCDtlsTransport) {
    this.resources.trickling.add(transport.iceTransport.id);
  }

  /** @see tests/transport/iceGatheringCompletion.test.ts "iceGatheringState stays complete while a new BUNDLE owner gathers; its end-of-candidates marks the end" */
  announcedPendingOnlyIceTransports() {
    return [...this.resources.pendingOnly]
      .map((transport) => transport.iceTransport)
      .filter(({ id }) => this.resources.trickling.has(id));
  }

  /** @see tests/transport/iceGatheringCompletion.test.ts "a new BUNDLE owner that gathers longer than the others ends the candidates once" */
  announcingPendingOnlyIceTransports() {
    const { pendingOnly, trickling, emittedCandidates } = this.resources;
    return [...pendingOnly]
      .filter(
        (transport) =>
          trickling.has(transport.iceTransport.id) ||
          !emittedCandidates.has(transport.id),
      )
      .map((transport) => transport.iceTransport)
      .filter((iceTransport) => iceTransport.state !== "closed");
  }

  /** @see tests/transport/iceGatheringCompletion.test.ts "gathering events of a new BUNDLE owner transport" */
  holdGatheringEvent(iceTransportId: string, replay: () => void) {
    if (!this.holdsGatheringEventsOf(iceTransportId)) return false;
    const held = this.resources.heldGatheringEvents;
    const events = held.get(iceTransportId) ?? [];
    events.push(replay);
    held.set(iceTransportId, events);
    return true;
  }

  /** @see tests/transport/iceGatheringCompletion.test.ts "gathering events of a new BUNDLE owner transport" */
  takeHeldGatheringEvents(iceTransportId: string) {
    const held = this.resources.heldGatheringEvents;
    const events = held.get(iceTransportId) ?? [];
    held.delete(iceTransportId);
    return events;
  }

  takePreparedCandidateTransports() {
    const { pendingOnly, emittedCandidates } = this.resources;
    const transports = [...pendingOnly].filter(
      (transport) => !emittedCandidates.has(transport.id),
    );
    for (const transport of transports) {
      emittedCandidates.add(transport.id);
    }
    return transports;
  }

  prepareTransport(
    description: SessionDescription,
    mid: string,
    transport: RTCDtlsTransport,
    pendingOnly = false,
  ) {
    this.resources.preparedFor = description;
    this.resources.prepared.set(mid, transport);
    if (pendingOnly) this.resources.pendingOnly.add(transport);
  }

  async discardPreparedTransports() {
    const { prepared, pendingOnly, emittedCandidates } = this.resources;
    const stopping = [...pendingOnly];
    prepared.clear();
    pendingOnly.clear();
    emittedCandidates.clear();
    this.resources.trickling.clear();
    this.resources.heldGatheringEvents.clear();
    this.resources.preparedFor = undefined;
    await Promise.allSettled(stopping.map((transport) => transport.stop()));
  }

  /**
   * A remote pranswer or answer replaces every earlier remote pranswer of
   * this offer: routes and receive values those staged are dropped before it
   * applies, so the commit switches only to what the latest description
   * carries.
   */
  discardStagedRemoteAnswer() {
    this.router.discardProvisional();
    this.router.restoreStaged({ ssrc: [], rid: [] });
    for (const transceiver of this.transceivers.getTransceivers()) {
      transceiver.receiver.discardStagedReceive();
    }
  }

  // # retired ICE generations

  retireRemoteGeneration(description?: SessionDescription) {
    for (const media of description?.media ?? []) {
      const ufrag = media.iceParams?.usernameFragment;
      if (ufrag) this.retiredRemoteUfrags.add(ufrag);
    }
    // A bounded history covers late callbacks without retaining every past
    // negotiation for the lifetime of a long-running peer.
    while (this.retiredRemoteUfrags.size > RETIRED_UFRAG_HISTORY) {
      this.retiredRemoteUfrags.delete(
        this.retiredRemoteUfrags.values().next().value!,
      );
    }
  }

  isRetiredRemoteUfrag(ufrag?: string | null) {
    return !!ufrag && this.retiredRemoteUfrags.has(ufrag);
  }

  // # state capture and restore

  private capture(): Baseline {
    return {
      transceivers: this.transceivers.snapshotNegotiationState(),
      routes: this.router.snapshotRoutes(),
      sctp: this.sctp.snapshotNegotiationState(),
    };
  }

  /**
   * Put transceivers, routes and SCTP back to `baseline`. Transceivers in
   * `added` and transports in `speculative` were created after it; those no
   * restored owner uses stop.
   */
  private async restoreState(
    baseline: Baseline,
    added: Iterable<RTCRtpTransceiver>,
    speculative: Iterable<RTCDtlsTransport>,
    carried: ReadonlySet<RTCRtpTransceiver> = new Set(),
    notified: ReadonlySet<RTCRtpTransceiver> = new Set(),
  ) {
    const removedTransports = this.transceivers.restoreNegotiationState(
      baseline.transceivers,
      added,
      (transceiver) => this.createdStates.get(transceiver),
      carried,
      notified,
    );
    const live = this.transceivers.getTransceivers();
    this.router.restoreRoutes(baseline.routes, {
      endpoints: new Set(live.flatMap((t) => [t.sender, t.receiver])),
      liveSenders: live
        .filter((t) => !t.stopped && !t.stopping)
        .map((t) => t.sender),
    });
    // The transport an SCTP transport the proposal created ran on (a remote
    // offer's application m-line) stops with it unless something else uses it.
    const proposedSctp = this.sctp.sctpTransport?.dtlsTransport;
    await this.sctp.restoreNegotiationState(baseline.sctp);

    const inUse = this.transportsInUse({ includeStopped: true });
    for (const transport of new Set([
      ...speculative,
      ...removedTransports,
      ...(proposedSctp ? [proposedSctp] : []),
    ])) {
      if (!inUse.has(transport)) await transport.stop();
    }
  }

  /** Transports a transceiver (optionally a stopped one) or SCTP is bound to. */
  private transportsInUse({ includeStopped }: { includeStopped: boolean }) {
    const inUse = new Set(
      this.transceivers
        .getTransceivers()
        .filter((transceiver) => includeStopped || !transceiver.stopped)
        .map((transceiver) => transceiver.dtlsTransport),
    );
    const sctp = this.sctp.sctpTransport?.dtlsTransport;
    if (sctp) inUse.add(sctp);
    return inUse;
  }

  private cleanup() {
    this.baseline = undefined;
    this.resources.clear();
    this.phase = "idle";
  }

  /** Internal test observation, never exposed on the public API. */
  inspect() {
    return {
      phase: this.phase,
      revision: this.revision,
      currentLocal: this.sdp.currentLocalDescription,
      currentRemote: this.sdp.currentRemoteDescription,
      pendingLocal: this.sdp.pendingLocalDescription,
      pendingRemote: this.sdp.pendingRemoteDescription,
      baselineTransceivers: this.baseline?.transceivers.states.size ?? 0,
      remoteCreated: this.resources.remoteCreated.size,
      pendingTransports: this.resources.pendingOnly.size,
      createdTransports: [...this.createdTransports],
      hasOfferSnapshot: !!this.offerSnapshot,
    };
  }
}

/** Whether a replacing offer describes the MID of `transceiver` again. */
const describedAgain = (
  next: SessionDescription | undefined,
  transceiver: RTCRtpTransceiver,
) =>
  !!next?.media.some(
    (media) =>
      media.port !== 0 &&
      media.kind === transceiver.kind &&
      media.rtp.muxId === transceiver.mid,
  );
