import { randomUUID } from "crypto";
import { Event } from "../imports/common";
import {
  type Extensions,
  type RtcpPacket,
  type RtpHeader,
  RtpPacket,
} from "../imports/rtp";
import { OverconstrainedError } from "../overconstrainedError";
import type { Kind } from "../types/domain";
import { DomEventTarget } from "./domEventTarget";
import type { RTCRtpCodecParameters } from "./parameters";
import type { SendRtpOptions } from "./rtpSender";
import {
  constraintFitnessDistance,
  findFailedRequiredConstraint,
  findUnsupportedRequiredConstraint,
  stripUnsupportedConstraints,
  type WeriftMediaTrackCapabilities,
  type WeriftMediaTrackConstraints,
  type WeriftMediaTrackSettings,
} from "./trackConstraints";

/**
 * The event object passed to the `on*` handlers of {@link MediaStreamTrack}
 * and {@link MediaStream}. It is structural so that a DOM `Event` (and a DOM
 * `MediaStreamTrackEvent`) is assignable to it and a werift handler can be
 * typed by the DOM `onended` / `onaddtrack` types.
 */
export interface WeriftEventLike {
  readonly type: string;
}

/** An `on*` event handler attribute of {@link MediaStreamTrack} / {@link MediaStream}. */
export type WeriftEventHandler<E = WeriftEventLike> = ((ev: E) => any) | null;

/**
 * Set the settings and the applied constraints of a track created by a media
 * source (the polyfill's `getUserMedia`).
 * @internal
 */
export function setTrackMediaSettings(
  track: MediaStreamTrack,
  settings: WeriftMediaTrackSettings,
  /** Unknown constraint names are dropped. */
  constraints: object,
) {
  track.sourceSettings = { ...settings };
  track.appliedConstraints = stripUnsupportedConstraints(
    constraints as { [key: string]: unknown },
  );
}

/**
 * How an RTP packet is classified at the moment it is delivered on
 * {@link MediaStreamTrack.onReceiveRtp}.
 *
 * - `media`: normal media (including RED-recovered audio blocks)
 * - `padding`: RFC 3550 padding-only (e.g. GCC probe). Payload is empty after
 *   deserialize; do not decode. TWCC/NACK still observed it.
 * - `retransmission`: RTX unwrapped onto the original media SSRC
 * - `unknownPayload`: raw packet of a payload type that was not negotiated,
 *   delivered only with `deliverUnknownPayloadRtp`. Not counted in statistics
 *   or NACK, and it neither unmutes the track nor updates `track.header`.
 */
export const RtpReceivePacketType = {
  media: "media",
  padding: "padding",
  retransmission: "retransmission",
  unknownPayload: "unknownPayload",
} as const;
export type RtpReceivePacketType =
  (typeof RtpReceivePacketType)[keyof typeof RtpReceivePacketType];

export type RtpReceiveInfo = {
  type: RtpReceivePacketType;
  /**
   * What the header extension IDs of the packet mean: the ID → URI list
   * negotiated at delivery for the m-line that received it. Pass it to `RTCRtpSender.sendRtp()`
   * as `sourceHeaderExtensions` when forwarding the packet. Unset for a packet
   * that was not received from a connection.
   */
  headerExtensions?: readonly { id: number; uri: string }[];
};

/** Options of {@link MediaStreamTrack.notifySourceChanged}. */
export interface MediaStreamTrackSourceChangeOptions {
  /**
   * RTP timestamp increment from the last packet written into this track
   * (also one the sender dropped from its queue) to the new source's first
   * packet; omitted: 1 from the last sent packet (tests/media/rtpSender.test.ts "notifySourceChanged の timestampStep は、境界で捨てた送信キュー待ちのパケットも含めて最後に書き込んだパケットから数える").
   */
  timestampStep?: number;
}

export function setTrackSourceCodecs(
  track: MediaStreamTrack,
  codecs: readonly RTCRtpCodecParameters[] | undefined,
) {
  track.sourceCodecsCaptured = true;
  track.sourceCodecs = codecs;
}

export function getTrackSourceCodecs(
  track: MediaStreamTrack | undefined | null,
) {
  return track?.sourceCodecs;
}

export function captureTrackSourceCodecs(track: MediaStreamTrack) {
  if (track.sourceCodecsCaptured) return;
  track.sourceCodecsCaptured = true;
  if (track.codec != undefined) {
    track.sourceCodecs = [track.codec];
  }
}

