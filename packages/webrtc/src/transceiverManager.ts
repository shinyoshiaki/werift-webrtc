import { findCodecByMimeType, type PeerConfig } from "./api/peerConfig";
import { ReceiverDirection, SenderDirections } from "./const";
import { createWebRtcDomException } from "./errors";
import { debug, Event } from "./imports/common";
import {
  MediaStream,
  type MediaStreamTrack,
  Recvonly,
  type RTCRtpCodecParameters,
  RTCRtpCodingParameters,
  type RTCRtpEncodingParameters,
  type RTCRtpParameters,
  type RTCRtpReceiveParameters,
  RTCRtpReceiver,
  RTCRtpRtxParameters,
  RTCRtpSender,
  RTCRtpTransceiver,
  type RtpRouter,
  Sendonly,
  Sendrecv,
  type TransceiverOptions,
  type TransceiverOrigin,
} from "./media";
import {
  assertCodecsSupported,
  hasCommonPrimaryMimeType,
  keepNegotiatedPayloadTypes,
  resolveCodecs,
  withNegotiatedCodecs,
} from "./media/codecCompatibility";
import type { MediaDirection } from "./media/rtpTransceiver";
import { createBandwidthEstimator } from "./media/sender/createBandwidthEstimator";
import { MediaSourceRegistry } from "./media/sender/mediaSourceRegistry";
import type { RTCStats } from "./media/stats";
import { captureTrackSourceCodecs, getTrackSourceCodecs } from "./media/track";
import {
  type NegotiatedCodecs,
  negotiateRemoteCodecSet,
  noNegotiatedCodecs,
  resolveAnswerCodecs,
  sameNegotiatedCodecs,
} from "./negotiation/answerCodecs";
import {
  fitHeaderExtensionsToSession,
  isRtpHeaderExtensionId,
  type SessionHeaderExtensions,
} from "./negotiation/headerExtensionIds";
import type {
  TransceiverNegotiationState,
  TransceiversNegotiationState,
} from "./negotiation/internalState";
import {
  codecParametersFromString,
  type MediaDescription,
  type SessionDescription,
} from "./sdp";
import type { RTCDtlsTransport } from "./transport/dtls";
import type { Kind } from "./types/domain";
import { reverseDirection } from "./utils";

const log = debug("werift:packages/webrtc/src/media/rtpTransceiverManager.ts");

/**
 * Remote codecs of an m-line that local codecs support. RTX is kept only when
 * the codec its `apt` names is kept too. Pre-validation and application use
 * the same rule, so an m-line that negotiates nothing is rejected up front.
 */
export function negotiateRemoteCodecs(
  localCodecs: RTCRtpCodecParameters[],
  remoteMedia: MediaDescription,
) {
  return remoteMedia.rtp.codecs.filter((remoteCodec) => {
    const existCodec = findCodecByMimeType(localCodecs, remoteCodec);
    if (!existCodec) {
      return false;
    }

    if (existCodec?.name.toLowerCase() === "rtx") {
      const params = codecParametersFromString(existCodec.parameters ?? "");
      const pt = params["apt"];
      const origin = remoteMedia.rtp.codecs.find((c) => c.payloadType === pt);
      if (!origin) {
        return false;
      }
      return !!findCodecByMimeType(localCodecs, origin);
    }

    return true;
  });
}

/**
 * The remote sends this m-line's layers by RID
 * (tests/media/firefoxSimulcastSsrc.test.ts "simulcast (RID) receive with a=ssrc / ssrc-group:FID (Firefox)").
 */
function receivesByRid(media: MediaDescription) {
  return media.simulcastParameters.some((param) => param.direction === "send");
}

function simulcastFromSendEncodings(
  encodings: RTCRtpEncodingParameters[] | undefined,
): TransceiverOptions["simulcast"] | undefined {
  if (!encodings || encodings.length < 2) {
    return undefined;
  }
  const rids = encodings
    .map((encoding) => encoding.rid)
    .filter((rid): rid is string => typeof rid === "string" && rid.length > 0);
  if (rids.length < 2) {
    return undefined;
  }
  return rids.map((rid) => ({ rid, direction: "send" as const }));
}

/**
 * The transceivers of a PeerConnection and their m-lines.
 *
 * m-line stop, rejection and reuse inside a negotiation:
 * - A stopping transceiver is offered and answered as a rejected (port 0)
 *   m-line (JSEP 5.2.2, 5.3.1); the final answer marks it stopped and
 *   unregisters its routes. werift also writes `inactive` m-lines with port
 *   0: a port-0 answer stops only a transceiver the application is stopping.
 * - A remote offer or pranswer m-line without a common codec, or with port 0
 *   for a known MID, only marks `pendingRejection`; the current pipeline keeps
 *   running and rollback restores the flag. The commit releases it.
 * - An application `addTransceiver` reuses only a same-kind position whose
 *   rejection or stop is committed, with a new MID; a transceiver for a remote
 *   offer replaces only a stopped one at its index. Neither takes an inactive
 *   one. A transceiver displaced by a recycling remote offer is marked
 *   stopped as a reversible change; its sender and receiver stop at the final
 *   answer.
 * - A transceiver created for a remote offer is not an application operation
 *   (no `negotiationneeded`). Rollback removes it unless the application
 *   uses it (`heldByApplication`: `addTrack()` attached a track to it, even
 *   one `replaceTrack(null)` / `removeTrack()` detached since, or its sender
 *   has a track); a kept one returns to its created state. An application `stop()` during the transaction survives rollback.
 * - Each transceiver records what created it (`createdBy`: `addTrack`,
 *   `addTransceiver` or `remote`); reusing one with `addTrack()` or
 *   `replaceTrack()` keeps it. Under `transceiverPairing: "standard"` a remote
 *   offer pairs an m-section with an unassociated transceiver only if
 *   `addTrack()` created it (JSEP 5.10). A remote one that `addTrack()` reused
 *   and a rollback keeps becomes `addTrack` (JSEP 4.1.8.2). The origin is not
 *   part of the negotiation snapshot.
 * - A transceiver the application added while a description was pending is
 *   never committed by it: rollback takes back its MID, m-line and the
 *   direction a pranswer gave it.
 * - `setCodecPreferences()` / an attached track only mark codecs for
 *   re-resolution; the live sender and receiver follow at the local answer
 *   commit, and a change made during the transaction survives its rollback.
 */
export class TransceiverManager {
  private readonly cname: string;
  private readonly config: Required<PeerConfig>;
  private readonly router: RtpRouter;

  private readonly transceivers: RTCRtpTransceiver[] = [];
  /**
   * `media-source` stats of the tracks the senders in {@link transceivers}
   * have. A change of that list syncs it once the list is complete; a change
   * of a sender's track is synced by the sender. Not part of the negotiation
   * snapshot: it follows the restored list.
   * @see tests/integrate/getStats.test.ts "a rollback gives a displaced stopped transceiver's track a new media-source"
   */
  private readonly mediaSources = new MediaSourceRegistry(() =>
    this.transceivers.flatMap(({ sender }) => sender.track ?? []),
  );
  private readonly notifiedRemoteTrack = new WeakMap<
    RTCRtpTransceiver,
    { track: MediaStreamTrack; streams: string[] }
  >();
  private readonly watched = new WeakSet<RTCRtpTransceiver>();

