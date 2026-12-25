import type { CompatibilityOptionValue } from "./api/compatibilityOptions";
import { DISCARD_HOST, DISCARD_PORT, isSupportedMediaKind } from "./const";
import { createWebRtcDomException } from "./errors";
import type { RTCRtpTransceiver } from "./media";
import {
  type RTCRtpCodecParameters,
  type RTCRtpHeaderExtensionParameters,
  RTCRtpSimulcastParameters,
} from "./media/parameters";
import type { MediaDirection } from "./media/rtpTransceiver";
import {
  addSDPHeader,
  type BundlePolicy,
  codecParametersFromString,
  GroupDescription,
  MediaDescription,
  type RTCSessionDescriptionInit,
  SessionDescription,
  SsrcDescription,
} from "./sdp";
import type { RTCDtlsTransport } from "./transport/dtls";
import type { RTCSctpTransport } from "./transport/sctp";
import { andDirection } from "./utils";

export class SDPManager {
  currentLocalDescription?: SessionDescription;
  currentRemoteDescription?: SessionDescription;
  pendingLocalDescription?: SessionDescription;
  pendingRemoteDescription?: SessionDescription;
  readonly cname: string;
  readonly midSuffix: boolean;
  readonly bundlePolicy?: BundlePolicy;
  readonly mLineReuse: MLineReuse;
  readonly bundleCandidates: BundleCandidates;
  /** `PeerConfig.iceRenomination`: descriptions advertise `a=ice-options:renomination`. */
  readonly iceRenomination: boolean;
  private readonly baseIceOptions: string[];
  private readonly iceOptionSped: () => boolean;

  private seenMid = new Set<string>();
  /**
   * The transport whose generation `addTransportDescription` last wrote into
   * an m-line. ICE credentials do not identify a transport: a transport
   * created next to a live one inherits its credentials.
   */
  private describedTransport = new WeakMap<
    MediaDescription,
    RTCDtlsTransport
  >();

  constructor({
    cname,
    midSuffix,
    bundlePolicy,
    mLineReuse,
    bundleCandidates,
    iceRenomination,
    iceOptionIce2,
    iceOptionSped,
  }: {
    cname: string;
    midSuffix?: boolean;
    bundlePolicy?: BundlePolicy;
    mLineReuse?: MLineReuse;
    bundleCandidates?: BundleCandidates;
    iceRenomination?: boolean;
    /** Add `ice2` (RFC 8445 §10) to the local ice-options. */
    iceOptionIce2?: boolean;
    /**
     * Add `sped` while it returns true (`PeerConfig.sped`, which may change
     * until a DTLS transport exists).
     */
    iceOptionSped?: () => boolean;
  }) {
    this.cname = cname;
    this.midSuffix = midSuffix ?? false;
    this.bundlePolicy = bundlePolicy;
    this.mLineReuse = mLineReuse ?? "standard";
    this.bundleCandidates = bundleCandidates ?? "legacy";
    this.iceRenomination = iceRenomination ?? false;
    this.baseIceOptions = [
      "trickle",
      ...(iceOptionIce2 ? ["ice2"] : []),
      ...(this.iceRenomination ? ["renomination"] : []),
    ];
    this.iceOptionSped = iceOptionSped ?? (() => false);
  }

  /**
   * Local `a=ice-options` tokens written on every m-line. With SPED this
   * includes `sped`: draft-hancke-webrtc-sped-00 negotiates SPED in band, but
   * Chromium (`WebRTC-IceHandshakeDtls`) and Pion only keep it when the offer
   * advertises `sped`, so a werift offer without it turns SPED off on them
   * (`e2e/tests/sped`, `npm run sped:ci` in `e2e/`).
   * @see tests/integrate/iceOptions.test.ts "sped: true の offer / answer は全 m-line に a=ice-options:trickle sped を出力し、sped なしでは出さない"
   */
  get iceOptions(): string {
    return [
      ...this.baseIceOptions,
      ...(this.iceOptionSped() ? ["sped"] : []),
    ].join(" ");
  }

  get localDescription() {
    if (!this._localDescription) {
      return undefined;
    }
    return this._localDescription.toJSON();
  }

  get remoteDescription() {
    if (!this._remoteDescription) {
      return undefined;
    }
    return this._remoteDescription.toJSON();
  }

  /**@private */
  get _localDescription() {
    return this.pendingLocalDescription || this.currentLocalDescription;
  }

  /**@private */
  get _remoteDescription() {
    return this.pendingRemoteDescription || this.currentRemoteDescription;
  }

  get inactiveRemoteMedia() {
    return this._remoteDescription?.media?.find?.(
      (m) => m.direction === "inactive",
    );
  }

  /**
   * MediaDescriptionをトランシーバー用に作成
   */
  createMediaDescriptionForTransceiver(
    transceiver: RTCRtpTransceiver,
    direction: MediaDirection,
    /** codecs to describe; the transceiver's negotiated codecs by default */
    codecs: RTCRtpCodecParameters[] = transceiver.codecs,
  ): MediaDescription {
    const media = new MediaDescription(
      transceiver.kind,
      9,
      "UDP/TLS/RTP/SAVPF",
      codecs.map((c) => c.payloadType),
    );
    media.direction = direction;
    media.msids = transceiver.msids;
    media.rtp = {
      codecs,
      headerExtensions: transceiver.headerExtensions,
      muxId: transceiver.mid ?? undefined,
    };
    media.rtcpHost = "0.0.0.0";
    media.rtcpPort = 9;
    media.rtcpMux = true;

    media.ssrc = [
      new SsrcDescription({ ssrc: transceiver.sender.ssrc, cname: this.cname }),
    ];

    if (transceiver.options.simulcast) {
      media.simulcastParameters = transceiver.options.simulcast.map(
        (o) => new RTCRtpSimulcastParameters(o),
      );
    }

    if (media.rtp.codecs.find((c) => c.name.toLowerCase() === "rtx")) {
      media.ssrc.push(
        new SsrcDescription({
          ssrc: transceiver.sender.rtxSsrc,
          cname: this.cname,
        }),
      );
      media.ssrcGroup = [
        new GroupDescription("FID", [
          transceiver.sender.ssrc.toString(),
          transceiver.sender.rtxSsrc.toString(),
        ]),
      ];
    }

    this.addTransportDescription(media, transceiver.dtlsTransport);
    return media;
  }

  /**
   * 拒否 / 停止した m-line を作成する (RFC 3264 §6 / RFC 8829 §5.3.1)。
   * port は 0、proto と MID は元の m-line を保ち、fmt は少なくとも 1 token 残す。
   * 拒否 m-line は RTP/RTCP を流さないので `a=rtcp` / `a=rtcp-mux` を載せない (#705 以降の出力形式を保つ)。
   */
  createRejectedMediaDescription(
    source: {
      kind: MediaDescription["kind"];
      profile: string;
      fmt: (string | number)[];
      codecs: RTCRtpCodecParameters[];
      mid?: string;
    },
    dtlsTransport?: RTCDtlsTransport,
  ): MediaDescription {
    const format = source.fmt[0] ?? source.codecs[0]?.payloadType ?? 0;
    const media = new MediaDescription(source.kind, 0, source.profile, [
      format,
    ] as string[] | number[]);
    media.host = DISCARD_HOST;
    media.direction = "inactive";
    media.rtp = {
      codecs: source.codecs.filter(
        (codec) => codec.payloadType?.toString() === format.toString(),
      ),
      headerExtensions: [],
      muxId: source.mid,
    };
    if (dtlsTransport) {
      // 候補は載せず、ICE / DTLS の識別子だけを残す
      media.iceParams = dtlsTransport.iceTransport.localParameters;
      media.dtlsParams = dtlsTransport.localParameters;
    }
    return media;
  }