class TrackBroadcastSource {
  private readonly tracks = new Set<MediaStreamTrack>();
  private readonly upstreamStops = new Set<() => void>();

  attach(track: MediaStreamTrack) {
    this.tracks.add(track);
  }

  detach(track: MediaStreamTrack) {
    this.tracks.delete(track);
    if (this.tracks.size > 0) {
      return;
    }
    for (const stop of [...this.upstreamStops]) {
      stop();
    }
    this.upstreamStops.clear();
  }

  addUpstreamStop(stop: () => void) {
    const once = () => {
      this.upstreamStops.delete(once);
      stop();
    };
    this.upstreamStops.add(once);
  }

  /** Takes over `packet`: the caller must not use it afterwards. */
  deliverRtp(
    packet: RtpPacket,
    extensions?: Extensions,
    info?: RtpReceiveInfo,
  ) {
    if (this.tracks.size === 1) {
      const [track] = this.tracks;
      track.applyIncomingRtp(packet, extensions, info);
      return;
    }
    const live = [...this.tracks].filter((track) => !track.stopped);
    // `packet` is the caller's own copy, so the last track takes it as is.
    live.forEach((track, i) => {
      const own = i === live.length - 1 ? packet : packet.clone();
      track.applyIncomingRtp(own, extensions, info);
    });
  }

  deliverRtcp(packet: RtcpPacket) {
    for (const track of this.tracks) {
      if (!track.stopped) {
        track.onReceiveRtcp.execute(packet);
      }
    }
  }

  deliverSourceChanged(
    header: Pick<RtpHeader, "sequenceNumber" | "timestamp">,
    options?: MediaStreamTrackSourceChangeOptions,
  ) {
    for (const track of this.tracks) {
      if (!track.stopped) {
        track.onSourceChanged.execute(header, options);
      }
    }
  }

  stopAllTracks() {
    // onended が投げても、他の track の停止は続ける。最初の例外は最後に再送出する。
    let failed: { error: unknown } | undefined;
    for (const track of [...this.tracks]) {
      try {
        track.stop();
      } catch (error) {
        failed ??= { error };
      }
    }
    if (failed) {
      throw failed.error;
    }
  }
}

/**
 * `K` narrows {@link kind} (`new MediaStreamTrack({ kind: "audio" })` is a
 * `MediaStreamTrack<"audio">`), so that an audio track is assignable to typings
 * that specialize the DOM track by kind (such as `MediaStreamAudioTrack` of
 * `@types/dom-mediacapture-transform`).
 *
 * DOM compatibility covers assigning a werift track to the DOM
 * `MediaStreamTrack` type and the members DOM-typed libraries such as
 * `mediasoup-client` use; events follow the DOM through
 * {@link DomEventTarget}. werift-specific behavior (RTP I/O, `"ended"` on
 * {@link stop}, constraints that cannot reconfigure a source) is documented on
 * each member.
 */
export class MediaStreamTrack<K extends Kind = Kind> extends DomEventTarget {
  readonly uuid = randomUUID().toString();
  /**MediaStream ID*/
  streamId?: string;
  remote = false;
  label: string;
  kind!: K;
  /**
   * Track ID, decided when the track is created. Defaults to {@link uuid} when
   * not given to the constructor. Attaching the track to an `RTCRtpSender`
   * does not change it; `trackIdentifier` in stats is this value. The track ID
   * a sender writes in SDP (`a=msid`) is `RTCRtpSender.trackId`.
   * @see tests/integrate/getStats.test.ts "addTrack, addTransceiver and replaceTrack keep the id of the track"
   */
  id!: string;
  /**mediaSsrc */
  ssrc?: number;
  rid?: string;
  header?: RtpHeader;
  codec?: RTCRtpCodecParameters;
  /**todo impl */
  enabled = true;
  /** DOM `contentHint`. Stored only; werift does not change encoding by it. */
  contentHint = "";
  /**
   * DOM `onended`, a listener of `"ended"` at the position where it was first
   * set (see {@link DomEventTarget}). Unlike the DOM, werift also dispatches
   * `"ended"` when {@link stop} is called, once per track.
   */
  get onended(): WeriftEventHandler {
    return this.getEventHandler("ended");
  }
  set onended(handler: WeriftEventHandler) {
    this.setEventHandler("ended", handler);
  }
  /**
   * DOM `onmute`. werift does not detect a muted source and never dispatches
   * `"mute"` itself; the handler runs for a `"mute"` event passed to
   * `dispatchEvent`.
   */
  get onmute(): WeriftEventHandler {
    return this.getEventHandler("mute");
  }
  set onmute(handler: WeriftEventHandler) {
    this.setEventHandler("mute", handler);
  }
  /**
   * DOM `onunmute`. werift changes {@link muted} on the first received media
   * packet without dispatching `"unmute"`; the handler runs for an `"unmute"`
   * event passed to `dispatchEvent`.
   */
  get onunmute(): WeriftEventHandler {
    return this.getEventHandler("unmute");
  }
  set onunmute(handler: WeriftEventHandler) {
    this.setEventHandler("unmute", handler);
  }