  /**
   * Fire `ontrack` for the receiving track of `transceiver` unless the same
   * track was already announced with the same streams.
   */
  private notifyRemoteTrack(
    transceiver: RTCRtpTransceiver,
    remoteStreamIds: string[],
  ) {
    const track = transceiver.receiver.track;
    const previous = this.notifiedRemoteTrack.get(transceiver);
    if (
      previous?.track === track &&
      previous.streams.join("\0") === remoteStreamIds.join("\0")
    ) {
      return;
    }
    this.notifiedRemoteTrack.set(transceiver, {
      track,
      streams: remoteStreamIds,
    });
    this.onTrack.execute({
      track,
      transceiver,
      streams: remoteStreamIds.map(
        (id) => new MediaStream({ id, tracks: [track] }),
      ),
      previous,
    });
  }

  /**
   * Internal: the notices a failed description operation held were never
   * fired. A notice whose track is still recorded as announced (no rollback
   * restored the baseline, for instance a failure after the commit) gets the
   * state from before it back, so a later commit announces the track again.
   * @see tests/negotiation/cases/trackEventOrder.test.ts "a track a failed answer held is announced by the next commit"
   * @internal
   */
  discardTrackNotices(
    notices: readonly {
      track: MediaStreamTrack;
      transceiver: RTCRtpTransceiver;
      previous?: { track: MediaStreamTrack; streams: string[] };
    }[],
  ) {
    for (const { track, transceiver, previous } of [...notices].reverse()) {
      if (this.notifiedRemoteTrack.get(transceiver)?.track !== track) continue;
      this.restoreNotifiedRemoteTrack(transceiver, previous);
    }
  }

  /**
   * Internal: after a commit, announce the track an m-line that was without
   * SSRC and RID got from the committed description (its RID tracks were
   * deferred while it was pending, see `RTCRtpReceiver.deferredRemote`).
   */
  notifyCommittedRemoteTracks() {
    for (const transceiver of this.transceivers) {
      const previous = this.notifiedRemoteTrack.get(transceiver);
      if (!previous || previous.track === transceiver.receiver.track) continue;
      this.notifyRemoteTrack(transceiver, previous.streams);
    }
  }

  private getNotifiedRemoteTrack(transceiver: RTCRtpTransceiver) {
    const state = this.notifiedRemoteTrack.get(transceiver);
    return state && { track: state.track, streams: [...state.streams] };
  }

  private restoreNotifiedRemoteTrack(
    transceiver: RTCRtpTransceiver,
    state: ReturnType<TransceiverManager["getNotifiedRemoteTrack"]>,
  ) {
    if (state) this.notifiedRemoteTrack.set(transceiver, state);
    else this.notifiedRemoteTrack.delete(transceiver);
  }

  /**
   * Internal: the transceivers, their order and negotiation state, for a rollback baseline.
   * @internal
   */
  snapshotNegotiationState(): TransceiversNegotiationState {
    return {
      order: [...this.transceivers],
      states: new Map(
        this.transceivers.map((transceiver) => [
          transceiver,
          {
            transceiver: transceiver.snapshotNegotiationState(),
            notifiedRemoteTrack: this.getNotifiedRemoteTrack(transceiver),
          },
        ]),
      ),
    };
  }

  /**
   * Internal: return to a negotiation baseline. Transceivers in `added` were
   * created by the rolled-back proposal: they are removed unless the
   * application uses them, in which case only their m-line association goes.
   * Transceivers in `notified` (a replacement offer describes them again)
   * keep the track event they delivered.
   * @returns transports of the removed transceivers (the caller stops unused ones)
   * @internal
   */
  restoreNegotiationState(
    snapshot: TransceiversNegotiationState,
    added: Iterable<RTCRtpTransceiver>,
    createdState: (
      transceiver: RTCRtpTransceiver,
    ) => TransceiverNegotiationState | undefined = () => undefined,
    carried: ReadonlySet<RTCRtpTransceiver> = new Set(),
    notified: ReadonlySet<RTCRtpTransceiver> = new Set(),
  ) {
    for (const [transceiver, state] of snapshot.states) {
      // A transceiver a replacement offer describes again keeps the track
      // event it already delivered (it is not repeated).
      const { firedReceiving } = transceiver.snapshotNegotiationState();
      const tracks = [...transceiver.receiver.tracks];
      transceiver.restoreNegotiationState(state.transceiver);
      if (notified.has(transceiver)) {
        // The same track objects stay for the SSRCs the replacing offer gives.
        transceiver.receiver.keepUnboundTracks(tracks);
        transceiver.firedReceiving = firedReceiving;
        continue;
      }
      this.restoreNotifiedRemoteTrack(transceiver, state.notifiedRemoteTrack);
    }
    const removedTransports: RTCDtlsTransport[] = [];
    const remoteCreated = new Set(added);
    for (const transceiver of remoteCreated) {
      if (carried.has(transceiver)) {
        // A replacement remote offer describes its MID again: it keeps its
        // MID, m-line and notified track and goes back to its created state.
        const tracks = [...transceiver.receiver.tracks];
        const created = createdState(transceiver);
        if (created) transceiver.restoreNegotiationState(created);
        transceiver.receiver.keepUnboundTracks(tracks);
        continue;
      }
      if (transceiver.heldByApplication) {
        // Kept for the application, it returns to the state it was created
        // with (no direction, codecs or routes the proposal negotiated) and
        // loses its m-line association.
        const created = createdState(transceiver);
        if (created) transceiver.restoreNegotiationState(created);
        this.notifiedRemoteTrack.delete(transceiver);
        transceiver.mid = null;
        transceiver.mLineIndex = undefined;
        // JSEP 4.1.8.2: one addTrack() reused stays as if addTrack() had
        // created it, so the peer's next offer can associate it again.
        if (transceiver.reusedForAddTrack) transceiver.createdBy = "addTrack";
        continue;
      }
      removedTransports.push(transceiver.dtlsTransport);
      this.removeRemoteTransceiver(transceiver);
    }
    // A transceiver the application added during the rolled-back negotiation
    // may have taken over a stopped m-line that the baseline gives back.
    const baselineIndexes = new Set(
      [...snapshot.states.values()].map(
        ({ transceiver }) => transceiver.mLineIndex,
      ),
    );
    for (const transceiver of this.transceivers) {
      if (snapshot.states.has(transceiver)) continue;
      // A remote offer's transceiver was handled above: a carried one keeps
      // the MID the replacing offer describes again (it pairs by MID, also
      // under "standard" pairing, where its origin would not pair it otherwise).
      if (remoteCreated.has(transceiver)) continue;
      // One the application added during the transaction was never
      // committed (a final answer ends the transaction): it loses the MID /
      // m-line the rolled-back offer gave it (W3C), also when a replacement
      // offer gave them, and the direction a pranswer gave it provisionally.
      if (!transceiver.stopped) {
        // What the proposal negotiated goes back to the created state; a
        // delivered track event is not taken back: its track stays, unbound,
        // for the SSRC a later negotiation gives.
        const created = transceiver.createdNegotiationState;
        if (created) {
          const tracks = [...transceiver.receiver.tracks];
          const { firedReceiving } = transceiver.snapshotNegotiationState();
          transceiver.restoreNegotiationState({ ...created, firedReceiving });
          transceiver.receiver.keepUnboundTracks(tracks);
        }
        transceiver.mid = null;
        transceiver.mLineIndex = undefined;
        transceiver.setCurrentDirection(undefined);
        continue;
      }
      if (
        transceiver.mLineIndex != undefined &&
        baselineIndexes.has(transceiver.mLineIndex)
      ) {
        transceiver.mLineIndex = undefined;
      }
    }
    this.restoreTransceiverOrder(snapshot.order);
    return removedTransports;
  }