  /**
   * MediaDescriptionをSCTP用に作成
   */
  createMediaDescriptionForSctp(sctp: RTCSctpTransport): MediaDescription {
    const media = new MediaDescription(
      "application",
      DISCARD_PORT,
      "UDP/DTLS/SCTP",
      ["webrtc-datachannel"],
    );
    media.sctpPort = sctp.port;
    media.rtp.muxId = sctp.mid;
    media.sctpCapabilities = sctp.getCapabilities();

    this.addTransportDescription(media, sctp.dtlsTransport);
    return media;
  }

  /**
   * トランスポートの情報をMediaDescriptionに追加
   */
  addTransportDescription(
    media: MediaDescription,
    dtlsTransport: RTCDtlsTransport,
    { applied = false }: { applied?: boolean } = {},
  ): void {
    const generation = dtlsTransport.iceTransport.describedLocalGeneration({
      applied,
    });
    // An applied description keeps the credentials it applied: an m-line
    // BUNDLE later moved onto another transport (the tag of a first max-compat
    // offer) is not rewritten with that transport's generation.
    if (
      applied &&
      media.iceParams &&
      media.iceParams.usernameFragment !==
        generation.parameters?.usernameFragment
    ) {
      this.describedTransport.delete(media);
      return;
    }
    this.describedTransport.set(media, dtlsTransport);

    media.iceCandidates = generation.candidates;
    media.iceCandidatesComplete = generation.complete;
    media.iceParams = generation.parameters;
    media.iceOptions = this.iceOptions;

    media.host = DISCARD_HOST;
    media.port = DISCARD_PORT;

    if (media.direction === "inactive") {
      // standard は受け入れた inactive を拒否と区別するため非ゼロ port を保つ (aggressive は port 0)
      if (this.mLineReuse === "aggressive") {
        media.port = 0;
      }
      media.msids = [];
    }

    if (!media.dtlsParams) {
      media.dtlsParams = dtlsTransport.localParameters;
      if (!media.dtlsParams.fingerprints) {
        media.dtlsParams.fingerprints =
          dtlsTransport.localParameters.fingerprints;
      }
    }
  }

  /**
   * `bundleCandidates: "compatible"` (Chrome's shape; RFC 8843 §7.1.3 /
   * §7.3.1, RFC 8859 TRANSPORT category): ICE candidates belong to a
   * transport and are written once, on the m-line that owns it. A non-tag
   * m-line of a BUNDLE group that uses the tag's transport carries no
   * `a=candidate` / `a=end-of-candidates`, in every offer, answer and
   * pranswer (also a first answer and a first `max-bundle` offer). The tag
   * keeps every candidate (RFC 8839 §4.4.1.1.2, W3C localDescription), and
   * every m-line keeps `a=ice-ufrag` / `a=ice-pwd` / `a=ice-options` /
   * `a=fingerprint` / `a=setup` / `a=mid`, as Chrome does (werift's receiver
   * matches the ICE generation per m-line by its ufrag).
   *
   * The rule depends only on the description and the transports written
   * into it, so a refresh with gathered candidates keeps the shape of the
   * created description, and rollback needs no undo. An m-line on another
   * transport (a first max-compat offer, a BUNDLE split or a changed BUNDLE
   * owner), a rejected (port 0) m-line and `bundlePolicy: "disable"` keep
   * their candidates. `"legacy"` repeats them on every m-line.
   */
  private applyBundleCandidates(description: SessionDescription) {
    if (
      this.bundleCandidates !== "compatible" ||
      this.bundlePolicy === "disable"
    ) {
      return;
    }
    for (const group of description.group) {
      if (group.semantic !== "BUNDLE") continue;
      const [tagMid, ...memberMids] = group.items;
      const tag = description.media.find(
        (m) => m.port !== 0 && m.rtp.muxId === tagMid,
      );
      const tagTransport = tag && this.describedTransport.get(tag);
      const tagParams = tag?.iceParams;
      if (!tagTransport || !tagParams) continue;
      for (const mid of memberMids) {
        const media = description.media.find(
          (m) => m !== tag && m.port !== 0 && m.rtp.muxId === mid,
        );
        if (
          !media?.iceParams ||
          // tag と同じ transport の同じ generation を記述した m-line だけ
          this.describedTransport.get(media) !== tagTransport ||
          media.iceParams.usernameFragment !== tagParams.usernameFragment ||
          media.iceParams.password !== tagParams.password
        ) {
          continue;
        }
        media.iceCandidates = [];
        media.iceCandidatesComplete = false;
      }
    }
  }

  /**
   * 一意のMIDを割り当て
   */
  allocateMid(type: "dc" | "av" | "" = ""): string {
    let mid = "";
    for (let i = 0; ; ) {
      // rfc9143.html#name-security-considerations
      // SHOULD be 3 bytes or fewer to allow them to efficiently fit into the MID RTP header extension
      mid = (i++).toString() + type;
      if (!this.seenMid.has(mid)) break;
    }
    this.seenMid.add(mid);
    return mid;
  }

  parseSdp({
    sdp,
    isLocal,
    signalingState,
    type,
  }: {
    sdp: string;
    isLocal: boolean;
    signalingState: string;
    type: "offer" | "answer" | "pranswer";
  }): SessionDescription {
    const description = SessionDescription.parse(sdp);
    if (!isLocal && type === "offer") {
      this.acceptBundleOnlyMedia(description);
      this.rejectUnsupportedMedia(description);
    }
    this.validateDescription({ description, isLocal, signalingState, type });
    if (!isLocal && type !== "offer") this.alignInitialAnswerMids(description);
    this.validateSections(description, type, isLocal);
    description.type = type;
    return description;
  }

