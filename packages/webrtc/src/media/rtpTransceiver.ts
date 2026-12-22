import { randomUUID } from "crypto";
import type { RTCDtlsTransport } from "..";
import { SenderDirections } from "../const";
import { createWebRtcTypeError } from "../errors";
import { Event } from "../imports/common";
import type { TransceiverNegotiationState } from "../negotiation/internalState";
import type { Kind } from "../types/domain";
import { cloneCodecParameters } from "./codec";
import type {
  RTCRtpCodec,
  RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
} from "./parameters";
import type { RTCRtpReceiver } from "./rtpReceiver";
import type { RTCRtpSender } from "./rtpSender";
import {
  generateCodecStatsId,
  generateStatsId,
  getStatsTimestamp,
  type RTCCodecStats,
  type RTCStats,
} from "./stats";
import type { MediaStream, MediaStreamTrack } from "./track";

/**
 * The operation that created a transceiver. Under
 * `transceiverPairing: "standard"` only an `"addTrack"` one may be associated
 * with a remote offer m-section whose MID it does not have (RFC 8829 5.10).
 */
export type TransceiverOrigin = "addTrack" | "addTransceiver" | "remote";

export class RTCRtpTransceiver {
  public readonly kind: Kind;
  public receiver: RTCRtpReceiver;
  public sender: RTCRtpSender;
  /**RFC 8829 4.2.4.  direction the transceiver was initialized with */
  private _direction: MediaDirection;

  readonly id = randomUUID().toString();
  readonly onTrack = new Event<[MediaStreamTrack, RTCRtpTransceiver]>();
  mid: string | null = null;
  mLineIndex?: number;
  /**
   * @internal Which operation created this transceiver (JSEP 5.10 pairing,
   * see {@link TransceiverOrigin}). An application property: it is not part
   * of the negotiation snapshot, so a rollback does not change it, except
   * for the promotion of a remote one the application reused with
   * `addTrack()` (`reusedForAddTrack`).
   */
  createdBy: TransceiverOrigin = "addTransceiver";
  /**
   * @internal A transceiver a remote offer created that `addTrack()` reused.
   * A rollback that keeps it promotes it to `createdBy: "addTrack"`
   * (JSEP 4.1.8.2), so a later remote offer can associate it again.
   */
  reusedForAddTrack = false;
  /**
   * `currentDirection` has been `sendrecv` / `sendonly` (a pranswer's
   * included): `addTrack()` does not reuse this transceiver (W3C addTrack).
   * It never goes back to false, also not by a rollback.
   * @see tests/negotiation/cases/negotiationTransactionAddTrackReuse.test.ts "addTrack() does not reuse a transceiver negotiated to send whose track $detach took off"
   * @see tests/negotiation/cases/negotiationTransactionAddTrackReuse.test.ts "addTrack() does not reuse a transceiver a remote pranswer negotiated to send, after the $finish"
   */
  usedForSender = false;
  private _currentDirection?: CurrentDirection;
  offerDirection!: MediaDirection;
  _codecs: RTCRtpCodecParameters[] = [];
  /**
   * The negotiated codecs this transceiver receives with (and, unless
   * `sendCodecs` differs, sends with): the codecs of the applied
   * description that the receiver, the router, the depacketizer, the next
   * offer (`TransceiverManager.resolveOfferCodecs`) and `getPayloadType()`
   * use. Writing it makes the send codecs the same again.
   */
  set codecs(codecs: RTCRtpCodecParameters[]) {
    this._codecs = codecs;
    this._sendCodecs = undefined;
    this.negotiatedCodecsStale = false;
  }
  get codecs() {
    return this._codecs;
  }
  /** Send codecs when they differ from `codecs` (see `sendCodecs`). */
  private _sendCodecs?: RTCRtpCodecParameters[];
  /**
   * The negotiated codecs the sender sends with (its first non-RTX codec is
   * the send codec). They differ from {@link codecs} only after a remote
   * answer / pranswer listed a codec this endpoint can send but did not offer
   * (`resolveAnswerCodecs`): that codec is sent, but never received. Every
   * other negotiation sends and receives with the same codecs.
   * @internal
   */
  get sendCodecs(): RTCRtpCodecParameters[] {
    return this._sendCodecs ?? this._codecs;
  }
  /**
   * Internal: take the codecs a description negotiated, for receiving and
   * for sending (`resolveAnswerCodecs`).
   * @internal
   */
  setNegotiatedCodecs(codecs: {
    send: RTCRtpCodecParameters[];
    receive: RTCRtpCodecParameters[];
  }) {
    this.codecs = codecs.receive;
    if (codecs.send !== codecs.receive) this._sendCodecs = codecs.send;
  }
  headerExtensions: RTCRtpHeaderExtensionParameters[] = [];
  /**
   * @internal The list `TransceiverManager.assignConfiguredHeaderExtensions`
   * put into {@link headerExtensions}. While both are the same list and no
   * applied local offer proposes it, the next createOffer fits its IDs again
   * (`releaseProposedHeaderExtensions`).
   */
  configuredHeaderExtensions?: RTCRtpHeaderExtensionParameters[];
  /**
   * @internal Whether the negotiated session allows both RFC 8285 header
   * extension forms in one stream (`a=extmap-allow-mixed`, RFC 8285 §6).
   */
  headerExtensionAllowMixed = true;
  private _codecPreferences?: RTCRtpCodecParameters[];
  readonly onCodecPreferencesChanged = new Event<[]>();
  pendingLocalOfferCodecs?: RTCRtpCodecParameters[];
  codecPreferencesNeedResolution = false;
  /**
   * Internal: an application change (`markCodecsForResolution`) made the
   * negotiated `codecs`, kept live, stale for the next answer: it resolves
   * them again, as for empty codecs. The next write of `codecs` clears it.
   */
  negotiatedCodecsStale = false;
  /**
   * Counts application changes to the codecs this transceiver may use
   * (`setCodecPreferences()`, a track attached by `addTrack()`). A rollback
   * keeps such a change instead of restoring the baseline's resolved codecs.
   */
  private codecChangeRevision = 0;
  /**
   * Counts application `stop()` calls. An application operation: it is not
   * restored by a rollback, which keeps a stop made during the rolled-back
   * negotiation.
   */
  private _applicationStopRevision = 0;