  /**
   * Internal: a created offer that was never applied must not leave its MID
   * and m-line assignments behind (W3C associates a MID only when a
   * description is set). Transceivers the session never negotiated go back to
   * `snapshot`.
   * @internal
   */
  revertUnappliedAssociations(snapshot: TransceiversNegotiationState) {
    for (const [transceiver, { transceiver: state }] of snapshot.states) {
      if (transceiver.currentDirection || transceiver.stopped) continue;
      transceiver.mid = state.mid;
      transceiver.mLineIndex = state.mLineIndex;
    }
  }

  readonly onTransceiverAdded = new Event<[RTCRtpTransceiver]>();
  readonly onRemoteTransceiverAdded = new Event<[RTCRtpTransceiver]>();
  readonly onTrack = new Event<
    [
      {
        track: MediaStreamTrack;
        transceiver: RTCRtpTransceiver;
        streams: MediaStream[];
        /** What was announced for the transceiver before (see discardTrackNotices). */
        previous?: { track: MediaStreamTrack; streams: string[] };
      },
    ]
  >();
  readonly onNegotiationNeeded = new Event<[]>();

  constructor(cname: string, config: Required<PeerConfig>, router: RtpRouter) {
    this.cname = cname;
    this.config = config;
    this.router = router;
    // Candidates of the router's fallback for RTP without a known SSRC.
    this.router.transceivers = () => this.transceivers;
    this.router.announcedTrack = (transceiver) =>
      this.notifiedRemoteTrack.get(transceiver)?.track;
  }

  getTransceivers(): RTCRtpTransceiver[] {
    return this.transceivers;
  }

  /**
   * Give a transceiver without header extensions (a new m-line) the
   * configured ones, fitted to the IDs of the other transceivers and of
   * every m-line of the session's descriptions
   * (`fitHeaderExtensionsToSession` has the rules). A stopped transceiver no
   * longer holds its IDs: its m-line is port 0 and it cannot send or
   * receive, so it neither collides nor reserves them. Call
   * `releaseProposedHeaderExtensions` first.
   * @see tests/issue/googleMeetInterop.test.ts "停止済み transceiver の extension ID は新しい m-line の採番で予約しない"
   * @see tests/issue/googleMeetInterop.test.ts "setConfiguration で外した URI の ID は、新しく足した URI に振られない"
   * @see tests/issue/googleMeetInterop.test.ts "answer した後に足した m-line は、交渉済みの extension ID を使う"
   * @internal
   */
  assignConfiguredHeaderExtensions(
    transceiver: RTCRtpTransceiver,
    /** the m-lines of the session's descriptions (`SDPManager.sessionHeaderExtensions`) */
    session: readonly SessionHeaderExtensions[],
  ) {
    if (transceiver.headerExtensions.length > 0) return;
    const fitted = fitHeaderExtensionsToSession(
      transceiver.kind,
      this.config.headerExtensions[transceiver.kind] ?? [],
      [
        ...this.transceivers.filter(
          (other) => other !== transceiver && !other.stopped,
        ),
        ...session,
      ],
    );
    transceiver.headerExtensions = fitted;
    transceiver.configuredHeaderExtensions = fitted;
  }

  /**
   * Take back the header extensions `assignConfiguredHeaderExtensions` gave
   * transceivers, unless the applied local offer (`pendingMids`) proposes
   * them. Such a list came from a created offer / answer that was not applied
   * (applying a remote description gives the transceiver a list of its own),
   * and the session may have given the same IDs to other URIs since, so it is
   * fitted again. A list the application set on the transceiver stays.
   * @see tests/issue/googleMeetInterop.test.ts "適用しなかった createOffer の extension ID は残らず、次の offer は交渉済みの ID に合わせ直す"
   * @see tests/pbt/headerExtensionIds/negotiationSequenceProperty.test.ts "交渉操作をどう並べても、offer の extension ID は 1 つの URI だけを指し、相手が受理する"
   * @internal
   */
  releaseProposedHeaderExtensions(pendingMids: ReadonlySet<string>) {
    for (const transceiver of this.transceivers) {
      if (
        transceiver.stopped ||
        transceiver.headerExtensions !==
          transceiver.configuredHeaderExtensions ||
        (transceiver.mid != undefined && pendingMids.has(transceiver.mid))
      ) {
        continue;
      }
      transceiver.headerExtensions = [];
    }
  }

  getSenders(): RTCRtpSender[] {
    return this.getTransceivers().map((t) => t.sender);
  }

  getReceivers() {
    return this.getTransceivers().map((t) => t.receiver);
  }

  getTransceiverByMLineIndex(index: number): RTCRtpTransceiver | undefined {
    return (
      this.transceivers.find(
        (transceiver) =>
          transceiver.mLineIndex === index && !transceiver.stopped,
      ) ??
      this.transceivers.find((transceiver) => transceiver.mLineIndex === index)
    );
  }

  private restoreTransceiverOrder(baseline: RTCRtpTransceiver[]) {
    const attachedLater = this.transceivers.filter(
      (transceiver) => !baseline.includes(transceiver),
    );
    this.transceivers.splice(
      0,
      this.transceivers.length,
      ...baseline,
      ...attachedLater,
    );
    this.mediaSources.sync();
    // A transceiver taken off its m-line by the rolled-back offer is back.
    baseline.forEach((t) => this.watchTransceiver(t));
  }

  pushTransceiver(t: RTCRtpTransceiver): void {
    this.watchTransceiver(t);
    this.transceivers.push(t);
    this.mediaSources.sync();
  }

  /** Remove an uncommitted transceiver created only by a remote offer. */
  private removeRemoteTransceiver(transceiver: RTCRtpTransceiver): void {
    const index = this.transceivers.indexOf(transceiver);
    if (index < 0) return;
    transceiver.forceStop();
    transceiver.mid = null;
    transceiver.mLineIndex = undefined;
    this.transceivers.splice(index, 1);
    this.mediaSources.sync();
  }

  replaceTransceiver(t: RTCRtpTransceiver, index: number): void {
    this.watchTransceiver(t);
    this.transceivers[index] = t;
    this.mediaSources.sync();
  }

  /**m-line から外れた transceiver の購読を解除する */
  private unwatchTransceiver(t: RTCRtpTransceiver) {
    this.watched.delete(t);
    t.onRelease.allUnsubscribe();
    t.onStopRequested.allUnsubscribe();
  }

  private watchTransceiver(t: RTCRtpTransceiver) {
    if (this.watched.has(t)) {
      return;
    }
    this.watched.add(t);
    t.onRelease.subscribe(() => {
      this.router.unregisterTransceiver(t);
    });
    t.onStopRequested.subscribe(() => {
      // 未関連付けの stop は m-line を作らないので交渉不要
      if (!t.stopped) {
        this.onNegotiationNeeded.execute();
      }
    });
  }

  /**
   * 拒否 / 停止の交渉が確定した port 0 の位置のうち、同じ kind で
   * まだ他の transceiver が予約していないものを返す。
   * stopping (未交渉) の位置は先取りしない。
   */
  private findReusableTransceiver(kind: Kind) {
    return this.transceivers.find(
      (t) =>
        t.stopped &&
        t.kind === kind &&
        t.mLineIndex != undefined &&
        !this.transceivers.some(
          (other) => other !== t && other.mLineIndex === t.mLineIndex,
        ),
    );
  }

  /**旧 transceiver を m-line から外し、同じ位置に新しい transceiver を置く */
  private takeOverMLine(
    oldTransceiver: RTCRtpTransceiver,
    newTransceiver: RTCRtpTransceiver,
  ) {
    const index = this.transceivers.indexOf(oldTransceiver);
    newTransceiver.mLineIndex = oldTransceiver.mLineIndex;
    oldTransceiver.mid = null;
    oldTransceiver.mLineIndex = undefined;
    this.unwatchTransceiver(oldTransceiver);
    this.replaceTransceiver(newTransceiver, index);
  }