  /**
   * RFC 8843 §6 / §7.3.3: a port 0 m-line with `a=bundle-only` (Firefox
   * writes every non-tagged m-line of a re-offer, an ICE restart offer and a
   * `max-bundle` first offer this way) is not rejected: an answerer that
   * accepts the BUNDLE group accepts it as a bundled non-tagged m-line. Such
   * an m-line takes `DISCARD_PORT`, so every later "port 0 = rejected"
   * check treats it like any other bundled non-tagged m-line, and the answer
   * writes it like one (port 9 + `c=IN IP4 0.0.0.0` and no `a=bundle-only`,
   * as Chrome and Firefox answer; RFC 8843 §7.3.1 would write port 0).
   *
   * It stays rejected (JSEP §5.10: it is "as if" rejected) when werift does
   * not accept BUNDLE (`bundlePolicy: "disable"`), when its MID is in no
   * BUNDLE group, or when it is the offerer-tagged m-line (first MID of the
   * group, which RFC 8843 §6 forbids to be bundle-only: such an offer throws) or the tagged m-line
   * itself is rejected.
   */
  private acceptBundleOnlyMedia(offer: SessionDescription) {
    for (const group of offer.group) {
      if (group.semantic !== "BUNDLE") continue;
      // RFC 8843 §6: the offerer-tagged m-line must not be bundle-only, so an
      // offer that marks it so is invalid whatever the bundlePolicy.
      const tagMid = group.items[0];
      if (offer.media.find((m) => m.rtp.muxId === tagMid)?.bundleOnly) {
        throw new Error(
          `BUNDLE tag m-line (mid=${tagMid}) must not have a=bundle-only (RFC 8843 section 6)`,
        );
      }
    }
    if (this.bundlePolicy === "disable") return;
    for (const group of offer.group) {
      if (group.semantic !== "BUNDLE") continue;
      const [tagMid, ...members] = group.items;
      const tag = offer.media.find((media) => media.rtp.muxId === tagMid);
      if (!tag || tag.port === 0) continue;
      for (const media of offer.media) {
        if (
          !media.bundleOnly ||
          media.port !== 0 ||
          !media.rtp.muxId ||
          !members.includes(media.rtp.muxId)
        ) {
          continue;
        }
        media.port = DISCARD_PORT;
        media.acceptedBundleOnly = true;
      }
    }
  }

  /**
   * RFC 3264 §6 / RFC 9429 §5.3.1: an m-line whose media type werift does not
   * support is rejected on its own and the rest of the offer is negotiated.
   * Its `port` becomes 0, so every "port 0 = rejected" check applies: the
   * answer echoes it with port 0 outside the BUNDLE group, it gets no
   * transceiver and no transport (unlike an audio / video m-line without a
   * common codec, whose transceiver is stopped at the answer), and a later
   * offer may reuse its position. `offeredPort` keeps the received port for
   * `remoteDescription`. It runs after `acceptBundleOnlyMedia`, which needs
   * the received port of an unsupported BUNDLE tag.
   * @see tests/issue/985.test.ts "位置 $name の未対応 m-line だけを port 0 で拒否する"
   */
  private rejectUnsupportedMedia(offer: SessionDescription) {
    for (const media of offer.media) {
      if (isSupportedMediaKind(media.kind)) continue;
      if (media.port !== 0 && !media.acceptedBundleOnly) {
        media.offeredPort = media.port;
      }
      media.acceptedBundleOnly = false;
      media.port = 0;
    }
  }

  /**
   * RFC 3264 pairs the m-lines of an answer with the offer's by position.
   * Some servers (issue #142) answer a first offer with MIDs of their own
   * (`0_srtp` for the offered `0`): such an m-line, of the offered kind at the
   * offered position, takes the offered MID, and BUNDLE entries naming it
   * follow. This applies only before a session exists; afterwards an answer
   * MID must equal the offered one (RFC 8843), and any other mismatch is
   * rejected by validateSections.
   */
  private alignInitialAnswerMids(answer: SessionDescription) {
    const offer = this.pendingLocalDescription;
    if (
      this.currentLocalDescription ||
      this.currentRemoteDescription ||
      !offer ||
      offer.media.length !== answer.media.length
    ) {
      return;
    }
    const offeredMids = new Set(offer.media.map((media) => media.rtp.muxId));
    const renamed = new Map<string, string>();
    for (const [index, media] of answer.media.entries()) {
      const offered = offer.media[index];
      const mid = media.rtp.muxId;
      const offeredMid = offered.rtp.muxId;
      if (
        !mid ||
        !offeredMid ||
        mid === offeredMid ||
        offeredMids.has(mid) ||
        media.kind !== offered.kind ||
        answer.media.some((other) => other.rtp.muxId === offeredMid)
      ) {
        continue;
      }
      renamed.set(mid, offeredMid);
      media.rtp.muxId = offeredMid;
    }
    for (const group of answer.group) {
      group.items = group.items.map((item) => renamed.get(item) ?? item);
    }
  }

  /** Checks cross-section constraints before any media or transport is changed. */
  private validateSections(
    description: SessionDescription,
    type: "offer" | "answer" | "pranswer",
    isLocal: boolean,
  ) {
    const mids = description.media.map((media) => media.rtp.muxId);
    const presentMids = mids.filter((mid): mid is string => !!mid);
    if (new Set(presentMids).size !== presentMids.length) {
      throw createWebRtcDomException("OperationError", "Duplicate MID in SDP");
    }

    for (const group of description.group.filter(
      (group) => group.semantic === "BUNDLE",
    )) {
      // BUNDLE members are identified by exact MID (RFC 8843 section 7).
      if (
        new Set(group.items).size !== group.items.length ||
        group.items.some((mid) => !presentMids.includes(mid))
      ) {
        throw createWebRtcDomException(
          "OperationError",
          "Invalid BUNDLE group in SDP",
        );
      }
    }

    const previous = isLocal
      ? this.currentLocalDescription
      : this.currentRemoteDescription;
    if (previous) {
      for (const [index, oldMedia] of previous.media.entries()) {
        const next = description.media[index];
        // Rejected by either side of the current session (JSEP 5.2.2).
        const counterpart = isLocal
          ? this.currentRemoteDescription
          : this.currentLocalDescription;
        const reusable =
          oldMedia.port === 0 ||
          counterpart?.media[index]?.port === 0 ||
          oldMedia.direction === "inactive";
        if (
          !next ||
          (next.kind !== oldMedia.kind && oldMedia.port !== 0) ||
          (oldMedia.rtp.muxId &&
            next.rtp.muxId !== oldMedia.rtp.muxId &&
            !reusable)
        ) {
          throw createWebRtcDomException(
            "InvalidModificationError",
            "Existing m-lines must retain their order, kind and MID",
          );
        }
        if (!isLocal && !reusable && next.port !== 0) {
          this.assertStablePayloadTypes(this.negotiatedCodecs(index), next);
        }
      }
      if (!isLocal) this.assertStableHeaderExtensionIds(description);
    }

    if (type === "offer") return;
    const offer = isLocal
      ? this.pendingRemoteDescription
      : this.pendingLocalDescription;
    // RFC 3264 §6 asks for exactly the offer's m-lines. A remote answer that
    // answers only the leading ones (a peer re-sending its previous answer)
    // is accepted as develop did: the m-lines it leaves out are rejected by it.
    const shorterRemote =
      !isLocal && !!offer && description.media.length < offer.media.length;
    if (
      !offer ||
      (description.media.length !== offer.media.length && !shorterRemote)
    ) {
      throw createWebRtcDomException(
        "InvalidModificationError",
        "Answer m-lines must match the offer",
      );
    }
    for (const [index, media] of description.media.entries()) {
      const offered = offer.media[index];
      // Test: tests/issue/985.test.ts "remote $type の kind が offer と違えば InvalidAccessError で拒否し、状態を変えない ($from → $to)"
      if (!isLocal && media.kind !== offered.kind) {
        throw createWebRtcDomException(
          "InvalidAccessError",
          "The media type of an answer m-line must match the offer",
        );
      }
      if (
        media.kind !== offered.kind ||
        (offered.rtp.muxId && media.rtp.muxId !== offered.rtp.muxId)
      ) {
        throw createWebRtcDomException(
          "InvalidModificationError",
          "Answer m-lines must match the offer",
        );
      }
      if (media.port !== 0 && offered.port === 0) {
        throw createWebRtcDomException(
          "InvalidModificationError",
          "Answer cannot accept a rejected m-line",
        );
      }
    }
  }