  readonly onReceiveRtp = new Event<
    [RtpPacket, Extensions?, RtpReceiveInfo?]
  >();
  readonly onReceiveRtcp = new Event<[RtcpPacket]>();
  readonly onSourceChanged = new Event<
    [
      Pick<RtpHeader, "sequenceNumber" | "timestamp">,
      MediaStreamTrackSourceChangeOptions?,
    ]
  >();

  stopped = false;
  muted = true;
  /**
   * @internal The codecs the source produces, set by
   * {@link setTrackSourceCodecs} or captured from `codec` when the track is
   * first attached to a sender ({@link captureTrackSourceCodecs}).
   */
  sourceCodecs?: readonly RTCRtpCodecParameters[];
  /** @internal Whether {@link sourceCodecs} is already decided. */
  sourceCodecsCaptured = false;
  /**
   * @internal The settings the media source reported
   * ({@link setTrackMediaSettings}); `undefined` for a track werift created
   * without a media source.
   */
  sourceSettings?: WeriftMediaTrackSettings;
  /** @internal The constraints most recently applied to this track. */
  appliedConstraints: WeriftMediaTrackConstraints = {};
  private broadcastSource: TrackBroadcastSource;

  constructor(
    props: Partial<MediaStreamTrack<K>> &
      Pick<MediaStreamTrack<K>, "kind"> & {
        broadcastSource?: TrackBroadcastSource;
      },
  ) {
    super();
    const sharedSource = props.broadcastSource;
    Object.assign(this, props);
    this.id ??= this.uuid;
    this.broadcastSource = sharedSource ?? new TrackBroadcastSource();
    if (!this.stopped) {
      this.broadcastSource.attach(this);
    }

    this.onReceiveRtp.subscribe((rtp, _extensions, info) => {
      if (info?.type === RtpReceivePacketType.unknownPayload) return;
      this.header = rtp.header;
      if (
        info?.type === RtpReceivePacketType.media ||
        info?.type === RtpReceivePacketType.retransmission ||
        info?.type === undefined
      ) {
        this.muted = false;
      }
    });

    this.label = `${this.remote ? "remote" : "local"} ${this.kind}`;
  }

  get readyState(): "live" | "ended" {
    return this.stopped ? "ended" : "live";
  }

  /**
   * @internal Runs once when {@link stop} ends this track, before it is
   * marked ended (the owner of a capture source releases it).
   * @see tests/nonstandard/navigator.test.ts "stopping a track stops its source once and forgets it"
   */
  readonly onStopping = new Event<[]>();

  stop = () => {
    if (this.stopped) {
      return;
    }
    this.onStopping.execute();
    this.stopped = true;
    this.muted = true;
    this.onReceiveRtp.complete();
    // listener / onended の例外は DomEventTarget が記録して隔離するので、detach は必ず行われる。
    this.dispatchEvent(new globalThis.Event("ended"));
    this.broadcastSource.detach(this);
  };

  /**
   * DOM `getSettings()`. A track from the polyfill's `getUserMedia` reports
   * the `deviceId` / `groupId` / `mimeType` its media register was selected
   * by; another track reports what its {@link codec} tells (`mimeType`, and
   * `sampleRate` / `channelCount` for audio). An ended track reports only the
   * inherent `deviceId` / `groupId`, as the DOM does.
   */
  getSettings(): WeriftMediaTrackSettings {
    const settings = this.currentSettings();
    if (!this.stopped) {
      return settings;
    }
    // ended の track は inherent な deviceId / groupId だけを返す（mediacapture-main の getSettings）。
    const inherent: WeriftMediaTrackSettings = {};
    if (settings.deviceId != undefined) {
      inherent.deviceId = settings.deviceId;
    }
    if (settings.groupId != undefined) {
      inherent.groupId = settings.groupId;
    }
    return inherent;
  }