  /**
   * 既存の未関連付け transceiver を remote m-line の位置に関連付ける。
   * 同じ位置に停止済みの旧 transceiver があれば m-line から外し、配列上でも置き換える。
   * (旧 transceiver が位置を持ったままだと MID の割り当て先が重複する)
   */
  associateMLine(transceiver: RTCRtpTransceiver, mLineIndex: number) {
    const previous = this.transceivers.find(
      (t) => t !== transceiver && t.stopped && t.mLineIndex === mLineIndex,
    );
    if (!previous) {
      return;
    }
    // Not synced here: the transceiver is back in the list right below, and
    // its track keeps its media-source.
    this.transceivers.splice(this.transceivers.indexOf(transceiver), 1);
    this.takeOverMLine(previous, transceiver);
  }

  /**
   * remote offer が定義した位置のうち、関連付けられなかった未交渉 transceiver の予約を解除する。
   * (remote が予約位置を別 kind や別 transceiver で再利用した場合、次の offer で末尾に追加させる)
   */
  releaseUnassociatedReservations(
    associated: Set<RTCRtpTransceiver>,
    mLineCount: number,
  ) {
    for (const t of this.transceivers) {
      if (
        !associated.has(t) &&
        t.mid == null &&
        t.mLineIndex != undefined &&
        t.mLineIndex < mLineCount
      ) {
        t.mLineIndex = undefined;
      }
    }
  }

  /** transport など副作用のある資源を作る前に、track の codec が構成と互換か検証する */
  private assertTrackCodecsSupported(
    track: MediaStreamTrack,
    direction: MediaDirection,
  ) {
    captureTrackSourceCodecs(track);
    assertCodecsSupported({
      kind: track.kind,
      configured: this.filterCodecsByDirection(track.kind, direction),
      source: getTrackSourceCodecs(track),
      preferences: undefined,
    });
  }

  addTransceiver(
    trackOrKind: Kind | MediaStreamTrack,
    dtlsTransport?: RTCDtlsTransport,
    options: Partial<TransceiverOptions> = {},
    {
      remoteMLineIndex,
      createdBy = remoteMLineIndex == undefined ? "addTransceiver" : "remote",
    }: {
      /**remote offer 起因で作る場合の m-line index。確定済み停止位置の自動再利用は行わない */
      remoteMLineIndex?: number;
      /**
       * The operation creating it (JSEP 5.10 pairing). Defaults to
       * `"remote"` with `remoteMLineIndex`, else `"addTransceiver"`.
       */
      createdBy?: TransceiverOrigin;
    } = {},
  ): RTCRtpTransceiver {
    const kind =
      typeof trackOrKind === "string" ? trackOrKind : trackOrKind.kind;

    const direction = options.direction || "sendrecv";

    if (typeof trackOrKind !== "string") {
      this.assertTrackCodecsSupported(trackOrKind, direction);
    }

    const sender = new RTCRtpSender(trackOrKind, {
      bandwidthEstimator: createBandwidthEstimator(
        this.config.bandwidthEstimator,
      ),
      pendingRtp: this.config.pendingRtp,
      retransmissionHistory: this.config.retransmissionHistory,
      retransmissionBudget: this.config.retransmissionBudget,
      sendQueue: this.config.sendQueue,
      rtpHeaderExtensionMode: this.config.rtpHeaderExtensionMode,
      mediaSources: this.mediaSources,
    });
    const receiver: RTCRtpReceiver = new RTCRtpReceiver(
      this.config,
      kind,
      sender.ssrc,
      (packet) => this.router.headerExtensionsOf(receiver, packet),
    );
    const newTransceiver = new RTCRtpTransceiver(
      kind,
      dtlsTransport,
      receiver,
      sender,
      direction,
    );
    newTransceiver.createdBy = createdBy;
    newTransceiver.onCodecPreferencesChanged.subscribe(() => {
      this.onNegotiationNeeded.execute();
    });
    newTransceiver.options = {
      ...options,
      simulcast:
        options.simulcast ?? simulcastFromSendEncodings(options.sendEncodings),
    };
    newTransceiver.sender.setStreams(options.streams ?? []);
    newTransceiver.sender.setSendEncodings(
      (
        (options.sendEncodings as RTCRtpEncodingParameters[] | undefined) ?? []
      ).map((encoding) => ({ ...encoding })),
    );
    this.router.registerRtpSender(newTransceiver.sender);
    newTransceiver.createdNegotiationState =
      newTransceiver.snapshotNegotiationState();

    // 旧 transceiver は復活させず、MID は次の offer で新しく割り当てる。
    // 同じ kind で拒否 / 停止の交渉が確定した位置だけを再利用する (inactive は奪わない)
    const reusable =
      remoteMLineIndex == undefined
        ? this.findReusableTransceiver(kind)
        : this.transceivers.find(
            (t) => t.stopped && t.mLineIndex === remoteMLineIndex,
          );
    if (reusable) {
      this.takeOverMLine(reusable, newTransceiver);
    } else {
      this.pushTransceiver(newTransceiver);
    }
    this.onTransceiverAdded.execute(newTransceiver);

    return newTransceiver;
  }

  /**
   * @param createTransport the transport a new transceiver starts on: it is
   *   part of the state the transceiver was created with, which a rollback
   *   of a description pending meanwhile returns it to.
   */
  addTrack(
    track: MediaStreamTrack,
    streams: MediaStream[] = [],
    createTransport?: () => RTCDtlsTransport,
  ): RTCRtpTransceiver {
    if (this.getSenders().find((sender) => sender.track?.uuid === track.uuid)) {
      throw createWebRtcDomException(
        "InvalidAccessError",
        "Track already added",
      );
    }

    const reusableForTrack = (t: RTCRtpTransceiver) =>
      t.sender.track == undefined &&
      t.kind === track.kind &&
      !t.usedForSender &&
      !t.stopping &&
      !t.stopped &&
      !t.rejected &&
      !t.pendingRejection;

    const emptyTrackSenderTransceiver = this.transceivers.find(
      (t) => reusableForTrack(t) && SenderDirections.includes(t.direction),
    );
    if (emptyTrackSenderTransceiver) {
      this.validateTrackForTransceiver(track, emptyTrackSenderTransceiver);
      const sender = emptyTrackSenderTransceiver.sender;
      sender.setStreams(streams);
      sender.registerTrack(track);
      emptyTrackSenderTransceiver.options = {
        ...emptyTrackSenderTransceiver.options,
        streams,
      };
      emptyTrackSenderTransceiver.markCodecsForResolution();
      this.noteReusedForAddTrack(emptyTrackSenderTransceiver);
      return emptyTrackSenderTransceiver;
    }

    const notSendTransceiver = this.transceivers.find(
      (t) => reusableForTrack(t) && !SenderDirections.includes(t.direction),
    );
    if (notSendTransceiver) {
      const nextDirection =
        notSendTransceiver.direction === "recvonly"
          ? "sendrecv"
          : notSendTransceiver.direction === "inactive"
            ? "sendonly"
            : notSendTransceiver.direction;
      this.validateTrackForTransceiver(
        track,
        notSendTransceiver,
        nextDirection,
      );
      const sender = notSendTransceiver.sender;
      sender.setStreams(streams);
      sender.registerTrack(track);
      notSendTransceiver.options = {
        ...notSendTransceiver.options,
        streams,
      };
      switch (notSendTransceiver.direction) {
        case "recvonly":
          notSendTransceiver.setDirection("sendrecv");
          break;
        case "inactive":
          notSendTransceiver.setDirection("sendonly");
          break;
      }
      notSendTransceiver.markCodecsForResolution();
      this.noteReusedForAddTrack(notSendTransceiver);
      return notSendTransceiver;
    } else {
      // 失敗し得る検証を先に済ませ、失敗時に transport を作りっぱなしにしない
      this.assertTrackCodecsSupported(track, "sendrecv");
      // JSEP 5.10: only a transceiver addTrack() creates may pair with a
      // remote offer m-section it has no MID for.
      return this.addTransceiver(
        track,
        createTransport?.(),
        { direction: "sendrecv", streams },
        { createdBy: "addTrack" },
      );
    }
  }