  /**
   * The current session uses only what both current descriptions carry for an
   * m-line: an offer may list payload types and header extensions the answer
   * did not accept, and those are free to be offered again with another value.
   */
  private negotiatedMedia(index: number) {
    const remote = this.currentRemoteDescription?.media[index];
    const local = this.currentLocalDescription?.media[index];
    if (!remote || !local || remote.port === 0 || local.port === 0) return;
    return { remote, local };
  }

  private negotiatedCodecs(index: number) {
    const media = this.negotiatedMedia(index);
    if (!media) return [];
    return media.remote.rtp.codecs.filter((codec) =>
      media.local.rtp.codecs.some((c) => c.payloadType === codec.payloadType),
    );
  }

  /**
   * The header extensions of every active m-line (port not 0) of the current
   * and pending, local and remote descriptions: the ID -> URI mappings the
   * session uses or proposes. A new m-line must not give one of these IDs to
   * another URI (`TransceiverManager.assignConfiguredHeaderExtensions`).
   *
   * Only m-lines whose MID belongs to a live (not stopped) transceiver of
   * this connection count: an m-line of a stopped or replaced transceiver
   * left in old descriptions no longer reserves its IDs.
   * @internal
   */
  sessionHeaderExtensions(
    transceivers: readonly {
      mid: string | null;
      kind: string;
      stopped: boolean;
    }[],
  ): {
    kind: string;
    headerExtensions: RTCRtpHeaderExtensionParameters[];
  }[] {
    const liveMids = new Map(
      transceivers
        .filter(
          (transceiver) => !transceiver.stopped && transceiver.mid != undefined,
        )
        .map((transceiver) => [transceiver.mid!, transceiver.kind]),
    );
    return [
      this.currentLocalDescription,
      this.pendingLocalDescription,
      this.currentRemoteDescription,
      this.pendingRemoteDescription,
    ].flatMap((description) =>
      (description?.media ?? [])
        .filter(
          (media) =>
            media.port !== 0 &&
            media.rtp.muxId != undefined &&
            liveMids.get(media.rtp.muxId) === media.kind,
        )
        .map((media) => ({
          kind: media.kind,
          headerExtensions: media.rtp.headerExtensions,
        })),
    );
  }

  /** @internal The MIDs of the applied local description that is not negotiated yet. */
  pendingLocalMids(): Set<string> {
    return new Set(
      (this.pendingLocalDescription?.media ?? []).flatMap(
        (media) => media.rtp.muxId ?? [],
      ),
    );
  }

  private negotiatedHeaderExtensions(index: number) {
    const media = this.negotiatedMedia(index);
    if (!media) return [];
    return media.remote.rtp.headerExtensions.filter((extension) =>
      media.local.rtp.headerExtensions.some(
        (e) => e.id === extension.id && e.uri === extension.uri,
      ),
    );
  }

  /**
   * RFC 8285 section 7: a header extension ID in use must not be remapped to
   * another URI within the session (Chrome rejects it too): current RTP would
   * be read with it while the description is still pending. An ID belongs to
   * its m-line and to those it is bundled with, now or in the proposal, so
   * other m-lines may use it for another URI. Adding extensions, or moving a
   * URI to a new ID, stays allowed.
   * @see tests/issue/googleMeetInterop.test.ts "BUNDLE を使わない m-line どうしは同じ ID を別の URI に使ったまま再交渉でき、同じ m-line での付け替えは拒否する"
   */
  private assertStableHeaderExtensionIds(next: SessionDescription) {
    const current = this.currentRemoteDescription;
    if (!current) return;
    const bundles = [current, next].flatMap(({ group }) =>
      group.filter(({ semantic }) => semantic === "BUNDLE"),
    );
    next.media.forEach((media, nextIndex) => {
      if (media.port === 0) return;
      const mid = media.rtp.muxId;
      const active = new Map<number, string>();
      current.media.forEach((other, index) => {
        const otherMid = other.rtp.muxId;
        const shared =
          index === nextIndex ||
          bundles.some(
            ({ items }) =>
              mid !== undefined &&
              otherMid !== undefined &&
              items.includes(mid) &&
              items.includes(otherMid),
          );
        if (!shared) return;
        for (const { id, uri } of this.negotiatedHeaderExtensions(index)) {
          active.set(id, uri);
        }
      });
      for (const { id, uri } of media.rtp.headerExtensions) {
        const used = active.get(id);
        if (used !== undefined && used !== uri) {
          throw createWebRtcDomException(
            "InvalidModificationError",
            `RTP header extension id ${id} cannot be remapped within a session`,
          );
        }
      }
    });
  }

  /**
   * RFC 3264 section 8.3.2: a dynamic payload type keeps its codec for the
   * session. A remap would change how in-flight current RTP is decoded while
   * the new description is still pending, so it is rejected before mutation.
   */
  private assertStablePayloadTypes(
    negotiated: RTCRtpCodecParameters[],
    next: MediaDescription,
  ) {
    for (const codec of next.rtp.codecs) {
      const previous = negotiated.find(
        (c) => c.payloadType === codec.payloadType,
      );
      if (!previous) continue;
      const apt = (c: typeof codec) =>
        codecParametersFromString(c.parameters ?? "")["apt"];
      if (
        previous.mimeType.toLowerCase() !== codec.mimeType.toLowerCase() ||
        previous.clockRate !== codec.clockRate ||
        (previous.channels ?? 1) !== (codec.channels ?? 1) ||
        (previous.name.toLowerCase() === "rtx" && apt(previous) !== apt(codec))
      ) {
        throw createWebRtcDomException(
          "InvalidModificationError",
          `Payload type ${codec.payloadType} cannot be remapped within a session`,
        );
      }
    }
  }

  private validateDescription({
    description,
    isLocal,
    signalingState,
    type,
  }: {
    description: SessionDescription;
    isLocal: boolean;
    signalingState: string;
    type: "offer" | "answer" | "pranswer";
  }) {
    if (isLocal) {
      if (type === "offer") {
        if (
          !["stable", "have-local-offer", "have-remote-pranswer"].includes(
            signalingState,
          )
        )
          throw createWebRtcDomException(
            "InvalidStateError",
            "Cannot handle offer in signaling state",
          );
      } else if (["answer", "pranswer"].includes(type)) {
        if (
          !["have-remote-offer", "have-local-pranswer"].includes(signalingState)
        ) {
          throw createWebRtcDomException(
            "InvalidStateError",
            "Cannot handle answer in signaling state",
          );
        }
      }
    } else {
      if (type === "offer") {
        if (
          ![
            "stable",
            "have-remote-offer",
            "have-local-offer",
            "have-local-pranswer",
          ].includes(signalingState)
        ) {
          throw createWebRtcDomException(
            "InvalidStateError",
            "Cannot handle offer in signaling state",
          );
        }
      } else if (["answer", "pranswer"].includes(type)) {
        if (
          !["have-local-offer", "have-remote-pranswer"].includes(signalingState)
        ) {
          throw createWebRtcDomException(
            "InvalidStateError",
            "Cannot handle answer in signaling state",
          );
        }
      }
    }
  }