  private currentSettings(): WeriftMediaTrackSettings {
    if (this.sourceSettings) {
      return { ...this.sourceSettings };
    }
    const settings: WeriftMediaTrackSettings = {};
    if (this.codec) {
      settings.mimeType = this.codec.mimeType;
      if (this.kind === "audio") {
        settings.sampleRate = this.codec.clockRate;
        if (this.codec.channels != undefined) {
          settings.channelCount = this.codec.channels;
        }
      }
    }
    return settings;
  }

  /**
   * DOM `getConstraints()`: the constraints most recently applied by
   * `getUserMedia` (limited to the constraints werift understands: `deviceId`,
   * `groupId`, `mimeType`) or {@link applyConstraints} (kept as given).
   */
  getConstraints(): WeriftMediaTrackConstraints {
    return structuredClone(this.appliedConstraints);
  }

  /**
   * DOM `getCapabilities()`. werift cannot reconfigure a source, so the only
   * capabilities are the `deviceId` / `groupId` it was selected by.
   */
  getCapabilities(): WeriftMediaTrackCapabilities {
    const capabilities: WeriftMediaTrackCapabilities = {};
    const { deviceId, groupId } = this.getSettings();
    if (deviceId != undefined) {
      capabilities.deviceId = deviceId;
    }
    if (groupId != undefined) {
      capabilities.groupId = groupId;
    }
    return capabilities;
  }

  /**
   * DOM `applyConstraints()`. werift cannot reconfigure a source, so the
   * current settings are the only possible settings: a required (`exact`)
   * constraint they do not satisfy rejects with `OverconstrainedError` and
   * keeps the previous constraints (so does a required constraint on a name werift cannot honor, such as `width`); otherwise the constraints, including such ideal ones, are stored
   * (see {@link getConstraints}) and the settings stay the same. An ended
   * track is checked against its ended settings ({@link getSettings}).
   */
  async applyConstraints(
    constraints: WeriftMediaTrackConstraints = {},
  ): Promise<void> {
    const unsupported = findUnsupportedRequiredConstraint(
      constraints as { [key: string]: unknown },
    );
    if (unsupported != undefined) {
      throw new OverconstrainedError(
        unsupported,
        "Cannot satisfy required constraints",
      );
    }
    const { advanced: _advanced, ...basic } = stripUnsupportedConstraints(
      constraints as { [key: string]: unknown },
    );
    const settings = this.getSettings();
    if (
      constraintFitnessDistance(settings, basic, "ideal") ===
      Number.POSITIVE_INFINITY
    ) {
      throw new OverconstrainedError(
        findFailedRequiredConstraint([settings], basic) ?? "",
        "Cannot satisfy required constraints",
      );
    }
    // 未対応名の ideal 制約も捨てず、getConstraints() で返せるよう複製して保持する。
    this.appliedConstraints = structuredClone(constraints);
  }

  /**
   * Send a packet with the senders of this track.
   * `options.sourceHeaderExtensions` is that of `RTCRtpSender.sendRtp()`: pass
   * `info.headerExtensions` of the {@link onReceiveRtp} the packet came from
   * to have its header extensions sent under each sender's own IDs.
   * @see tests/media/headerExtensionForwarding.test.ts
   */
  writeRtp = (rtp: RtpPacket | Buffer, options?: SendRtpOptions) => {
    if (this.remote) {
      throw new Error("this is remoteTrack");
    }

    const packet = Buffer.isBuffer(rtp)
      ? RtpPacket.deSerialize(rtp)
      : rtp.clone();
    packet.header.payloadType =
      this.codec?.payloadType ?? packet.header.payloadType;
    const headerExtensions = options?.sourceHeaderExtensions;
    this.broadcastSource.deliverRtp(
      packet,
      undefined,
      headerExtensions && {
        type: RtpReceivePacketType.media,
        headerExtensions,
      },
    );
  };

  writeRtcp = (rtcp: RtcpPacket) => {
    this.broadcastSource.deliverRtcp(rtcp);
  };