  /**
   * Reusing a transceiver does not change what created it: one
   * `addTransceiver()` created stays unpairable (as Chrome's
   * `created_by_addtrack`). One a remote offer created is recorded, so a
   * rollback that keeps it promotes it to `addTrack` (JSEP 4.1.8.2).
   */
  private noteReusedForAddTrack(transceiver: RTCRtpTransceiver) {
    if (transceiver.createdBy === "remote") {
      transceiver.reusedForAddTrack = true;
    }
  }

  /**
   * sender から track を外す。
   * @returns 交渉が必要な変更をした場合 true (呼び出し側が negotiationneeded を要求する)
   */
  removeTrack(sender: RTCRtpSender): boolean {
    if (!this.getSenders().find(({ ssrc }) => sender.ssrc === ssrc)) {
      throw createWebRtcDomException(
        "InvalidAccessError",
        "Sender does not exist",
      );
    }

    const transceiver = this.transceivers.find(
      ({ sender: { ssrc } }) => sender.ssrc === ssrc,
    );
    if (!transceiver) throw new Error("No matching transceiver found");

    if (transceiver.stopping || transceiver.stopped) {
      return false;
    }

    if (sender.track == undefined) {
      return false;
    }

    // sender 自体は止めず track だけ外し、同じ sender で送信を再開できるようにする
    sender.detachTrack();

    if (transceiver.direction === "sendrecv") {
      transceiver.setDirection("recvonly");
    } else if (transceiver.direction === "sendonly") {
      transceiver.setDirection("inactive");
    }
    return true;
  }

  assignTransceiverCodecs(transceiver: RTCRtpTransceiver): void {
    const configured = this.filterCodecsByDirection(
      transceiver.kind,
      transceiver.direction,
    );
    transceiver.codecs = assertCodecsSupported({
      kind: transceiver.kind,
      configured,
      source: getTrackSourceCodecs(transceiver.sender.track),
      preferences: transceiver.codecPreferences,
    });
    transceiver.codecPreferencesNeedResolution = false;
  }

  /**
   * Codecs each transceiver puts in the next offer (`createOffer()`).
   *
   * Rules (RFC 8829 §5.2.2, RFC 3264 §8.3.2):
   * - An offer lists everything the transceiver can currently use: the
   *   configured codecs for its direction, narrowed by a fixed track source
   *   and by `setCodecPreferences()`. An earlier answer that narrowed the
   *   negotiated codecs does not narrow later offers (issue #818).
   * - A transceiver with a negotiated session (`currentDirection` set) has its
   *   offer codecs resolved again for every offer and they are returned
   *   here, not written to `transceiver.codecs`: those stay the negotiated
   *   codecs that the sender, receiver, router, `getPayloadType()` and stats
   *   use until an answer commits new ones. A `createOffer()` that is never
   *   applied therefore changes nothing that is sending or receiving.
   * - A negotiated transceiver offers its negotiated codecs plus that
   *   capability (`withNegotiatedCodecs`). A direction change (`direction`,
   *   `removeTrack()`) never takes a negotiated codec off the m-line, even one
   *   configured for the other direction: only an answer removes codecs.
   *   Preferences and a fixed source apply to the negotiated codecs too, so
   *   they still narrow the offer. A codec change that leaves no codec fails
   *   with `NotSupportedError`, as for a first offer.
   * - An inactive transceiver can use every configured codec (whatever its
   *   `direction` attribute), so an inactive first offer has codecs too.
   * - A negotiated codec is offered as negotiated: payload type, fmtp and
   *   rtcp-fb all stay as the answer committed them, also when that is the
   *   remote's form (RFC 3264 §8.3.2). Its configured counterpart is found
   *   with the rule negotiation pairs codecs by (`pairCodecs`: the same
   *   format first, then the same MIME type). A negotiated RTX / RED for an
   *   offered primary is offered as negotiated too.
   * - A codec offered again (one the last answer left out, also another
   *   format of a negotiated MIME type such as H264 mode 1 next to a
   *   negotiated mode 0) takes its
   *   configured payload type, or a free dynamic one when that type is used
   *   by another codec in this session (any m-line; the same codec with other
   *   `a=fmtp` / `a=rtcp-fb` counts as another). RTX `apt` and RED
   *   references follow the primary's payload type, and an RTX / RED whose
   *   primary is not offered is dropped.
   * - A transceiver without a negotiated session resolves as before: its
   *   codecs are assigned when empty or when a codec change asks for it.
   */
  resolveOfferCodecs(): Map<RTCRtpTransceiver, RTCRtpCodecParameters[]> {
    const fromCapability = this.transceivers.filter(
      (t) =>
        t.currentDirection != undefined &&
        t.currentDirection !== "stopped" &&
        !t.stopping &&
        !t.stopped &&
        (t.codecs.length > 0 || t.sendCodecs.length > 0),
    );
    for (const transceiver of this.transceivers) {
      if (fromCapability.includes(transceiver)) continue;
      if (
        transceiver.codecs.length === 0 ||
        transceiver.codecPreferencesNeedResolution
      ) {
        this.assignTransceiverCodecs(transceiver);
      }
    }

    const offerCodecs = new Map<RTCRtpTransceiver, RTCRtpCodecParameters[]>();
    // Every payload type the session uses, as `transceiver` must not reuse
    // it for another codec (BUNDLE shares the payload type space across
    // m-lines, and RFC 8859 requires one `a=fmtp` and `a=rtcp-fb` per payload
    // type): what the
    // other m-lines put in this offer (resolved so far, otherwise their live
    // codecs), then, for a negotiated m-line, its own live codecs (a payload
    // type the remote still maps to a codec of this m-line).
    const takenBy = (transceiver: RTCRtpTransceiver, ownLive: boolean) => {
      const taken = new Map<number, RTCRtpCodecParameters>();
      const reserve = (codecs: readonly RTCRtpCodecParameters[]) => {
        for (const codec of codecs) {
          if (!taken.has(codec.payloadType)) {
            taken.set(codec.payloadType, codec);
          }
        }
      };
      for (const other of this.transceivers) {
        if (other === transceiver || other.stopped) continue;
        // A send codec a remote answer added keeps its payload type too.
        reserve(
          offerCodecs.get(other) ?? [...other.codecs, ...other.sendCodecs],
        );
      }
      if (ownLive) reserve([...transceiver.codecs, ...transceiver.sendCodecs]);
      return taken;
    };

    for (const transceiver of fromCapability) {
      const source = getTrackSourceCodecs(transceiver.sender.track);
      const preferences = transceiver.codecPreferences;
      const configured = this.filterCodecsByDirection(
        transceiver.kind,
        transceiver.direction,
      );
      // Negotiated codecs stay on the m-line whatever the direction is now;
      // the capability for that direction adds to them. Only preferences and
      // a fixed source take codecs away before an answer does.
      const merged = withNegotiatedCodecs(
        resolveCodecs(
          (this.config.codecs[transceiver.kind] ??
            []) as RTCRtpCodecParameters[],
          source,
          preferences,
        ),
        resolveCodecs(configured, source, preferences),
        transceiver.codecs,
      );
      if (merged.length === 0) {
        if (!transceiver.needsCodecResolution) {
          // Nothing changed since the answer: offer what it committed.
          offerCodecs.set(transceiver, transceiver.codecs);
          continue;
        }
        // A codec change left nothing: fail as the first offer does.
        assertCodecsSupported({
          kind: transceiver.kind,
          configured,
          source,
          preferences,
        });
      }
      const codecs = keepNegotiatedPayloadTypes(
        merged,
        transceiver.codecs,
        takenBy(transceiver, true),
      );
      offerCodecs.set(transceiver, codecs);
      // The resolution requests (`setCodecPreferences()`, `addTrack()`) stay:
      // this offer may never be applied, and an answer created meanwhile
      // (remote offer pending) must still resolve its codecs again. An
      // answer that commits codecs clears them.
    }

    // A transceiver without a negotiated session (added to an existing
    // session) offers its configured codecs, but not with a payload type that
    // already means another codec in this session (BUNDLE shares the payload
    // type space across m-lines): it takes a free one instead.
    if (fromCapability.length > 0) {
      for (const transceiver of this.transceivers) {
        if (
          fromCapability.includes(transceiver) ||
          transceiver.stopped ||
          transceiver.codecs.length === 0
        ) {
          continue;
        }
        const codecs = keepNegotiatedPayloadTypes(
          transceiver.codecs,
          [],
          takenBy(transceiver, false),
        );
        const changed =
          codecs.length !== transceiver.codecs.length ||
          codecs.some((codec, i) => codec !== transceiver.codecs[i]);
        if (changed) offerCodecs.set(transceiver, codecs);
      }
    }
    return offerCodecs;
  }