  /** @internal How many times the application called `stop()`. */
  get applicationStopRevision() {
    return this._applicationStopRevision;
  }

  get codecPreferences(): readonly RTCRtpCodecParameters[] | undefined {
    return this._codecPreferences;
  }

  /**
   * The codecs (and their order) this transceiver offers and receives with,
   * as `RTCRtpCodecParameters` or W3C `RTCRtpCodec` dictionaries
   * (`{ mimeType, clockRate, channels?, sdpFmtpLine? }`). An empty array
   * clears the preferences. They do not limit what this endpoint sends: a
   * remote answer may negotiate another configured codec for sending.
   */
  setCodecPreferences(codecs: (RTCRtpCodecParameters | RTCRtpCodec)[]): void {
    if (!Array.isArray(codecs)) {
      throw createWebRtcTypeError("codecs must be an array");
    }
    const next =
      codecs.length === 0 ? undefined : codecs.map(cloneCodecParameters);
    if (sameCodecPreferences(this._codecPreferences, next)) return;
    this._codecPreferences = next;
    // 現在の交渉結果とは別に、次回 offer/answer 用の再解決要求を保持する。
    // pending offer への answer が現在の codec を書き戻しても、この要求は
    // 次回の createOffer() まで失われない。
    this.codecPreferencesNeedResolution = true;
    this.markCodecsForResolution();
    this.onCodecPreferencesChanged.execute();
  }

  /**
   * Internal: an application change makes the next offer / answer resolve
   * this transceiver's codecs again. The live sender and receiver keep the
   * committed codecs until a description is committed.
   *
   * A negotiated transceiver keeps `codecs` (the negotiated codecs that
   * `getPayloadType()`, stats and the live tables use): its offers are
   * resolved again every time anyway, keeping these payload types
   * (`TransceiverManager.resolveOfferCodecs`).
   */
  markCodecsForResolution() {
    this.codecChangeRevision++;
    if (this.hasNegotiatedCodecs) this.negotiatedCodecsStale = true;
    else this._codecs = [];
  }