  /**
   * オファーSDPを構築
   */
  buildOfferSdp(
    transceivers: RTCRtpTransceiver[],
    sctpTransport: RTCSctpTransport | undefined,
    /** offer codecs that differ from `transceiver.codecs` (resolveOfferCodecs) */
    offerCodecs?: ReadonlyMap<RTCRtpTransceiver, RTCRtpCodecParameters[]>,
  ): SessionDescription {
    const description = new SessionDescription();
    addSDPHeader("offer", description);

    const fallbackDtlsTransport = this.findLiveDtlsTransport(
      transceivers,
      sctpTransport,
    );

    // # handle existing transceivers / sctp
    const currentMedia = this.currentLocalDescription?.media ?? [];
    // JSEP 5.2.2: recycle eligible zero-port slots while preserving placeholders
    // for stopped m-lines whose transceiver was replaced at the same index.
    const added = transceivers.filter(
      (t) =>
        t.mid == undefined &&
        t.mLineIndex === undefined &&
        !t.stopping &&
        !t.stopped,
    );
    const placeholderIndices = new Set<number>();
    const recycledByIndex = this.planRecycledMLines(
      currentMedia,
      transceivers,
      added,
    );

    currentMedia.forEach((m, i) => {
      const recycled = recycledByIndex.get(i);
      if (recycled) {
        recycled.mid ??= this.allocateMid(this.midSuffix ? "av" : "");
        recycled.mLineIndex = i;
        description.media.push(
          this.createMediaDescriptionForTransceiver(
            recycled,
            recycled.direction,
            offerCodecs?.get(recycled),
          ),
        );
        return;
      }
      const mid = m.rtp.muxId;
      if (!mid) {
        return;
      }
      if (m.kind === "application") {
        // The m-line keeps its position without an SCTP transport: the
        // current description, not the transport, records it.
        const rejected =
          m.port === 0 || this.currentRemoteDescription?.media[i]?.port === 0;
        // The new MID an earlier createOffer() reserved for this rejected
        // position (JSEP 5.2.2): every later offer keeps it, applied or not.
        // Test: tests/negotiation/applicationRecycling.test.ts "m=application の拒否後に createOffer() を繰り返しても、同じ位置と MID を 1 本だけ offer する (%i 回)"
        const reserved =
          rejected &&
          sctpTransport?.mid != undefined &&
          sctpTransport.mLineIndex === i &&
          ![this.currentLocalDescription, this.currentRemoteDescription].some(
            (d) =>
              d?.media.some((media) => media.rtp.muxId === sctpTransport.mid),
          );
        let placed = sctpTransport?.mid === mid || reserved;
        if (sctpTransport && sctpTransport.mid == undefined) {
          // An unbound transport (createDataChannel) takes a rejected
          // position with a new MID, like a transceiver reusing a stopped
          // position of its kind, and keeps the MID of any other position.
          sctpTransport.mid = rejected
            ? this.allocateMid(this.midSuffix ? "dc" : "")
            : mid;
          placed = true;
        }
        if (sctpTransport && placed) {
          sctpTransport.mLineIndex = i;
          description.media.push(
            this.createMediaDescriptionForSctp(sctpTransport),
          );
          return;
        }
        // No SCTP transport for this position: it stays rejected (port 0).
        description.media.push(
          this.createRejectedMediaDescription(
            {
              kind: m.kind,
              profile: m.profile,
              fmt: m.fmt,
              codecs: [],
              mid,
            },
            fallbackDtlsTransport,
          ),
        );
      } else {
        const transceiver = transceivers.find((t) => t.mid === mid);
        if (!transceiver) {
          // 再利用で transceiver が外れた位置は、新しい transceiver が来るまで port 0 で保つ
          placeholderIndices.add(i);
          description.media.push(
            this.createRejectedMediaDescription(
              {
                kind: m.kind,
                profile: m.profile,
                fmt: m.fmt,
                codecs: m.rtp.codecs,
                mid,
              },
              fallbackDtlsTransport,
            ),
          );
          return;
        }
        transceiver.mLineIndex = i;
        if (transceiver.stopping || transceiver.stopped) {
          // stop() / 拒否の確定した m-line は自分の offer で port 0 にする
          description.media.push(
            this.createRejectedMediaDescription(
              {
                kind: m.kind,
                profile: m.profile,
                fmt: m.fmt,
                codecs: m.rtp.codecs,
                mid,
              },
              this.liveTransportOr(
                transceiver.dtlsTransport,
                fallbackDtlsTransport,
              ),
            ),
          );
          return;
        }
        description.media.push(
          this.createMediaDescriptionForTransceiver(
            transceiver,
            // JSEP 5.2.2: a stopping or stopped transceiver is offered as a
            // rejected (zero port) m-line.
            transceiver.stopping || transceiver.stopped
              ? "inactive"
              : transceiver.direction,
            offerCodecs?.get(transceiver),
          ),
        );
      }
    });

    // # handle new transceivers / sctp
    // A stopping or stopped transceiver never gets a new m-line (JSEP 5.2.2).
    for (const transceiver of transceivers.filter(
      (t) =>
        !t.stopping &&
        !t.stopped &&
        !description.media.find((m) => m.rtp.muxId === t.mid),
    )) {
      if (transceiver.mid == undefined) {
        transceiver.mid = this.allocateMid(this.midSuffix ? "av" : "");
      }
      const mediaDescription = this.createMediaDescriptionForTransceiver(
        transceiver,
        transceiver.direction,
        offerCodecs?.get(transceiver),
      );
      const reservedIndex = transceiver.mLineIndex;
      if (
        reservedIndex != undefined &&
        placeholderIndices.has(reservedIndex) &&
        (description.media[reservedIndex]?.kind === transceiver.kind ||
          !isSupportedMediaKind(description.media[reservedIndex].kind))
      ) {
        // 確定済みの port 0 位置を新しい MID で再利用する
        placeholderIndices.delete(reservedIndex);
        description.media[reservedIndex] = mediaDescription;
      } else {
        transceiver.mLineIndex = description.media.length;
        description.media.push(mediaDescription);
      }
    }

    if (
      sctpTransport &&
      !description.media.find(
        (m) =>
          m.kind === "application" &&
          m.port !== 0 &&
          m.rtp.muxId === sctpTransport.mid,
      )
    ) {
      sctpTransport.mLineIndex = description.media.length;
      if (sctpTransport.mid == undefined) {
        sctpTransport.mid = this.allocateMid(this.midSuffix ? "dc" : "");
      }
      description.media.push(this.createMediaDescriptionForSctp(sctpTransport));
    }

    if (this.bundlePolicy !== "disable") {
      // RFC 8843: port 0 の m-line は BUNDLE group に含めない
      const mids = description.media
        .filter((m) => m.port !== 0)
        .map((m) => m.rtp.muxId)
        .filter((v) => v) as string[];
      if (mids.length) {
        const bundle = new GroupDescription(
          "BUNDLE",
          orderBundleMids(
            mids,
            this.negotiatedBundleTags.find((tag) => mids.includes(tag)),
          ),
        );
        description.group.push(bundle);
      }
    }

    this.applyBundleCandidates(description);
    return description;
  }