  private filterCodecsByDirection(
    kind: Kind,
    direction: RTCRtpTransceiver["direction"],
  ) {
    const configured = this.config.codecs[kind] as RTCRtpCodecParameters[];
    // An inactive m-line neither sends nor receives yet; it keeps every
    // codec so that a later direction can use it (and `removeTrack()`, which
    // makes `sendonly` inactive, leaves the m-line its codecs).
    if (direction === "inactive") return configured;
    return configured.filter((codecCandidate) => {
      switch (codecCandidate.direction) {
        case "recvonly": {
          if (ReceiverDirection.includes(direction)) return true;
          return false;
        }
        case "sendonly": {
          if (SenderDirections.includes(direction)) return true;
          return false;
        }
        case "sendrecv": {
          if ([Sendrecv, Recvonly, Sendonly].includes(direction)) return true;
          return false;
        }
        case "all": {
          return true;
        }
        default:
          return false;
      }
    });
  }

  private validateTrackForTransceiver(
    track: MediaStreamTrack,
    transceiver: RTCRtpTransceiver,
    direction = transceiver.direction,
  ) {
    captureTrackSourceCodecs(track);
    assertCodecsSupported({
      kind: track.kind,
      configured: this.filterCodecsByDirection(track.kind, direction),
      source: getTrackSourceCodecs(track),
      preferences: transceiver.codecPreferences,
    });
  }

  getLocalRtpParams(transceiver: RTCRtpTransceiver): RTCRtpParameters {
    if (transceiver.mid == undefined) throw new Error("mid not assigned");

    const rtp: RTCRtpParameters = {
      codecs: transceiver.sendCodecs,
      muxId: transceiver.mid,
      headerExtensions: transceiver.headerExtensions,
      rtcp: { cname: this.cname, ssrc: transceiver.sender.ssrc, mux: true },
    };
    return rtp;
  }

  /** Give the sender the negotiated form policy and parameters. @internal */
  prepareTransceiverSend(transceiver: RTCRtpTransceiver) {
    transceiver.sender.setHeaderExtensionAllowMixed(
      transceiver.headerExtensionAllowMixed,
    );
    transceiver.sender.prepareSend(this.getLocalRtpParams(transceiver));
  }

  getRemoteRtpParams(
    media: MediaDescription,
    transceiver: RTCRtpTransceiver,
  ): RTCRtpReceiveParameters {
    // An m-line sent by RID takes no SSRC track or route from `a=ssrc`
    // (tests/media/firefoxSimulcastSsrc.test.ts "werift の offer に対する Firefox の answer でも、トラックは RID ごとの 1 本だけで、両レイヤーの RTX は RID のトラックへ復元される").
    const byRid = receivesByRid(media);
    const ssrcs = byRid ? [] : media.ssrc;
    // Its FID pairs still pair the RTX SSRCs
    // (tests/media/firefoxSimulcastSsrc.test.ts "repaired RID がなく、切り替え前に RTX を受信していなくても、切り替え後に初めて届いた FID の RTX SSRC は新しい媒体の欠落を復元する").
    const ridRtxPairs = byRid
      ? media.ssrcGroup
          .filter(
            (group) => group.semantic === "FID" && group.items.length === 2,
          )
          .map((group) => ({
            ssrc: Number(group.items[0]),
            rtxSsrc: Number(group.items[1]),
          }))
      : undefined;
    const receiveParameters: RTCRtpReceiveParameters = {
      muxId: media.rtp.muxId,
      rtcp: media.rtp.rtcp,
      codecs: transceiver.codecs,
      headerExtensions: transceiver.headerExtensions,
      ...(ridRtxPairs?.length ? { ridRtxPairs } : {}),
      // RTX pairs with its `apt` codec wherever the description lists it (an
      // answer may put RTX before its primary codec), so primaries come first.
      encodings: Object.values(
        [...transceiver.codecs]
          .sort(
            (x, y) =>
              Number(x.name.toLowerCase() === "rtx") -
              Number(y.name.toLowerCase() === "rtx"),
          )
          .reduce((acc: { [pt: number]: RTCRtpCodingParameters }, codec) => {
            if (codec.name.toLowerCase() === "rtx") {
              const params = codecParametersFromString(codec.parameters ?? "");
              const apt = acc[params["apt"]];
              if (apt && ssrcs.length === 2) {
                apt.rtx = new RTCRtpRtxParameters({ ssrc: ssrcs[1].ssrc });
              }
              return acc;
            }
            acc[codec.payloadType] = new RTCRtpCodingParameters({
              ssrc: ssrcs[0]?.ssrc,
              payloadType: codec.payloadType,
            });
            return acc;
          }, {}),
      ),
    };

    return receiveParameters;
  }

  /**
   * remote offer と local (source constraint + preferences) から
   * answer 用の codec だけを再解決する (sender/receiver の同期なし)。
   * setRemoteRTP() の交渉部分として使う。
   */
  private resolveRemoteCodecSet(
    localCodecs: RTCRtpCodecParameters[],
    remoteMedia: MediaDescription,
    order: "local" | "remote",
    source?: readonly RTCRtpCodecParameters[],
  ): RTCRtpCodecParameters[] {
    const negotiated = negotiateRemoteCodecSet(
      localCodecs,
      remoteMedia.rtp.codecs,
      order,
      source,
    );
    if (negotiated.length === 0) {
      throw createWebRtcDomException(
        "NotSupportedError",
        "No compatible codec remains after remote negotiation.",
      );
    }
    return negotiated;
  }

  refreshAnswerCodecs(
    transceiver: RTCRtpTransceiver,
    remoteMedia: MediaDescription,
  ): void {
    const configured = this.config.codecs[remoteMedia.kind] || [];
    const source = getTrackSourceCodecs(transceiver.sender.track);
    assertCodecsSupported({
      kind: remoteMedia.kind,
      configured,
      source,
      preferences: transceiver.codecPreferences,
    });
    const localCodecs = resolveCodecs(
      configured,
      source,
      transceiver.codecPreferences,
    );
    transceiver.codecs = this.resolveRemoteCodecSet(
      localCodecs,
      remoteMedia,
      "local",
      source,
    );
    transceiver.sender.proposeSend(transceiver.codecs);
    log("negotiated codecs", transceiver.codecs);
  }