  /** Internal: the next answer resolves this transceiver's codecs again. */
  get needsCodecResolution() {
    return (
      this._codecs.length === 0 ||
      this.negotiatedCodecsStale ||
      this.codecPreferencesNeedResolution
    );
  }

  /** a committed answer gave this transceiver its current codecs */
  private get hasNegotiatedCodecs() {
    return (
      this._currentDirection != undefined &&
      this._currentDirection !== "stopped"
    );
  }
  options: Partial<TransceiverOptions> = {};
  /**stop() 済み、または停止が確定した transceiver */
  stopping = false;
  /**port 0 の交渉が確定し、m-line が停止した transceiver */
  stopped = false;
  /**
   * 共通 codec がない / remote port 0 のため answer で拒否することが確定した。
   * `inactive` や app の `stop()` とは区別し、確定後は `stopped` も true になる。
   */
  rejected = false;
  /**
   * remote offer の m-line を拒否予定 (answer 未確定)。
   * 確定するまで既存の RTP pipeline / track は維持し、rollback で false に戻す。
   */
  pendingRejection = false;
  /**@private remote から受信中として track event を通知済みか */
  firedReceiving = false;
  /**@private app の stop() 要求を manager に伝える */
  readonly onStopRequested = new Event<[]>();
  /**@private 停止の確定または stop() でメディア資源を解放する際に通知する */
  readonly onRelease = new Event<[]>();

  constructor(
    kind: Kind,
    dtlsTransport: RTCDtlsTransport | undefined,
    receiver: RTCRtpReceiver,
    sender: RTCRtpSender,
    _direction: MediaDirection,
  ) {
    this.kind = kind;
    this.receiver = receiver;
    this.sender = sender;
    this._direction = _direction;
    if (dtlsTransport) {
      this.setDtlsTransport(dtlsTransport);
    }
  }

  /**
   * Internal: the negotiation state the transceiver was created with, so a
   * rollback can return one that no description committed to it.
   * @internal
   */
  createdNegotiationState?: TransceiverNegotiationState;

  get dtlsTransport() {
    return this.receiver.dtlsTransport;
  }

  /**RFC 8829 4.2.4. setDirectionに渡された最後の値を示します */
  get direction() {
    return this._direction;
  }

  set direction(direction: MediaDirection) {
    this.setDirection(direction);
  }

  setDirection(direction: MediaDirection) {
    this._direction = direction;
  }

  /**RFC 8829 4.2.5. last negotiated direction */
  get currentDirection(): CurrentDirection | null {
    return this._currentDirection ?? null;
  }

  setCurrentDirection(direction: CurrentDirection | undefined) {
    this._currentDirection = direction;
    // A negotiated direction without sending (inactive / recvonly, also a
    // pranswer's while it is pending) stops the sender from sending.
    this.sender.setSendSuppressed(
      !!direction &&
        direction !== "stopped" &&
        !SenderDirections.includes(direction),
    );
    if (
      direction &&
      direction !== "stopped" &&
      SenderDirections.includes(direction)
    ) {
      this.usedForSender = true;
    }
  }

  setDtlsTransport(dtls: RTCDtlsTransport) {
    this.receiver.setDtlsTransport(dtls);
    this.sender.setDtlsTransport(dtls);
  }

  /**
   * Internal: everything a negotiation may change on this transceiver, its
   * sender and its receiver, for a rollback baseline. Codec preferences are an
   * application choice and are not part of it.
   * @internal
   */
  snapshotNegotiationState() {
    return {
      mid: this.mid,
      mLineIndex: this.mLineIndex,
      codecs: this.codecs,
      sendCodecs: this._sendCodecs,
      pendingLocalOfferCodecs: this.pendingLocalOfferCodecs && [
        ...this.pendingLocalOfferCodecs,
      ],
      codecPreferencesNeedResolution: this.codecPreferencesNeedResolution,
      negotiatedCodecsStale: this.negotiatedCodecsStale,
      codecChangeRevision: this.codecChangeRevision,
      headerExtensions: this.headerExtensions,
      configuredHeaderExtensions: this.configuredHeaderExtensions,
      headerExtensionAllowMixed: this.headerExtensionAllowMixed,
      offerDirection: this.offerDirection,
      currentDirection: this.currentDirection,
      stopping: this.stopping,
      stopped: this.stopped,
      rejected: this.rejected,
      pendingRejection: this.pendingRejection,
      firedReceiving: this.firedReceiving,
      applicationStopRevision: this._applicationStopRevision,
      dtlsTransport: this.dtlsTransport,
      sender: this.sender.snapshotSendParams(),
      receiver: this.receiver.snapshotNegotiationState(),
    };
  }