  /**
   * Which `added` transceiver takes which rejected position of the current
   * description (JSEP 5.2.2), by m-line index. A stopped audio / video
   * position is reused only by the same kind (issue 705 design); the position
   * of an unsupported media type belongs to no transceiver, so audio and
   * video may both take it. Same-kind positions are filled first. A position
   * of an unsupported type that a transceiver already reserved is left to that
   * one, and a transceiver whose reserved position went to another one of its
   * kind takes a free position of an unsupported type.
   * @see tests/issue/985.test.ts "同じ kind の停止位置を、未対応 kind の位置より先に再利用する"
   */
  private planRecycledMLines(
    currentMedia: MediaDescription[],
    transceivers: RTCRtpTransceiver[],
    added: RTCRtpTransceiver[],
  ) {
    const recycled = new Map<number, RTCRtpTransceiver>();
    const waiting = [...added];
    const take = (
      index: number,
      accepts: (transceiver: RTCRtpTransceiver) => boolean,
    ) => {
      const position = waiting.findIndex(accepts);
      if (position >= 0) recycled.set(index, waiting.splice(position, 1)[0]);
    };
    // werift also writes an `inactive` m-line with port zero, so only an
    // m-line whose transceiver is gone or stopped is recyclable.
    const recyclable = [...currentMedia.entries()].filter(([index, media]) => {
      const owner = transceivers.find(
        (t) => !!media.rtp.muxId && t.mid === media.rtp.muxId,
      );
      return (
        media.kind !== "application" &&
        (!owner || owner.stopped) &&
        (media.port === 0 ||
          this.currentRemoteDescription?.media[index]?.port === 0)
      );
    });
    for (const [index, media] of recyclable) {
      take(index, (transceiver) => transceiver.kind === media.kind);
    }
    // Reserved by addTransceiver() (no MID yet) or by an offer that is not
    // committed (a MID the current description does not have).
    const reserving = transceivers.filter(
      (t) =>
        !currentMedia.some((m) => !!t.mid && m.rtp.muxId === t.mid) &&
        t.mLineIndex !== undefined &&
        !t.stopping &&
        !t.stopped,
    );
    waiting.push(...reserving.filter((t) => recycled.has(t.mLineIndex!)));
    for (const [index, media] of recyclable) {
      if (
        isSupportedMediaKind(media.kind) ||
        reserving.some((t) => t.mLineIndex === index)
      ) {
        continue;
      }
      take(index, () => true);
    }
    return recycled;
  }

  private liveTransportOr(
    dtlsTransport: RTCDtlsTransport | undefined,
    fallback: RTCDtlsTransport | undefined,
  ) {
    return dtlsTransport && dtlsTransport.state !== "closed"
      ? dtlsTransport
      : fallback;
  }

  private findLiveDtlsTransport(
    transceivers: RTCRtpTransceiver[],
    sctpTransport: RTCSctpTransport | undefined,
  ) {
    return [
      ...transceivers
        .filter((t) => !t.stopped && !t.pendingRejection)
        .map((t) => t.dtlsTransport),
      sctpTransport?.dtlsTransport,
      ...transceivers.map((t) => t.dtlsTransport),
    ].find((t): t is RTCDtlsTransport => !!t && t.state !== "closed");
  }

  /**
   * The answer the running session follows: the committed one, or the
   * pranswer of a first negotiation. A renegotiation's pranswer is not in
   * force: the transports it adds start with the final answer.
   * @internal
   */
  get answerInForce(): SessionDescription | undefined {
    const answers = [
      this.currentLocalDescription,
      this.currentRemoteDescription,
      this.pendingLocalDescription,
      this.pendingRemoteDescription,
    ];
    return answers.find((d) => d?.type === "answer" || d?.type === "pranswer");
  }

  /**確定済み answer の BUNDLE tag (各 group の先頭 MID) */
  get negotiatedBundleTags(): string[] {
    const answer = [
      this.currentLocalDescription,
      this.currentRemoteDescription,
    ].find((d) => d?.type === "answer");
    return (answer?.group ?? [])
      .filter((g) => g.semantic === "BUNDLE")
      .map((g) => g.items[0]);
  }

  /**
   * アンサーSDPを構築
   */
  buildAnswerSdp({
    transceivers,
    sctpTransport,
    signalingState,
    transportByMid,
  }: {
    transceivers: RTCRtpTransceiver[];
    sctpTransport: RTCSctpTransport | undefined;
    signalingState: string;
    transportByMid?: Map<string, RTCDtlsTransport>;
  }): SessionDescription {
    return this.buildAnswerSdpForAssociation({
      transceivers,
      sctpTransport,
      signalingState,
      transportByMid,
      startsNewDtlsAssociation: () => false,
    });
  }