  /** Commit an answer's refreshed codec proposal to sender and receiver state. */
  commitAnswerCodecs(
    transceiver: RTCRtpTransceiver,
    remoteMedia: MediaDescription,
    /** The direction the local answer carries for this m-line. */
    answered?: MediaDirection,
  ) {
    this.prepareTransceiverSend(transceiver);
    if (
      this.receivesAfter(transceiver, answered) &&
      transceiver.codecs.length > 0
    ) {
      const remoteParams = this.getRemoteRtpParams(remoteMedia, transceiver);
      for (const param of remoteMedia.simulcastParameters) {
        this.router.registerRtpReceiverByRid(transceiver, param, remoteParams);
      }
      transceiver.receiver.resyncCodecs(
        remoteParams,
        remoteMedia.ssrc[0]?.ssrc,
      );
      this.router.registerRtpReceiverBySsrc(transceiver, remoteParams);
    }
    transceiver.codecPreferencesNeedResolution = false;
  }

  /**
   * Whether a description leaves `transceiver` receiving. Once an answer or
   * pranswer negotiated a direction, that one counts: setting `direction`
   * changes nothing until the next negotiation (W3C webrtc-pc 5.4, RFC 9429
   * 4.2.4), so a preference changed while the offer was pending must not drop
   * the negotiated media. A preference that receives registers its route too.
   * Test: tests/negotiation/directionPreference.test.ts "a direction set while a negotiation is pending"
   */
  private receivesAfter(
    transceiver: RTCRtpTransceiver,
    negotiated: MediaDirection | undefined,
  ) {
    return [transceiver.direction, negotiated].some(
      (direction) => direction === "recvonly" || direction === "sendrecv",
    );
  }

  /**
   * remote SDP の全 audio/video m-line の codec を副作用なしで解決する。
   * transceiver の対応付けは本適用と同じ resolver を使い、検証と適用の判定をずらさない。
   * 結果は m-line ごとの送信集合と受信集合 ({@link NegotiatedCodecs})。
   * - port 0、停止済み / 停止中の m-line は codec 解決をしない (空)
   * - offer: local capability と MIME が 1 つも一致しない m-line は空とし、
   *   setRemoteRTP() で拒否する (port 0 answer)。source constraint /
   *   preference との不一致は NotSupportedError。送信集合 = 受信集合。
   * - answer / pranswer: `resolveAnswerCodecs()` が判定する。受信集合は
   *   local offer の codec の範囲に留め、送信集合には answer が追加した
   *   送信可能な codec も answer の優先順で入れる (RFC 9429 §5.3.1, §5.11)。
   *   構成済み codec と MIME が 1 つも一致しない m-line は InvalidAccessError
   *   (Issue #705)。`DescriptionValidation.validateRemote` が状態の変更前に
   *   この関数を呼ぶので、拒否される answer は何も変えない。
   */
  planRemoteRtpCodecs(
    remoteSdp: SessionDescription,
    findTransceiver: (
      remoteMedia: MediaDescription,
      index: number,
    ) => RTCRtpTransceiver | undefined,
    /** Whether the paired transceiver is stopping or stopped at association. */
    isStopping: (transceiver: RTCRtpTransceiver) => boolean = (t) =>
      t.stopped || t.stopping,
  ): Map<number, NegotiatedCodecs> {
    const plan = new Map<number, NegotiatedCodecs>();
    const isOffer = remoteSdp.type === "offer";
    for (const [index, remoteMedia] of remoteSdp.media.entries()) {
      if (!["audio", "video"].includes(remoteMedia.kind)) continue;
      const transceiver = findTransceiver(remoteMedia, index);
      if (remoteMedia.port === 0 || (transceiver && isStopping(transceiver))) {
        plan.set(index, noNegotiatedCodecs());
        continue;
      }
      const source = getTrackSourceCodecs(transceiver?.sender.track);
      const configured = this.config.codecs[remoteMedia.kind] || [];
      if (!isOffer) {
        const offered = transceiver?.pendingLocalOfferCodecs;
        if (!transceiver || !offered) {
          // An m-line this endpoint did not offer media on negotiates nothing.
          plan.set(index, noNegotiatedCodecs());
          continue;
        }
        plan.set(
          index,
          resolveAnswerCodecs({
            kind: remoteMedia.kind,
            offered,
            configured,
            source,
            remoteCodecs: remoteMedia.rtp.codecs,
            direction: reverseDirection(remoteMedia.direction ?? "inactive"),
          }),
        );
        continue;
      }
      if (!hasCommonPrimaryMimeType(configured, remoteMedia.rtp.codecs)) {
        plan.set(index, noNegotiatedCodecs());
        continue;
      }
      assertCodecsSupported({
        kind: remoteMedia.kind,
        configured,
        source,
        preferences: transceiver?.codecPreferences,
      });
      const negotiated = this.resolveRemoteCodecSet(
        resolveCodecs(configured, source, transceiver?.codecPreferences),
        remoteMedia,
        // An answer lists the answerer's preference order (RFC 3264 §6.1).
        "local",
        source,
      );
      if (source != undefined) {
        assertCodecsSupported({
          kind: remoteMedia.kind,
          configured: negotiated,
          source,
          preferences: undefined,
        });
      }
      plan.set(index, sameNegotiatedCodecs(negotiated));
    }
    return plan;
  }

  /**
   * The header extensions of a remote m-line this endpoint is configured for.
   * RFC 8285 §7: an ID outside 1-255 (the 4096-4351 range is offer/answer
   * only) cannot be sent in RTP, so it is not negotiated nor answered.
   * @see tests/issue/googleMeetInterop.test.ts "remote の extmap ID が 1〜255 の外 (4096 など) の extension は交渉せず、answer にも出さない"
   */
  private negotiableHeaderExtensions(remoteMedia: MediaDescription) {
    const configured =
      this.config.headerExtensions[remoteMedia.kind as "audio" | "video"] ?? [];
    return remoteMedia.rtp.headerExtensions.filter(
      ({ id, uri }) =>
        isRtpHeaderExtensionId(id) && configured.some((e) => e.uri === uri),
    );
  }