  /**
   * Internal: return to a negotiation baseline taken by `snapshotNegotiationState`.
   * @internal
   */
  restoreNegotiationState(state: TransceiverNegotiationState) {
    this.mid = state.mid;
    this.mLineIndex = state.mLineIndex;
    this.pendingLocalOfferCodecs = state.pendingLocalOfferCodecs && [
      ...state.pendingLocalOfferCodecs,
    ];
    // A codec change the application made during the rolled-back negotiation
    // stays: the next offer / answer resolves the codecs again.
    if (this.codecChangeRevision === state.codecChangeRevision) {
      this.codecs = state.codecs;
      this._sendCodecs = state.sendCodecs;
      this.negotiatedCodecsStale = state.negotiatedCodecsStale;
      this.codecPreferencesNeedResolution =
        state.codecPreferencesNeedResolution;
    } else {
      // A negotiated baseline keeps its codecs live (markCodecsForResolution).
      const negotiated =
        state.currentDirection != undefined &&
        state.currentDirection !== "stopped";
      this.codecs = negotiated ? state.codecs : [];
      if (negotiated) this._sendCodecs = state.sendCodecs;
      this.codecPreferencesNeedResolution = true;
    }
    this.headerExtensions = state.headerExtensions;
    this.configuredHeaderExtensions = state.configuredHeaderExtensions;
    this.headerExtensionAllowMixed = state.headerExtensionAllowMixed;
    this.offerDirection = state.offerDirection;
    this.setCurrentDirection(state.currentDirection ?? undefined);
    // stop() is an application operation: one made during the rolled-back
    // negotiation stays.
    this.stopping =
      state.stopping ||
      this._applicationStopRevision !== state.applicationStopRevision;
    this.stopped = state.stopped;
    this.rejected = state.rejected;
    this.pendingRejection = state.pendingRejection;
    this.firedReceiving = state.firedReceiving;
    this.setDtlsTransport(state.dtlsTransport);
    this.sender.restoreSendParams(state.sender);
    this.receiver.restoreNegotiationState(state.receiver);
  }

  /**
   * Internal: the application uses this transceiver, so a rollback keeps it
   * even if a remote offer created it. It is held once `addTrack()` attached a
   * track to it (W3C rollback: only a transceiver addTrack never touched is
   * removed), also after `replaceTrack(null)` / `removeTrack()` detached that
   * track, or while its sender has a track (werift keeps one given a track by
   * `replaceTrack()` alone). stop(), a direction or codec preferences set on a
   * remote-created transceiver do not keep it. Only a remote-created
   * transceiver can be removed, and `addTrack()` reusing one sets
   * `reusedForAddTrack`; one `addTrack()` created has `createdBy: "addTrack"`.
   * Both are instance state a rollback does not restore.
   */
  get heldByApplication() {
    return (
      this.createdBy === "addTrack" ||
      this.reusedForAddTrack ||
      !!this.sender.track
    );
  }

  get msid() {
    return this.msids[0];
  }

  get msids() {
    return this.sender.streamIds.map(
      (streamId) => `${streamId} ${this.sender.trackId}`,
    );
  }

  addTrack(track: MediaStreamTrack) {
    const res = this.receiver.addTrack(track);
    if (res) {
      this.onTrack.execute(track, this);
    }
  }

  /**m-line (MID / index) と関連付け済みか */
  get associated() {
    return this.mid != null && this.mLineIndex != undefined;
  }