  /**
   * Tell the senders of this track that the RTP written with {@link writeRtp}
   * now comes from another source (for example a recreated upstream
   * connection): each `RTCRtpSender` continues its sequence number and
   * timestamp (see `options.timestampStep`). `header` is not used. Without an
   * `RTCRtpSender`, use `RtpTimelineRewriter`.
   * @throws RangeError unless `timestampStep` is an integer in `[0, 2^32 - 1]` (tests/pbt/notifySourceChanged/notifySourceChangedProperty.test.ts "rejects %s with RangeError")
   */
  notifySourceChanged(
    header: Pick<RtpHeader, "sequenceNumber" | "timestamp">,
    options?: MediaStreamTrackSourceChangeOptions,
  ) {
    const step = options?.timestampStep;
    if (
      step !== undefined &&
      !(Number.isInteger(step) && step >= 0 && step <= 0xffff_ffff)
    ) {
      throw new RangeError(
        `timestampStep must be an integer in [0, 4294967295]: ${String(step)}`,
      );
    }
    this.broadcastSource.deliverSourceChanged(header, options);
  }

  applyIncomingRtp(
    packet: RtpPacket,
    extensions?: Extensions,
    info?: RtpReceiveInfo,
  ) {
    if (this.stopped) {
      return;
    }
    this.onReceiveRtp.execute(packet, extensions, info);
  }

  bindUpstreamStop(stop: () => void) {
    this.broadcastSource.addUpstreamStop(stop);
  }

  stopMediaSource() {
    this.broadcastSource.stopAllTracks();
  }

  clone(): MediaStreamTrack<K> {
    const cloned = new MediaStreamTrack<K>({
      kind: this.kind,
      remote: this.remote,
      enabled: this.enabled,
      muted: this.muted,
      stopped: this.stopped,
      codec: this.codec,
      ssrc: this.ssrc,
      rid: this.rid,
      header: this.header,
      contentHint: this.contentHint,
      broadcastSource: this.broadcastSource,
    });
    // DOM の clone と同じく settings と constraints を引き継ぐ。
    if (this.sourceSettings) {
      cloned.sourceSettings = { ...this.sourceSettings };
    }
    cloned.appliedConstraints = structuredClone(this.appliedConstraints);
    if (this.sourceCodecsCaptured) {
      setTrackSourceCodecs(cloned, this.sourceCodecs);
    } else {
      captureTrackSourceCodecs(cloned);
    }
    return cloned;
  }
}

/**
 * A werift media stream, assignable to the DOM `MediaStream` type; events
 * follow the DOM through {@link DomEventTarget}.
 */
export class MediaStream extends DomEventTarget {
  id!: string;
  tracks: MediaStreamTrack[] = [];
  /**
   * DOM `onaddtrack`. The DOM fires `"addtrack"` only when the user agent adds
   * a track; werift never does, and {@link addTrack} does not fire it either.
   * The handler runs for an `"addtrack"` event passed to `dispatchEvent`.
   */
  get onaddtrack(): WeriftEventHandler {
    return this.getEventHandler("addtrack");
  }
  set onaddtrack(handler: WeriftEventHandler) {
    this.setEventHandler("addtrack", handler);
  }
  /** DOM `onremovetrack`. werift never dispatches `"removetrack"`, as {@link onaddtrack}. */
  get onremovetrack(): WeriftEventHandler {
    return this.getEventHandler("removetrack");
  }
  set onremovetrack(handler: WeriftEventHandler) {
    this.setEventHandler("removetrack", handler);
  }

  constructor(props: Partial<MediaStream> | MediaStreamTrack[] = {}) {
    super();
    if (Array.isArray(props)) {
      this.tracks = props;
    } else {
      Object.assign(this, props);
    }
    this.id ??= randomUUID().toString();
  }

  addTrack(track: MediaStreamTrack) {
    track.streamId = this.id;
    this.tracks.push(track);
  }

  removeTrack(track: MediaStreamTrack) {
    this.tracks = this.tracks.filter((currentTrack) => currentTrack !== track);
    if (track.streamId === this.id) {
      track.streamId = undefined;
    }
  }

  getTracks() {
    return this.tracks;
  }

  getAudioTracks(): MediaStreamTrack<"audio">[] {
    return this.tracks.filter(
      (track): track is MediaStreamTrack<"audio"> => track.kind === "audio",
    );
  }

  getVideoTracks(): MediaStreamTrack<"video">[] {
    return this.tracks.filter(
      (track): track is MediaStreamTrack<"video"> => track.kind === "video",
    );
  }

  getTrackById(id: string): MediaStreamTrack | null {
    return this.tracks.find((track) => track.id === id) ?? null;
  }

  get active() {
    return this.tracks.some((track) => !track.stopped);
  }

  clone() {
    const cloned = new MediaStream();
    for (const track of this.tracks) {
      cloned.addTrack(track.clone());
    }
    return cloned;
  }
}