  /**
   * remote m-line を transceiver に適用する。
   * codecs は planRemoteRtpCodecs() で検証済みの解決結果を渡す。
   * 送信集合も受信集合も空、または remote port 0 の m-line は拒否として扱い、
   * sender/receiver 準備・router 登録・onTrack・TWCC を行わない。
   * sender は送信集合 (`transceiver.sendCodecs`) で、receiver / router は
   * 受信集合 (`transceiver.codecs`) で準備する。受信集合が空の m-line
   * (offer と共通の codec がない answer) は RTP の受信経路を登録しない。
   * answer / pranswer は送信集合を `[[SendCodecs]]`
   * (`sender.getParameters().codecs`) にする。
   * @returns 受け入れた (RTP を流す) 場合 true
   */
  setRemoteRTP(
    transceiver: RTCRtpTransceiver,
    remoteMedia: MediaDescription,
    type: "offer" | "answer" | "pranswer",
    mLineIndex: number,
    codecs: NegotiatedCodecs,
    extMapAllowMixed: boolean,
  ): boolean {
    if (!transceiver.mid) {
      transceiver.mid = remoteMedia.rtp.muxId ?? null;
    }
    transceiver.mLineIndex = mLineIndex;
    if (type === "answer") transceiver.pendingLocalOfferCodecs = undefined;

    if (transceiver.stopped) {
      // 確定済みの停止 / 拒否 m-line は復活させない
      return false;
    }

    if (transceiver.stopping) {
      // app の stop() は自分の offer で交渉する。port 0 の answer で停止を確定する
      if (type === "answer" && remoteMedia.port === 0) {
        transceiver.commitStopped({ rejected: false });
      } else if (remoteMedia.port !== 0) {
        // The m-line stays active until that offer, so its answer may list
        // only extensions of this description (RFC 8285 §6).
        // Test: tests/issue/googleMeetInterop.test.ts "stop() した transceiver への offer にも、offer にある extension だけを answer する"
        transceiver.headerExtensions =
          this.negotiableHeaderExtensions(remoteMedia);
      }
      return false;
    }

    log("negotiated codecs", codecs);

    if (
      remoteMedia.port === 0 ||
      (codecs.send.length === 0 && codecs.receive.length === 0)
    ) {
      if (type === "answer") {
        transceiver.commitStopped({ rejected: true });
      } else {
        // answer が確定するまで既存の RTP pipeline / track は維持する
        transceiver.pendingRejection = true;
      }
      return false;
    }
    transceiver.pendingRejection = false;

    transceiver.setNegotiatedCodecs(codecs);
    transceiver.headerExtensions = this.negotiableHeaderExtensions(remoteMedia);

    // # configure direction
    const mediaDirection = remoteMedia.direction ?? "inactive";
    const direction = reverseDirection(mediaDirection);
    if (["answer", "pranswer"].includes(type)) {
      transceiver.setCurrentDirection(direction);
    } else {
      transceiver.offerDirection = direction;
    }
    transceiver.headerExtensionAllowMixed = extMapAllowMixed;
    const localParams = this.getLocalRtpParams(transceiver);
    // During a re-offer the committed sender keeps its codec until the final
    // answer. The proposed codec remains on the transceiver for createAnswer.
    if (type === "pranswer") {
      transceiver.sender.preparePranswerSend(localParams, extMapAllowMixed);
    } else if (type === "answer") {
      transceiver.sender.setHeaderExtensionAllowMixed(extMapAllowMixed);
      transceiver.sender.prepareSend(localParams);
    } else if (!transceiver.currentDirection) {
      transceiver.sender.prepareProvisionalSend(localParams, extMapAllowMixed);
    } else {
      transceiver.sender.proposeSend(localParams.codecs);
    }
    if (type !== "offer") {
      transceiver.sender.setNegotiatedSendCodecs(transceiver.sendCodecs);
    }

    const receives = this.receivesAfter(
      transceiver,
      type === "offer" ? undefined : direction,
    );

    // The description applied now decides what waits for the commit.
    transceiver.receiver.deferredRemote = undefined;
    if (type === "answer" && transceiver.codecs.length === 0 && receives) {
      // The answer shares no format with the offer: nothing is received on
      // this m-line any more, so the earlier session's decode tables and
      // routes go.
      transceiver.receiver.resyncCodecs(
        this.getRemoteRtpParams(remoteMedia, transceiver),
        undefined,
      );
      this.router.unregisterReceiverRoutes(transceiver);
    }
    if (receives && transceiver.codecs.length > 0) {
      const remotePrams = this.getRemoteRtpParams(remoteMedia, transceiver);

      // A pending offer or pranswer may add routes and decode entries, but a
      // key the current session uses keeps its value until the commit.
      const staging = { deferConflicts: type !== "answer" };
      // register simulcast receiver
      for (const param of remoteMedia.simulcastParameters) {
        this.router.registerRtpReceiverByRid(
          transceiver,
          param,
          remotePrams,
          staging,
        );
      }

      if (type === "answer") {
        transceiver.receiver.resyncCodecs(
          remotePrams,
          remoteMedia.ssrc[0]?.ssrc,
        );
      } else {
        transceiver.receiver.prepareReceive(remotePrams, staging);
      }
      // register ssrc receiver
      this.router.registerRtpReceiverBySsrc(transceiver, remotePrams, staging);
    }
    if (["sendonly", "sendrecv"].includes(mediaDirection)) {
      const remoteStreamIds = [
        ...new Set(remoteMedia.msids.map((msid) => msid.split(" ")[0])),
      ];
      const remoteTrackId = remoteMedia.msids[0]?.split(" ")[1];
      transceiver.receiver.remoteStreamId = remoteStreamIds[0];
      transceiver.receiver.remoteStreamIds = remoteStreamIds;
      transceiver.receiver.remoteTrackId = remoteTrackId;

      this.notifyRemoteTrack(transceiver, remoteStreamIds);
      transceiver.firedReceiving = true;
    } else {
      this.notifiedRemoteTrack.delete(transceiver);
      transceiver.firedReceiving = false;
    }

    // A pending offer or pranswer does not start transport-cc feedback for
    // the current stream; the receiver starts it from a packet whose codec
    // negotiated it, or here once the description is an answer.
    if (
      (type === "answer" || !transceiver.currentDirection) &&
      remoteMedia.ssrc[0]?.ssrc
    ) {
      transceiver.receiver.setupTWCC(remoteMedia.ssrc[0].ssrc);
    }
    return true;
  }

  /**
   * local answer の確定で、拒否予定の m-line を停止・解放する。
   * remote SDP 起因の停止なので negotiationneeded は要求しない。
   */
  commitRemoteOffer() {
    for (const transceiver of this.transceivers) {
      if (transceiver.pendingRejection) {
        transceiver.commitStopped({ rejected: true });
      }
    }
  }

  /**
   * answer 確定後に、stopping のまま交渉対象になり得ない transceiver の停止を確定する。
   * (MID が確定済み local description の非ゼロ m-line にない = offer から外れる)
   * @param negotiatedMids 確定済み local description の非ゼロ port の MID
   * @returns 次の自分の offer で port 0 を交渉すべき transceiver があるか
   */
  settleStoppingTransceivers(negotiatedMids: Set<string>) {
    for (const t of this.transceivers) {
      if (!t.stopping || t.stopped) {
        continue;
      }
      if (t.mid == undefined || !negotiatedMids.has(t.mid)) {
        t.commitStopped({ rejected: false });
      }
    }
    return this.transceivers.some((t) => t.stopping && !t.stopped);
  }

  collectStats(timestamp: number): RTCStats[] {
    const stats: RTCStats[] = [];

    for (const transceiver of this.transceivers) {
      if (transceiver.sender) {
        stats.push(...transceiver.sender.collectStats(timestamp));
      }

      if (transceiver.receiver) {
        stats.push(...transceiver.receiver.collectStats(timestamp));
      }

      const codecStats = transceiver.collectCodecStats(timestamp);
      if (codecStats) {
        stats.push(...codecStats);
      }
    }

    return stats;
  }

  getStatsRootIds(selector: MediaStreamTrack | null | undefined) {
    if (!selector) {
      return [];
    }

    const rootIds: string[] = [];
    for (const transceiver of this.transceivers) {
      if (transceiver.sender.track === selector) {
        rootIds.push(...transceiver.sender.getStatsRootIds());
      }
      if (transceiver.receiver.tracks.includes(selector)) {
        rootIds.push(...transceiver.receiver.getStatsRootIds(selector));
      }
    }

    return rootIds;
  }

  /**
   * 全トランシーバーのreceiver/senderのstopを呼ぶcloseメソッド
   */
  close() {
    for (const transceiver of this.transceivers) {
      transceiver.forceStop();
      this.unwatchTransceiver(transceiver);
    }

    this.onTransceiverAdded.allUnsubscribe();
    this.onRemoteTransceiverAdded.allUnsubscribe();
    this.onTrack.allUnsubscribe();
    this.onNegotiationNeeded.allUnsubscribe();
  }
}