  /**
   * https://www.w3.org/TR/webrtc/#dom-rtcrtptransceiver-stop
   * 送受信をただちに止めて資源を解放し、次の自分の offer で port 0 を交渉する。
   * 冪等で、2 回目以降は何もしない。
   */
  stop() {
    this._applicationStopRevision++;
    if (this.stopping) {
      return;
    }

    this.stopping = true;
    this.releaseMedia();
    if (!this.associated) {
      // m-line と未関連付けなら交渉対象の m-line を作らずに停止を確定する
      this.markStopped();
    }
    this.onStopRequested.execute();
  }

  /**
   * @private
   * port 0 の交渉確定 (自分の stop の answer / remote による拒否) を反映する。
   */
  commitStopped({ rejected }: { rejected: boolean }) {
    if (rejected && !this.stopping) {
      this.rejected = true;
    }
    this.pendingRejection = false;
    this.stopping = true;
    this.releaseMedia();
    this.markStopped();
  }

  private markStopped() {
    this.stopped = true;
    this.setCurrentDirection("stopped");
  }

  private releaseMedia() {
    // W3C の stop() は sender.track を null にしないため参照は維持する
    this.sender.stop({ keepTrack: true });
    this.receiver.stop();
    this.receiver.endTracks();
    this.onRelease.execute();
  }

  forceStop() {
    if (this.stopped && this.sender.stopped && this.receiver.stopped) {
      return;
    }

    this.stopping = true;
    this.stopped = true;
    this.setCurrentDirection("stopped");
    this.receiver.stop();
    this.sender.stop();
    this.onRelease.execute();
  }

  getPayloadType(mimeType: string) {
    return this.codecs.find((codec) =>
      codec.mimeType.toLowerCase().includes(mimeType.toLowerCase()),
    )?.payloadType;
  }

  getCodecStats(): RTCStats[] {
    const timestamp = getStatsTimestamp();
    return this.collectCodecStats(timestamp);
  }

  collectCodecStats(timestamp: number): RTCStats[] {
    const stats: RTCStats[] = [];

    if (!this.dtlsTransport) {
      return stats;
    }

    const transportId = generateStatsId("transport", this.dtlsTransport.id);

    // Add codec stats for each codec: the receive codecs and the send codecs
    // (an `outbound-rtp` names its send codec by `codecId`). A remote answer
    // may add a send codec that is not received (`sendCodecs`).
    const codecs = [
      ...this.codecs,
      ...this.sendCodecs.filter(
        (codec) =>
          !this.codecs.some(
            (received) => received.payloadType === codec.payloadType,
          ),
      ),
    ];
    for (const codec of codecs) {
      const codecStats: RTCCodecStats = {
        type: "codec",
        id: generateCodecStatsId(transportId, codec.payloadType, this.id),
        timestamp,
        payloadType: codec.payloadType,
        transportId,
        mimeType: codec.mimeType,
        clockRate: codec.clockRate,
        channels: codec.channels,
        sdpFmtpLine: codec.parameters,
      };
      stats.push(codecStats);
    }

    return stats;
  }
}

function sameCodecPreferences(
  left: readonly RTCRtpCodecParameters[] | undefined,
  right: readonly RTCRtpCodecParameters[] | undefined,
) {
  if (left === right) return true;
  if (left == undefined || right == undefined || left.length !== right.length) {
    return false;
  }
  return stableCodecValue(left) === stableCodecValue(right);
}

function stableCodecValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableCodecValue).join(",")}]`;
  }
  if (value != undefined && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableCodecValue(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

export const Inactive = "inactive";
export const Sendonly = "sendonly";
export const Recvonly = "recvonly";
export const Sendrecv = "sendrecv";

export const Directions = [Inactive, Sendonly, Recvonly, Sendrecv] as const;

export type MediaDirection = (typeof Directions)[number];
export type CurrentDirection = MediaDirection | "stopped";

type SimulcastDirection = "send" | "recv";

export interface RTCRtpEncodingParameters {
  active?: boolean;
  rid?: string;
  maxBitrate?: number;
}

export interface TransceiverOptions {
  direction: MediaDirection;
  sendEncodings: RTCRtpEncodingParameters[];
  simulcast: { direction: SimulcastDirection; rid: string }[];
  streams: MediaStream[];
}