  /** @internal */
  buildAnswerSdpForAssociation({
    transceivers,
    sctpTransport,
    signalingState,
    transportByMid,
    startsNewDtlsAssociation = () => false,
  }: {
    transceivers: RTCRtpTransceiver[];
    sctpTransport: RTCSctpTransport | undefined;
    signalingState: string;
    transportByMid?: Map<string, RTCDtlsTransport>;
    startsNewDtlsAssociation?: (transport: RTCDtlsTransport) => boolean;
  }): SessionDescription {
    if (
      !["have-remote-offer", "have-local-pranswer"].includes(signalingState)
    ) {
      throw new Error("createAnswer failed");
    }
    if (!this._remoteDescription) {
      throw new Error("wrong state");
    }

    const description = new SessionDescription();
    addSDPHeader("answer", description);

    const remoteDescription = this._remoteDescription;
    // werift's answer can carry `a=extmap-allow-mixed` (it reads both forms),
    // but RFC 8285 §6 only negotiates mixing when the offer has it too.
    description.extMapAllowMixed = remoteDescription.extMapAllowMixed;
    const fallbackDtlsTransport = this.findLiveDtlsTransport(
      transceivers,
      sctpTransport,
    );
    const rejectedMids = new Set<string>();

    for (const remoteMedia of remoteDescription.media) {
      let dtlsTransport: RTCDtlsTransport | undefined;
      let media: MediaDescription;
      let accepted = true;

      if (remoteMedia.port === 0) {
        if (remoteMedia.rtp.muxId) rejectedMids.add(remoteMedia.rtp.muxId);
        media = new MediaDescription(
          remoteMedia.kind,
          0,
          remoteMedia.profile,
          remoteMedia.fmt,
        );
        // RFC 8866 §5.7: without a session-level `c=`, every m-line needs
        // one, a rejected one too (Firefox refuses the answer otherwise).
        media.host = DISCARD_HOST;
        media.rtp.muxId = remoteMedia.rtp.muxId;
        media.direction = "inactive";
        description.media.push(media);
        continue;
      }

      if (["audio", "video"].includes(remoteMedia.kind)) {
        const transceiver = transceivers.find(
          (t) => t.mid != undefined && t.mid === remoteMedia.rtp.muxId,
        );
        if (!transceiver && remoteMedia.port !== 0) {
          throw new Error(
            `Transceiver with mid=${remoteMedia.rtp.muxId} not found`,
          );
        }
        // answerer の stop() だけでは port 0 にせず、次の自分の offer で停止を交渉する
        const answered =
          transceiver &&
          remoteMedia.port !== 0 &&
          !transceiver.stopped &&
          !transceiver.pendingRejection
            ? this.createMediaDescriptionForTransceiver(
                transceiver,
                transceiver.stopping
                  ? "inactive"
                  : andDirection(
                      transceiver.direction,
                      transceiver.offerDirection,
                    ),
              )
            : undefined;
        if (
          !transceiver ||
          !answered ||
          // codec のない m-line は答えられない (JSEP 5.3.1: 拒否する)。
          // stop() 直後に setCodecPreferences した transceiver など。
          answered.rtp.codecs.length === 0
        ) {
          accepted = false;
          if (remoteMedia.rtp.muxId) rejectedMids.add(remoteMedia.rtp.muxId);
          dtlsTransport = this.liveTransportOr(
            transceiver?.dtlsTransport,
            fallbackDtlsTransport,
          );
          media = this.createRejectedMediaDescription(
            {
              kind: remoteMedia.kind,
              profile: remoteMedia.profile,
              fmt: remoteMedia.fmt,
              codecs: remoteMedia.rtp.codecs,
              mid: remoteMedia.rtp.muxId,
            },
            dtlsTransport,
          );
        } else {
          media = answered;
          dtlsTransport = transceiver.dtlsTransport;
        }
      } else if (remoteMedia.kind === "application") {
        if (!sctpTransport || !sctpTransport.mid) {
          throw new Error("sctpTransport not found");
        }
        media = this.createMediaDescriptionForSctp(sctpTransport);

        dtlsTransport = sctpTransport.dtlsTransport;
      } else {
        throw new Error("invalid kind");
      }

      const proposedTransport =
        remoteMedia.rtp.muxId && transportByMid?.get(remoteMedia.rtp.muxId);
      // A rejected m-line keeps port 0: only an accepted one takes the
      // transport prepared for the pending proposal.
      if (proposedTransport && accepted) {
        dtlsTransport = proposedTransport;
        this.addTransportDescription(media, proposedTransport);
      }

      // # determine DTLS role, or preserve the currently configured role
      if (media.dtlsParams && dtlsTransport) {
        if (
          dtlsTransport.role === "auto" ||
          startsNewDtlsAssociation(dtlsTransport)
        ) {
          // RFC 8842 section 5.3: answer `passive` to an `active` offer and
          // `active` to `actpass`/`passive`.
          media.dtlsParams.role =
            remoteMedia.dtlsParams?.role === "client" ? "server" : "client";
        } else {
          media.dtlsParams.role = dtlsTransport.role;
        }
      }

      // Simulcastに関する処理
      if (
        accepted &&
        remoteMedia.simulcastParameters &&
        remoteMedia.simulcastParameters.length > 0
      ) {
        media.simulcastParameters = remoteMedia.simulcastParameters.map(
          (v) => ({
            ...v,
            direction: v.direction === "send" ? "recv" : "send",
            // (tests/media/firefoxSimulcastSsrc.test.ts "制約付き RID の offer への answer は recv を返し、offer 側がその answer を適用できる")
            restrictions: undefined,
          }),
        );
      }

      description.media.push(media);
    }

    this.rejectBundleOnlyWithoutTag(remoteDescription, description);

    if (this.bundlePolicy !== "disable") {
      description.group.push(
        ...this.buildAnswerBundleGroups(remoteDescription, description),
      );
    }

    this.applyBundleCandidates(description);
    return description;
  }

  /**
   * RFC 8843 §7.3.1: offerer-tagged m-line を拒否した answerer は、offer 上で
   * port 0 でない m-line を新しい tag に選ぶ。受理した bundle-only m-line
   * (offer 上は port 0, `acceptedBundleOnly`) はその条件を満たさず、tag なしでは
   * 通信先の transport も決められないため、tag が answer で拒否されたら
   * その group の bundle-only m-line も拒否する。
   */
  private rejectBundleOnlyWithoutTag(
    remoteDescription: SessionDescription,
    answer: SessionDescription,
  ) {
    const indexOfMid = (sdp: SessionDescription, mid: string) =>
      sdp.media.findIndex((media) => media.rtp.muxId === mid);
    for (const group of remoteDescription.group) {
      if (group.semantic !== "BUNDLE") continue;
      const [tagMid, ...members] = group.items;
      const tagIndex = indexOfMid(answer, tagMid);
      if (tagIndex < 0 || answer.media[tagIndex].port !== 0) continue;
      // RFC 8843 §7.3.1: the answerer picks a new tag among the accepted
      // members whose offered m-line has a usable port; only without one are
      // the bundle-only members rejected.
      const hasAlternativeTag = members.some((mid) => {
        const index = indexOfMid(remoteDescription, mid);
        return (
          index >= 0 &&
          !remoteDescription.media[index].acceptedBundleOnly &&
          answer.media[index].port !== 0
        );
      });
      if (hasAlternativeTag) continue;
      for (const mid of members) {
        const index = indexOfMid(remoteDescription, mid);
        const offered = remoteDescription.media[index];
        if (!offered?.acceptedBundleOnly || answer.media[index].port === 0) {
          continue;
        }
        const rejected = this.createRejectedMediaDescription({
          kind: offered.kind,
          profile: offered.profile,
          fmt: offered.fmt,
          codecs: offered.rtp.codecs,
          mid,
        });
        answer.media[index] = rejected;
      }
    }
  }

  /**
   * RFC 8843 §7.3: offered BUNDLE group の member のうち受け入れた MID だけで
   * answer の group を作る。確立済みの tag は保持し、初回 answer で
   * offerer-tagged を拒否した場合は受け入れた先頭 member を answerer-tagged にする。
   * 全 member を拒否した group は省略する。
   */
  private buildAnswerBundleGroups(
    remoteDescription: SessionDescription,
    answer: SessionDescription,
  ) {
    const acceptedMids = new Set(
      answer.media
        .filter((m) => m.port !== 0 && m.rtp.muxId)
        .map((m) => m.rtp.muxId!),
    );
    const negotiatedTags = this.negotiatedBundleTags;

    return remoteDescription.group
      .filter((group) => group.semantic === "BUNDLE")
      .map((group) =>
        group.items.filter((mid, index, items) => {
          return acceptedMids.has(mid) && items.indexOf(mid) === index;
        }),
      )
      .filter((mids) => mids.length > 0)
      .map(
        (mids) =>
          new GroupDescription(
            "BUNDLE",
            orderBundleMids(
              mids,
              negotiatedTags.find((tag) => mids.includes(tag)) ??
                // A new answerer-tagged m-line needs a usable port in the
                // offer: not an accepted bundle-only one (RFC 8843 §7.3.1).
                mids.find(
                  (mid) =>
                    !remoteDescription.media.find((m) => m.rtp.muxId === mid)
                      ?.acceptedBundleOnly,
                ),
            ),
          ),
      );
  }

  setLocalDescription(description: SessionDescription) {
    if (description.type === "offer" || description.type === "pranswer") {
      this.pendingLocalDescription = description;
      return;
    }

    this.currentLocalDescription = description;
    if (this.pendingRemoteDescription) {
      this.currentRemoteDescription = this.pendingRemoteDescription;
    }
    this.pendingLocalDescription = undefined;
    this.pendingRemoteDescription = undefined;
  }

  setRemoteDescription(
    sessionDescription: RTCSessionDescriptionInit,
    signalingState: string,
  ) {
    if (!sessionDescription.type) {
      throw new Error("invalid sessionDescription");
    }

    if (sessionDescription.type === "rollback") {
      if (
        ![
          "have-remote-offer",
          "have-local-pranswer",
          "have-remote-pranswer",
        ].includes(signalingState)
      ) {
        throw createWebRtcDomException(
          "InvalidStateError",
          "Cannot rollback remote description in signaling state",
        );
      }
      this.pendingLocalDescription = undefined;
      this.pendingRemoteDescription = undefined;
      return;
    }

    if (!sessionDescription.sdp) {
      throw new Error("invalid sessionDescription");
    }

    // # parse and validate description
    const remoteSdp = this.parseSdp({
      sdp: sessionDescription.sdp,
      isLocal: false,
      signalingState,
      type: sessionDescription.type,
    });

    this.applyRemoteDescription(remoteSdp);

    return remoteSdp;
  }

  applyRemoteDescription(remoteSdp: SessionDescription) {
    if (remoteSdp.type === "offer" || remoteSdp.type === "pranswer") {
      this.pendingRemoteDescription = remoteSdp;
    } else {
      if (this.pendingLocalDescription) {
        this.currentLocalDescription = this.pendingLocalDescription;
      }
      this.currentRemoteDescription = remoteSdp;
      this.pendingRemoteDescription = undefined;
      this.pendingLocalDescription = undefined;
    }
  }

  rollbackLocalDescription(signalingState: string) {
    if (
      ![
        "have-local-offer",
        "have-local-pranswer",
        "have-remote-pranswer",
      ].includes(signalingState)
    ) {
      throw createWebRtcDomException(
        "InvalidStateError",
        "Cannot rollback local description in signaling state",
      );
    }
    this.pendingLocalDescription = undefined;
    this.pendingRemoteDescription = undefined;
  }

  registerMid(mid: string): void {
    this.seenMid.add(mid);
  }

  get remoteIsBundled() {
    const remoteSdp = this._remoteDescription;
    if (!remoteSdp) {
      return undefined;
    }
    const bundle = remoteSdp.group.find(
      (g) => g.semantic === "BUNDLE" && this.bundlePolicy !== "disable",
    );
    return bundle;
  }

  /**
   * RFC 8842 section 5.2: an offer for a new DTLS association (a transport
   * prepared for this offer that has never connected, such as a BUNDLE split
   * owner) uses `actpass`, even if the SDP carried the shared transport's role.
   */
  private offerNewAssociation(
    description: SessionDescription,
    media: MediaDescription,
    dtlsTransport: RTCDtlsTransport,
    transportByMid?: Map<string, RTCDtlsTransport>,
  ) {
    if (
      description.type === "offer" &&
      media.dtlsParams &&
      dtlsTransport.state === "new" &&
      transportByMid?.get(media.rtp.muxId ?? "") === dtlsTransport
    ) {
      media.dtlsParams.role = "auto";
    }
  }

  /**
   * ローカルセッション記述を設定し、トランスポート情報を追加する
   */
  setLocal(
    description: SessionDescription,
    transceivers: RTCRtpTransceiver[],
    sctpTransport?: { dtlsTransport: RTCDtlsTransport; mid?: string },
    transportByMid?: Map<string, RTCDtlsTransport>,
  ) {
    const transceiverByMLineIndex = new Map(
      transceivers.map((transceiver) => [transceiver?.mLineIndex, transceiver]),
    );
    const fallbackDtlsTransport =
      transceivers.find((transceiver) => transceiver?.dtlsTransport)
        ?.dtlsTransport ?? sctpTransport?.dtlsTransport;
    // Refreshing an applied description keeps the ICE generation it applied.
    const applied =
      description === this.currentLocalDescription ||
      description === this.pendingLocalDescription;
    // SCTP が RTP より先にある SDP でも元の m-line index で transceiver を引く
    description.media.forEach((m, i) => {
      if (!["audio", "video"].includes(m.kind)) return;
      const transceiver =
        transceivers.find(
          (t) => t?.mid != undefined && t.mid === m.rtp.muxId,
        ) ?? transceiverByMLineIndex.get(i);
      const live =
        transceiver &&
        !transceiver.stopping &&
        !transceiver.stopped &&
        !transceiver.pendingRejection;
      if (m.port === 0 && !live) return;
      const dtlsTransport =
        (m.rtp.muxId && transportByMid?.get(m.rtp.muxId)) ||
        transceiver?.dtlsTransport ||
        fallbackDtlsTransport;
      if (!dtlsTransport)
        throw new Error(`dtls transport not found for media index ${i}`);
      const port = m.port;
      this.addTransportDescription(m, dtlsTransport, { applied });
      this.offerNewAssociation(description, m, dtlsTransport, transportByMid);
      if (port === 0) m.port = 0;
    });
    // A rejected (port 0) application m-line carries no transport.
    const sctpMedia = description.media.find(
      (m) => m.kind === "application" && m.port !== 0,
    );
    if (sctpTransport && sctpMedia) {
      const dtlsTransport =
        (sctpMedia.rtp.muxId && transportByMid?.get(sctpMedia.rtp.muxId)) ||
        sctpTransport.dtlsTransport;
      this.addTransportDescription(sctpMedia, dtlsTransport, { applied });
      this.offerNewAssociation(
        description,
        sctpMedia,
        dtlsTransport,
        transportByMid,
      );
    }

    this.applyBundleCandidates(description);

    // Refreshing the transport lines of the current description (candidates
    // an ICE restart gathers after its commit) keeps it current.
    if (description === this.currentLocalDescription) return;
    this.setLocalDescription(description);
  }
}

/**確立済み tag が含まれていれば先頭に置き、それ以外は元の順序を保つ */
function orderBundleMids(mids: string[], preferredTag?: string) {
  if (!preferredTag || !mids.includes(preferredTag)) {
    return mids;
  }
  return [preferredTag, ...mids.filter((mid) => mid !== preferredTag)];
}

/**
 * How local SDP marks inactive / stopped m-lines: `"standard"` (default) or
 * `"aggressive"`. See `PeerConfig.mLineReuse`.
 */
export type MLineReuse = CompatibilityOptionValue<"mLineReuse">;

/**
 * Which m-lines of a BUNDLE group carry the local ICE candidates.
 * - `"legacy"` (default): every m-line repeats its transport's candidates
 *   and `a=end-of-candidates` (werift's earlier output).
 * - `"compatible"`: as Chrome writes them, only the m-line that owns the
 *   transport (the BUNDLE tag) carries them; the other m-lines on the same
 *   transport keep their ICE / DTLS parameters without candidates
 *   (RFC 8843 §7.1.3, RFC 8859).
 */
export type BundleCandidates = "legacy" | "compatible";

export const BundleCandidatesModes: readonly BundleCandidates[] = [
  "legacy",
  "compatible",
];

export type { RTCSdpType, RTCSessionDescriptionInit } from "./sdp";
