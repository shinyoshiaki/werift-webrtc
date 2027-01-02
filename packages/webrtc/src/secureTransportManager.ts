import type { Connection } from "../../ice/src";
import {
  markConnectionSpedEnabled,
  prepareConnectionSped,
} from "../../ice/src/internal/sped-bind";
import type { PeerConfig } from "./api/peerConfig";
import { isSupportedMediaKind, SRTP_PROFILE } from "./const";
import { createWebRtcDomException, createWebRtcTypeError } from "./errors";
import { notifySafely } from "./helper";
import { debug, Event } from "./imports/common";
import type { RTCRtpTransceiver, TransceiverManager } from "./media";
import type { RTCStats } from "./media/stats";
import { candidateCarrierOf } from "./negotiation/unsupportedMedia";
import type { SctpTransportManager } from "./sctpManager";
import type { BundlePolicy, MediaDescription, SessionDescription } from "./sdp";
import type { SDPManager } from "./sdpManager";
import {
  type DtlsKeys,
  type DtlsState,
  RTCCertificate,
  RTCDtlsTransport,
} from "./transport/dtls";
import { usesMlDsaCertificate, usesSdpHpke } from "./transport/dtls-types";
import type {
  IceGathererState,
  RTCIceCandidate,
  RTCIceCandidateInit,
  RTCIceConnectionState,
} from "./transport/ice";
import {
  type GatherUntil,
  IceCandidate,
  RTCIceGatherer,
  RTCIceTransport,
} from "./transport/ice";
import type { RTCSctpTransport } from "./transport/sctp";
import {
  destroyHpkeKeys,
  type SdpHpkeKeys,
  SdpHpkeSession,
} from "./transport/sdp-hpke";
import type { ConnectionState } from "./types/domain";
import { parseIceServers, resolveTurnTransport } from "./utils";

const log = debug(
  "werift:packages/webrtc/src/transport/secureTransportManager.ts",
);
export class SecureTransportManager {
  connectionState: ConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  iceGatheringState: IceGathererState = "new";
  private iceGatheringStateHeld = false;
  certificate?: RTCCertificate;
  /**Generation of this peer connection's own certificate, shared by concurrent createOffer / createAnswer calls */
  private certificatePromise?: Promise<RTCCertificate>;

  readonly iceGatheringStateChange = new Event<[IceGathererState]>();
  readonly iceConnectionStateChange = new Event<[RTCIceConnectionState]>();
  readonly onIceCandidate = new Event<[IceCandidate | undefined]>();
  readonly connectionStateChange = new Event<[ConnectionState]>();

  private config: PeerConfig;
  private lastLocalCredentials?: { usernameFragment: string; password: string };
  private transceiverManager: TransceiverManager;
  private sctpManager: SctpTransportManager;
  private sdpManager: SDPManager;
  private dtlsStateDisposers = new Map<RTCDtlsTransport, () => void>();
  /**
   * Every transport `createTransport` made that has not finished stopping
   * (`onStopped`). `close` stops all of them, so a transport no m-line
   * references any more (e.g. a max-compat transport a BUNDLE answer
   * replaced) never outlives the peer connection, and a transport whose DTLS
   * closed by alert keeps its ICE owned until stopped. Renegotiation does not
   * grow the set. Never used for the live-transport getters.
   */
  private readonly ownedTransports = new Set<RTCDtlsTransport>();

  constructor({
    config,
    transceiverManager,
    sctpManager,
    sdpManager,
  }: {
    config: PeerConfig;
    transceiverManager: TransceiverManager;
    sctpManager: SctpTransportManager;
    sdpManager: SDPManager;
  }) {
    this.config = config;
    this.transceiverManager = transceiverManager;
    this.sctpManager = sctpManager;
    this.sdpManager = sdpManager;

    this.useConfiguredCertificate();
  }

  private useConfiguredCertificate() {
    if (!this.config.dtls) return;
    const { keys } = this.config.dtls;
    if (this.config.certificates[0]) {
      this.certificate = this.config.certificates[0];
    } else if (keys) {
      this.setupCertificate(keys);
    }
  }

  /**
   * `dtls.experimentalPeerAuthentication` changed (only possible before the first DTLS
   * transport): a certificate or key exchange an earlier `createOffer` made
   * for the previous mode is dropped, also one still being generated.
   * @see tests/pbt/sdpHpkeRenegotiation/sdpHpkeRenegotiationProperty.test.ts "the last configured mode is the one the connection uses"
   */
  resetPeerAuthentication() {
    this.hpkeSession?.close();
    this.hpkeSession = undefined;
    this.certificate = undefined;
    this.certificatePromise = undefined;
    this.useConfiguredCertificate();
  }

  private hpkeSession?: SdpHpkeSession;
  /** The SDP HPKE exchange, when `dtls.experimentalPeerAuthentication` uses it (experimental). */
  get hpke(): SdpHpkeSession | undefined {
    const mode = this.config.dtls?.experimentalPeerAuthentication;
    if (!usesSdpHpke(mode)) return undefined;
    this.hpkeSession ??= new SdpHpkeSession(mode === "sdp-hpke-required");
    return this.hpkeSession;
  }

  /** The live transport of an exchange that an applied answer ended. */
  get endedHpkeTransport(): RTCDtlsTransport | undefined {
    if (!this.hpkeSession?.awaitsExchange) return undefined;
    return this.dtlsTransports.find((transport) => transport.usesHpke);
  }

  /** Hand the keys of an exchange to the one (max-bundle) transport. */
  installHpkeKeys(keys: SdpHpkeKeys | undefined) {
    if (!keys) return;
    const [transport] = this.dtlsTransports;
    // Without a transport every m-line was rejected: nothing uses the keys
    if (transport) transport.useHpkeKeys(keys);
    else destroyHpkeKeys(keys);
  }

  /**live な m-line (停止確定していない transceiver / SCTP) が使う transport */
  get dtlsTransports() {
    return uniqueTransports([
      ...this.transceiverManager
        .getTransceivers()
        .filter((transceiver) => !transceiver.stopped)
        .map((transceiver) => transceiver.dtlsTransport),
      this.sctpManager.sctpTransport?.dtlsTransport,
    ]);
  }

  /**
   * Every DTLS transport created and not yet closed: the live ones, those a
   * pending description prepared (BUNDLE split, a new m-line) and those a
   * rollback baseline still holds. Transport-level settings that may change
   * after creation must reach all of them, not only `dtlsTransports`.
   */
  get openDtlsTransports() {
    return [...this.dtlsStateDisposers.keys()];
  }

  /**停止済み transceiver の transport も含めた全 transport */
  private get allDtlsTransports() {
    return uniqueTransports([
      ...this.transceiverManager.getTransceivers().map((t) => t?.dtlsTransport),
      this.sctpManager.sctpTransport?.dtlsTransport,
    ]);
  }

  /**
   * The checks of `transport` never started, and the session in force
   * (`SDPManager.answerInForce`) accepted no m-line on it: every one is
   * rejected, or no answer has it yet (the application only added the
   * transceiver / DataChannel, the offer is unanswered or was rolled back).
   * It is kept for a later negotiation but connects nothing now, so no check
   * starts on it, and it must not hold `iceConnectionState` at "checking"
   * unless a pending local description uses it (`isProposedLocally`).
   *
   * A transceiver that is only `stopping` still counts: the answer accepts
   * its m-line (inactive), and the peer connects it. So does a transport
   * whose ICE restarted ("new" again): the session is still on it.
   * Test: tests/transport/iceConnectionStateNegotiation.test.ts "a rejected m=application does not hold back connected ($bundlePolicy, BUNDLE line: $bundle)"
   * Test: tests/transport/iceConnectionStateNegotiation.test.ts "a transceiver stopped before the answer still connects ($bundlePolicy, $kinds, stops $stops)"
   * Test: tests/transport/iceConnectionStateNegotiation.test.ts "what the answerer adds outside the offer does not hold back connected ($bundlePolicy, $adds)"
   * Test: tests/transport/iceConnectionStateNegotiation.test.ts "a restarted transport of the session still counts as checking"
   * @internal
   */
  isIdle(transport: RTCDtlsTransport) {
    if (transport.iceTransport.state !== "new") return false;
    const answer = this.sdpManager.answerInForce;
    if (!answer) return true;
    const accepted = (mid?: string | null, mLineIndex?: number) =>
      answer.media.some(
        (media, index) =>
          media.port !== 0 &&
          (media.rtp.muxId ? media.rtp.muxId === mid : mLineIndex === index),
      );
    const sctp = this.sctpManager.sctpTransport;
    if (
      sctp?.dtlsTransport === transport &&
      accepted(sctp.mid, sctp.mLineIndex)
    ) {
      return false;
    }
    return !this.transceiverManager
      .getTransceivers()
      .some(
        (t) =>
          t.dtlsTransport === transport &&
          !t.stopped &&
          !t.pendingRejection &&
          accepted(t.mid, t.mLineIndex),
      );
  }

  /**
   * A pending local description put an accepted m-line on `transport`: W3C
   * assigns the transport when that description is applied (webrtc-pc 4.4.1.4,
   * for an offer too), so it counts in `iceConnectionState` until a pending
   * remote pranswer rejects the m-line or a rollback takes the proposal back.
   * Its checks still start with the answer (`isIdle`).
   * Test: tests/transport/iceConnectionStateNegotiation.test.ts "a re-offer that adds a transport counts it as checking until it is rolled back after its %s"
   */
  private isProposedLocally(transport: RTCDtlsTransport) {
    const { pendingLocalDescription, pendingRemoteDescription } =
      this.sdpManager;
    const rejected = (mid: string) =>
      pendingRemoteDescription?.type === "pranswer" &&
      pendingRemoteDescription.media.some(
        (media) => media.rtp.muxId === mid && media.port === 0,
      );
    const proposed = (mid?: string | null) =>
      !!mid &&
      !rejected(mid) &&
      !!pendingLocalDescription?.media.some(
        (media) => media.rtp.muxId === mid && media.port !== 0,
      );
    const sctp = this.sctpManager.sctpTransport;
    return (
      (sctp?.dtlsTransport === transport && proposed(sctp.mid)) ||
      this.transceiverManager
        .getTransceivers()
        .some(
          (t) =>
            t.dtlsTransport === transport &&
            !t.stopped &&
            !t.pendingRejection &&
            proposed(t.mid),
        )
    );
  }

  get iceTransports() {
    return this.dtlsTransports.map((d) => d.iceTransport);
  }

  setupCertificate(keys: DtlsKeys) {
    this.certificate = new RTCCertificate(
      keys.keyPem,
      keys.certPem,
      keys.signatureHash,
    );
  }

  /**
   * Resolve STUN/TURN options from the current PeerConfig: every STUN URL and
   * every TURN URL of every RTCIceServer, in order. Each TURN URL keeps the
   * credential of its own RTCIceServer and its own transport (the URL's,
   * else turnTransport, else forceTurnTCP). A TURN URL without username /
   * credential cannot allocate and is left out (logged); W3C's
   * InvalidAccessError for it is not raised, for compatibility.
   *
   * Always returns every server-related field (the deprecated singular ones
   * as undefined) so Connection.setIceServers fully replaces residual TURN
   * servers and credentials.
   *
   * The canonical URLs (`stunServerUrls`, each TURN server's `urls`) travel
   * with the servers as metadata, so `icecandidateerror` names a failing
   * server by the URL of the generation that gathered with it.
   */
  private resolveIceServerOptions() {
    const { stunServers, stunServerUrls, turnServers } = parseIceServers(
      this.config.iceServers,
    );
    return {
      stunServers,
      stunServerUrls,
      turnServers: turnServers.flatMap(
        ({ address, username, password, transport, urls }) => {
          if (!username || !password) {
            log("TURN server without username / credential ignored", address);
            return [];
          }
          return [
            {
              address,
              username,
              password,
              transport: resolveTurnTransport({
                parsedTurnTransport: transport,
                configuredTurnTransport: this.config.turnTransport,
                forceTurnTCP: this.config.forceTurnTCP,
              }),
              urls,
            },
          ];
        },
      ),
      stunServer: undefined,
      turnServer: undefined,
      turnUsername: undefined,
      turnPassword: undefined,
      turnTransport: undefined,
    };
  }

  /**
   * The STUN/TURN settings the next gathering phase uses, resolved from the
   * current config (what `updateIceServers` hands to each transport).
   */
  iceServerSettings() {
    return {
      ...this.resolveIceServerOptions(),
      forceTurn: this.config.iceTransportPolicy === "relay",
      useTcp: this.config.iceUseTcp,
      turnTlsOptions: this.config.turnTlsOptions,
      turnUdpFamily: this.config.turnUdpFamily,
    };
  }

  /** Whether a live transport started gathering (its servers are in use). */
  get gatheringStarted() {
    return this.iceTransports.some(
      (iceTransport) => iceTransport.gatheringState !== "new",
    );
  }

  /**
   * Re-apply ICE servers from the current config.
   *
   * JSEP (RFC 9429 §4.1.18): server changes affect the next gathering phase.
   * A transport that has not gathered yet (`gatheringState === "new"`) takes
   * them now (e.g. TURN learned from a WHIP Link header before
   * setLocalDescription gathers). A transport that already gathered keeps its
   * live Connection untouched and takes them at its next ICE restart, which
   * also replaces a TURN allocation made with the old settings.
   */
  updateIceServers() {
    const options = this.iceServerSettings();
    for (const iceTransport of this.iceTransports) {
      if (iceTransport.gatheringState === "new") {
        iceTransport.setIceServers(options);
      } else {
        iceTransport.deferIceServers(options);
      }
    }
  }

  createTransport(option: boolean | { inheritCredentials?: boolean } = true) {
    const inheritCredentials =
      typeof option === "boolean"
        ? !option
        : option.inheritCredentials !== false;
    const independentIceCredentials = !inheritCredentials;
    const existing = inheritCredentials
      ? this.iceTransports.find((transport) => transport.state !== "closed")
      : undefined;

    const iceGatherer = new RTCIceGatherer({
      ...this.resolveIceServerOptions(),
      iceLite: this.config.iceLite,
      useDefaultStunServer: this.config.iceUseDefaultStunServer,
      forceTurn: this.config.iceTransportPolicy === "relay",
      portRange: this.config.icePortRange,
      wildcardStunSocket: this.config.iceWildcardStunSocket,
      udpRecvBufferSize: this.config.iceUdpRecvBufferSize,
      udpSendBufferSize: this.config.iceUdpSendBufferSize,
      interfaceAddresses: this.config.iceInterfaceAddresses,
      additionalHostAddresses: this.config.iceAdditionalHostAddresses,
      filterStunResponse: this.config.iceFilterStunResponse,
      filterCandidatePair: this.config.iceFilterCandidatePair,
      messageIntegrity: this.config.iceMessageIntegrity,
      localPasswordPrefix: this.config.icePasswordPrefix,
      useIpv4: this.config.iceUseIpv4,
      useIpv6: this.config.iceUseIpv6,
      useTcp: this.config.iceUseTcp,
      tcpPassive: this.config.iceTcpPassive,
      stunGatherTimeout: this.config.iceStunGatherTimeout,
      turnConnectTimeout: this.config.iceTurnConnectTimeout,
      turnTcpFallbackDelayMs: this.config.iceTurnTcpFallbackDelayMs,
      incomingCheckTimeout: this.config.iceIncomingCheckTimeout,
      connectivityCheckTiming: this.config.iceConnectivityCheckTiming,
      nominationDelayMs: this.config.iceNominationDelayMs,
      nomination: this.config.iceNomination,
      renomination: this.config.iceRenomination,
      failover: this.config.iceFailover,
      turnTlsOptions: this.config.turnTlsOptions,
      turnUdpFamily: this.config.turnUdpFamily,
      useLinkLocalAddress: this.config.iceUseLinkLocalAddress,
    });

    // ICE credentials change only on an ICE restart (JSEP 5.2.1). A transport
    // created after rollback discarded every live transport keeps the last
    // credentials, so a previously created description stays applicable.
    const inherited = existing
      ? {
          usernameFragment: existing.connection.localUsername,
          password: existing.connection.localPassword,
        }
      : !independentIceCredentials
        ? this.lastLocalCredentials
        : undefined;
    if (inherited) {
      iceGatherer.connection.localUsername = inherited.usernameFragment;
      iceGatherer.connection.localPassword = inherited.password;
    }
    if (!independentIceCredentials) {
      this.lastLocalCredentials = {
        usernameFragment: iceGatherer.connection.localUsername,
        password: iceGatherer.connection.localPassword,
      };
    }

    iceGatherer.onGatheringStateChange.subscribe(() => {
      this.updateIceGatheringState();
    });
    this.updateIceGatheringState();

    const iceTransport = new RTCIceTransport(iceGatherer);
    iceTransport.onStateChange.subscribe(() => {
      this.updateIceConnectionState();
    });

    const dtlsTransport = new RTCDtlsTransport(
      {
        debug: this.config.debug,
        protocolVersions: this.config.dtls.protocolVersions,
        helloRetryRequest: this.config.dtls.helloRetryRequest,
        warp: this.config.warp,
        handshakeValidation: this.config.dtlsHandshakeValidation,
        maxEarlyAppDataRecords: this.config.dtls.maxEarlyAppDataRecords,
        maxEarlyAppDataBytes: this.config.dtls.maxEarlyAppDataBytes,
        keyExchange: this.config.dtls.keyExchange,
        hybridKeyShares: this.config.dtls.hybridKeyShares,
        cipherSuites: this.config.dtls.cipherSuites,
        experimentalPeerAuthentication: this.config.dtls.experimentalPeerAuthentication,
        isX25519MLKEM768Supported: this.config.dtls.isX25519MLKEM768Supported,
      },
      iceTransport,
      this.certificate,
      srtpProfiles,
    );
    if (this.config.sped === true) {
      dtlsTransport.sped = true;
      // Candidates can receive authenticated checks before setLocalDescription
      // finishes gathering and starts DTLS. Do not advertise a non-SPED peer
      // during that interval; leave DTLS DATA unacknowledged until start().
      prepareConnectionSped(iceTransport.connection as Connection);
      // Before any check arrives: SPED's authenticated request boundary.
      markConnectionSpedEnabled(iceGatherer.connection as Connection);
    }
    dtlsTransport.onStateChange.subscribe((state) => {
      // Isolated: the DTLS transport's later subscribers (SCTP closing its
      // association) must run even if a connectionState listener throws.
      notifySafely(log, "connectionState (dtls)", () =>
        this.onDtlsStateChange(dtlsTransport, state),
      );
    });
    this.ownedTransports.add(dtlsTransport);
    dtlsTransport.onStopped.once(() => {
      this.ownedTransports.delete(dtlsTransport);
    });

    // A fingerprint re-validation failure happens after the initial
    // connection has already been reported.  Bridge that terminal DTLS state
    // to PeerConnection.connectionState instead of leaving it "connected".
    // A closed transport (stopped by rollback, BUNDLE replacement or close())
    // releases its entry so a long-lived PeerConnection does not retain it.
    const release = () => {
      stateSubscription.unSubscribe();
      this.dtlsStateDisposers.delete(dtlsTransport);
    };
    const stateSubscription = dtlsTransport.onStateChange.subscribe((state) => {
      if (state === "failed" && this.connectionState !== "closed") {
        this.setConnectionState("failed");
      }
      if (state === "closed") release();
    });
    this.dtlsStateDisposers.set(dtlsTransport, release);

    return dtlsTransport;
  }

  /**
   * sdpMid / sdpMLineIndex は ICE transport を所有する受け入れ済み m-line
   * (BUNDLE なら tag) を呼び出し側で解決して渡す。
   */
  handleNewIceCandidate({
    candidate,
    sdpMid,
    sdpMLineIndex,
  }: {
    candidate: IceCandidate;
    sdpMid?: string;
    sdpMLineIndex?: number;
  }) {
    candidate.sdpMid = sdpMid;
    candidate.sdpMLineIndex = sdpMLineIndex;

    if (
      candidate.foundation &&
      !candidate.foundation.startsWith("candidate:")
    ) {
      candidate.foundation = "candidate:" + candidate.foundation;
    }

    this.onIceCandidate.execute(candidate);

    return candidate;
  }

  async addIceCandidate(
    sdp: SessionDescription,
    candidateMessage: RTCIceCandidate | RTCIceCandidateInit | null,
    applyToTransport = true,
  ) {
    const candidateText = candidateMessage?.candidate;
    const sdpMid = candidateMessage?.sdpMid;
    const sdpMLineIndex = candidateMessage?.sdpMLineIndex;
    const usernameFragment = candidateMessage?.usernameFragment;
    const isEndOfCandidates =
      candidateMessage == null || candidateText == null || candidateText === "";
    const mediaIndices = this.resolveCandidateMediaIndices({
      sdp,
      isEndOfCandidates,
      sdpMid,
      sdpMLineIndex,
      usernameFragment,
    });

    if (isEndOfCandidates) {
      const unfinished = mediaIndices.filter(
        (index) => !sdp.media[index]?.iceCandidatesComplete,
      );
      if (unfinished.length === 0) return;
      const candidateTarget = unfinished
        .map((index) => this.getTransportByMLineIndex(sdp, index))
        .filter(
          (iceTransport): iceTransport is RTCIceTransport => !!iceTransport,
        )
        .reduce((acc: RTCIceTransport[], transport) => {
          if (!acc.find(({ id }) => id === transport.id)) {
            acc.push(transport);
          }
          return acc;
        }, []);

      if (applyToTransport) {
        for (const iceTransport of candidateTarget) {
          iceTransport.deliverRemoteCandidate(undefined);
        }
      }
      return {
        kind: "end-of-candidates" as const,
        mediaIndices: unfinished,
      };
    }

    const candidate = IceCandidate.fromJSON(candidateMessage);
    if (!candidate) {
      throw createWebRtcDomException(
        "OperationError",
        "Failed to parse ICE candidate",
      );
    }

    const targetMediaIndex = mediaIndices[0];
    const targetMedia = sdp.media[targetMediaIndex];
    if (!targetMedia) {
      throw createWebRtcDomException(
        "OperationError",
        "ICE media section not found",
      );
    }
    candidate.sdpMid = targetMedia.rtp.muxId ?? undefined;
    candidate.sdpMLineIndex = targetMediaIndex;

    if (
      targetMedia.iceCandidates.some(
        (existing) =>
          existing.toJSON().candidate === candidate.toJSON().candidate,
      )
    ) {
      return;
    }
    // RFC 8838: the generation of this m-line already ended. The candidate is
    // ignored, so it reaches neither the SDP nor any (live, pending-only or
    // provisional) checklist of that generation.
    if (targetMedia.iceCandidatesComplete) {
      return;
    }

    const iceTransport = this.getTransportByMLineIndex(sdp, targetMediaIndex);

    if (!iceTransport && applyToTransport) {
      if (this.isRejectedMedia(targetMedia)) {
        return {
          kind: "candidate" as const,
          candidate,
          mediaIndices: [targetMediaIndex],
        };
      }
      throw createWebRtcDomException(
        "OperationError",
        "ICE transport not found for candidate",
      );
    }

    const alreadyShared = this.isCandidateAlreadyShared(
      sdp,
      targetMedia,
      candidate,
    );
    if (applyToTransport && !alreadyShared) {
      iceTransport?.deliverRemoteCandidate(candidate);
    }
    return {
      kind: "candidate" as const,
      candidate,
      mediaIndices: [targetMediaIndex],
      alreadyShared,
    };
  }

  private resolveCandidateMediaIndices({
    sdp,
    isEndOfCandidates,
    sdpMid,
    sdpMLineIndex,
    usernameFragment,
  }: {
    sdp: SessionDescription;
    isEndOfCandidates: boolean;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
    usernameFragment?: string | null;
  }) {
    let mediaIndices: number[];

    if (sdpMid === "" && typeof sdpMLineIndex !== "number") {
      // addIceCandidate resolves "" with an index by the index
      // (normalizeEmptyCandidateMid); without one no m-line is named.
      throw createWebRtcDomException(
        "OperationError",
        "sdpMid is empty and no sdpMLineIndex was given",
      );
    }
    if (typeof sdpMid === "string") {
      const mediaIndex = sdp.media.findIndex(
        (media) => media.rtp.muxId === sdpMid,
      );
      if (mediaIndex < 0) {
        throw createWebRtcDomException(
          "OperationError",
          "Media section for sdpMid was not found",
        );
      }
      mediaIndices = [mediaIndex];
    } else if (typeof sdpMLineIndex === "number") {
      if (sdpMLineIndex < 0 || sdpMLineIndex >= sdp.media.length) {
        throw createWebRtcDomException(
          "OperationError",
          "Media section for sdpMLineIndex was not found",
        );
      }
      mediaIndices = [sdpMLineIndex];
    } else if (isEndOfCandidates) {
      mediaIndices = sdp.media.map((_, index) => index);
    } else {
      throw createWebRtcTypeError(
        "sdpMid or sdpMLineIndex must be provided with a candidate",
      );
    }

    if (typeof usernameFragment === "string") {
      const matchingIndices = mediaIndices.filter(
        (index) =>
          sdp.media[index]?.iceParams?.usernameFragment === usernameFragment,
      );
      if (matchingIndices.length === 0) {
        throw createWebRtcDomException(
          "OperationError",
          "No media section matched the ICE usernameFragment",
        );
      }
      mediaIndices = matchingIndices;
    }

    return mediaIndices;
  }

  private isRejectedMedia(media: MediaDescription) {
    if (media.port === 0) {
      return true;
    }
    if (!["audio", "video"].includes(media.kind)) {
      return false;
    }
    const transceiver = this.transceiverManager
      .getTransceivers()
      .find((t) => t.mid != undefined && t.mid === media.rtp.muxId);
    return (
      !transceiver ||
      transceiver.stopped ||
      transceiver.stopping ||
      transceiver.pendingRejection
    );
  }

  private getTransportByMid(mid?: string) {
    if (!mid) {
      return;
    }
    let iceTransport: RTCIceTransport | undefined;

    const transceiver = this.transceiverManager
      .getTransceivers()
      .find((t) => t.mid === mid);
    if (transceiver) {
      iceTransport = transceiver.dtlsTransport?.iceTransport;
    } else if (!iceTransport && this.sctpManager.sctpTransport?.mid === mid) {
      iceTransport = this.sctpManager.sctpTransport.dtlsTransport.iceTransport;
    }

    if (iceTransport?.state === "closed") {
      return;
    }
    return iceTransport;
  }

  /** {@link candidateCarrierOf} with this connection's rejected m-lines. */
  candidateCarrier(sdp: SessionDescription, media: MediaDescription) {
    return candidateCarrierOf(sdp, media, this.config.bundlePolicy, (member) =>
      this.isRejectedMedia(member),
    );
  }

  /**
   * Whether an m-line of an unsupported media type and its carrier repeat
   * `candidate`: the other one already gave it to the shared transport.
   */
  isCandidateAlreadyShared(
    sdp: SessionDescription,
    media: MediaDescription,
    candidate: IceCandidate,
  ) {
    const carrier = this.candidateCarrier(sdp, media);
    if (!carrier) return false;
    const text = candidate.toJSON().candidate;
    return sdp.media.some(
      (other) =>
        other !== media &&
        (other === carrier || !isSupportedMediaKind(other.kind)) &&
        other.iceCandidates.some(
          (existing) => existing.toJSON().candidate === text,
        ) &&
        this.candidateCarrier(sdp, other) === carrier,
    );
  }

  private getTransportByMLineIndex(sdp: SessionDescription, index: number) {
    const media = sdp.media[index];
    if (!media) {
      return;
    }
    return this.getTransportByMid(this.candidateCarrier(sdp, media)?.rtp.muxId);
  }

  restartIce() {
    for (const transport of this.iceTransports) {
      transport.restart();
    }
    for (const transport of this.dtlsTransports) {
      transport.handleIceRestart();
    }
    const [first] = this.iceTransports;
    if (first) this.lastLocalCredentials = first.localParameters;
    // restart() resets each gatherer to "new"; refresh the aggregate cache
    // even if a gatherer failed to emit onGatheringStateChange.
    this.updateIceGatheringState();
  }

  /** Stage restart credentials on `targets` (all transports by default). */
  stageIceRestart(
    targets?: ReadonlySet<RTCIceTransport>,
    {
      answering,
      replacing,
    }: { answering?: object; replacing?: ReadonlySet<string> } = {},
  ) {
    for (const transport of this.iceTransports) {
      // A transport without a generation yet (never gathered, e.g. created
      // for a new m-line beside the restart) starts with fresh credentials
      // anyway; staging would advertise its empty candidate list as complete.
      const hasGeneration =
        transport.gatheringState !== "new" && !!transport.getRemoteParameters();
      if ((!targets || targets.has(transport)) && hasGeneration) {
        transport.stageLocalRestart({ answering, replacing });
      } else {
        transport.rollbackLocalRestart();
      }
    }
  }

  rollbackStagedIceRestart() {
    for (const transport of this.iceTransports) {
      transport.rollbackLocalRestart();
    }
  }

  /** The staged restart credentials now belong to an applied description. */
  markStagedIceRestartApplied() {
    for (const transport of this.iceTransports) {
      transport.markLocalRestartApplied();
    }
  }

  /** Discard restart credentials staged only by an unapplied createOffer. */
  discardUnappliedIceRestart() {
    for (const transport of this.iceTransports) {
      transport.discardUnappliedLocalRestart();
    }
  }

  emitStagedIceCandidates() {
    for (const transport of this.iceTransports) {
      transport.emitStagedCandidates();
    }
  }

  emitCommittedIceCandidates() {
    for (const transport of this.iceTransports) {
      transport.emitCommittedCandidates();
    }
  }

  /**
   * Called unconditionally whenever a remote answer is applied. Whether ICE
   * actually restarts depends on each transport's own state: only transports
   * that staged a local restart for the applied offer do anything; the rest
   * no-op inside `commitLocalRestartIfStaged`.
   */
  async commitIceRestartIfAnyStaged() {
    await Promise.all(
      this.iceTransports.map((transport) =>
        transport.commitLocalRestartIfStaged(),
      ),
    );
    const [first] = this.iceTransports;
    if (first) this.lastLocalCredentials = first.localParameters;
    this.updateIceGatheringState();
  }

  /** tests/negotiation/cases/negotiationTransactionCoverageIce.test.ts "[2.8] a re-offer without an ICE restart keeps the ICE roles of checks still in progress (RFC 8445 §6.1.1)" */
  setLocalRole({
    type,
    role,
  }: {
    type: "offer" | "answer";
    /** answer で transport に設定する DTLS role。undefined なら現在の role を保つ */
    role: (
      transport: RTCDtlsTransport,
    ) => "auto" | "client" | "server" | undefined;
  }) {
    for (const dtlsTransport of this.dtlsTransports) {
      const iceTransport = dtlsTransport.iceTransport;
      if (iceTransport.connection.iceLite) {
        iceTransport.connection.iceControlling = false;
      } else if (iceTransport.connection.remoteIsLite) {
        // RFC 8445 S6.1.1
        iceTransport.connection.iceControlling = true;
      } else if (type === "offer") {
        iceTransport.connection.iceControlling = true;
      } else {
        iceTransport.connection.iceControlling = false;
      }

      // # set DTLS role for mediasoup
      if (type === "answer") {
        const transportRole = role(dtlsTransport);
        if (transportRole) {
          dtlsTransport.role = transportRole;
        }
      }
    }
  }

  // https://w3c.github.io/webrtc-pc/#dom-rtcicegatheringstate
  /**
   * Run `replaceTransports` without updating `iceGatheringState`, then update
   * it once: a transport that stops ends its gathering while m-lines still
   * use it, so the states in between describe no gathering of the connection.
   * @internal
   */
  async holdIceGatheringState(replaceTransports: () => Promise<void>) {
    this.iceGatheringStateHeld = true;
    try {
      await replaceTransports();
    } finally {
      this.iceGatheringStateHeld = false;
      this.updateIceGatheringState();
    }
  }

  private updateIceGatheringState() {
    if (this.iceGatheringStateHeld) return;
    const all = this.iceTransports;

    function allMatch(...state: IceGathererState[]) {
      return (
        all.filter((check) => state.includes(check.gatheringState)).length ===
        all.length
      );
    }

    let newState: IceGathererState;

    if (all.length && allMatch("complete")) {
      newState = "complete";
    } else if (!all.length || allMatch("new", "complete")) {
      newState = "new";
    } else if (all.map((check) => check.gatheringState).includes("gathering")) {
      newState = "gathering";
    } else {
      newState = "new";
    }

    if (this.iceGatheringState === newState) {
      return;
    }

    this.iceGatheringState = newState;
    this.iceGatheringStateChange.execute(newState);
  }

  /**
   * A DTLS transport a live m-line uses reaching `failed` (a fatal alert
   * received from the peer or sent by this side, also after the connection
   * was established) makes `connectionState` `failed` (W3C webrtc-pc
   * RTCPeerConnectionState: "any RTCDtlsTransport is in the failed state"),
   * like a runtime ICE failure and without treating it as `close()`.
   *
   * `closed` caused by the peer's close_notify does not change
   * `connectionState`: the spec counts a closed DTLS transport like a
   * connected one, and browsers report the peer going away through ICE
   * (consent expiry → disconnected / failed). A transport no live m-line
   * uses any more (replaced by renegotiation, rolled back, stopped) is
   * ignored.
   */
  private onDtlsStateChange(transport: RTCDtlsTransport, state: DtlsState) {
    if (state !== "failed" || this.connectionState === "closed") return;
    if (!this.dtlsTransports.includes(transport)) return;
    this.setConnectionState("failed");
  }

  // https://w3c.github.io/webrtc-pc/#dom-rtciceconnectionstate
  updateIceConnectionState() {
    const session = this.dtlsTransports.filter(
      (transport) => !this.isIdle(transport),
    );
    const all = this.dtlsTransports
      .filter(
        (transport) =>
          session.includes(transport) || this.isProposedLocally(transport),
      )
      .map((transport) => transport.iceTransport);
    let newState: RTCIceConnectionState;

    function allMatch(...state: RTCIceConnectionState[]) {
      return (
        all.filter((check) => state.includes(check.state)).length === all.length
      );
    }

    function anyMatch(...state: RTCIceConnectionState[]) {
      return all.some((check) => state.includes(check.state));
    }

    if (this.connectionState === "closed") {
      newState = "closed";
    } else if (anyMatch("failed")) {
      newState = "failed";
    } else if (anyMatch("disconnected")) {
      newState = "disconnected";
    } else if (allMatch("new", "closed")) {
      newState = "new";
    } else if (anyMatch("new", "checking")) {
      newState = "checking";
    } else if (allMatch("completed", "closed")) {
      newState = "completed";
    } else if (allMatch("connected", "completed", "closed")) {
      newState = "connected";
    } else {
      // unreachable?
      newState = "new";
    }

    if (this.iceConnectionState === newState) {
      return;
    }

    log("iceConnectionStateChange", newState);
    this.iceConnectionState = newState;
    this.iceConnectionStateChange.execute(newState);

    // Runtime ICE failure (e.g. RFC 7675 consent expiry) must surface on
    // PeerConnection.connectionState without treating it as an explicit close().
    if (newState === "failed" && this.connectionState !== "closed") {
      this.setConnectionState("failed");
    } else if (
      newState === "disconnected" &&
      this.connectionState === "connected"
    ) {
      this.setConnectionState("disconnected");
    } else if (
      this.connectionState === "disconnected" &&
      // W3C: connected once every ICE transport is connected / completed /
      // closed and every DTLS transport connected / closed (ICE recovered
      // from `disconnected`, e.g. a failover without an ICE restart). A
      // transport only a pending description added does not hold it back.
      ["connected", "completed", "checking"].includes(newState) &&
      session.some(({ iceTransport }) => iceTransport.state !== "closed") &&
      session.every(
        ({ state, iceTransport }) =>
          ["connected", "completed", "closed"].includes(iceTransport.state) &&
          ["connected", "closed"].includes(state),
      )
    ) {
      this.setConnectionState("connected");
    }
  }

  /**
   * @see tests/transport/iceGatheringCompletion.test.ts "resolves before any candidate while the TURN allocation and STUN query hang"
   * @see tests/transport/iceGatheringCompletion.test.ts "blocking after a standard setLocalDescription() waits for the gathering still running"
   */
  async gatherCandidates(until: GatherUntil = "complete") {
    // Partial BUNDLE topology can have an established owner and newly added transports.
    // テスト: iceGatheringError.test.ts「of a mocked agent: setLocalDescription succeeds」
    const transports = this.iceTransports.filter(
      (iceTransport) =>
        iceTransport.state !== "closed" &&
        (iceTransport.gatheringState === "new" ||
          iceTransport.gatheringState === "gathering"),
    );
    if (until === "start") {
      await Promise.all(
        transports.map((iceTransport) =>
          iceTransport.gather({ until: "start" }),
        ),
      );
      return;
    }
    const results = await Promise.allSettled(
      transports.map((iceTransport) => iceTransport.gather()),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        log("ice gathering failed", result.reason);
      }
    }
  }

  /**
   * Whether an ICE or DTLS transport a live m-line uses is `failed`
   * (retired transports are ignored).
   */
  get hasFailedTransport() {
    return this.dtlsTransports.some(
      (transport) =>
        transport.state === "failed" ||
        transport.iceTransport.state === "failed",
    );
  }

  /**
   * `closed` is final (set by `RTCPeerConnection.close()` only).
   *
   * While an ICE / DTLS transport of a live m-line is `failed`, every other
   * state is reported as `failed` (W3C webrtc-pc RTCPeerConnectionState:
   * `failed` takes precedence over all states but `closed`): another
   * transport starting (`connecting`) or connecting (`connected`), with
   * several transports or after a renegotiation added one, leaves the state
   * `failed`. It leaves `failed` once no live transport is failed any more
   * (an ICE restart, the failed transport retired).
   */
  setConnectionState(state: ConnectionState) {
    // "closed" is terminal: asynchronous ICE/DTLS/SCTP completions that
    // settle after close() must not reopen or fail the connection.
    if (state !== "closed" && this.hasFailedTransport) {
      state = "failed";
    }
    if (this.connectionState === state || this.connectionState === "closed") {
      return;
    }
    log("connectionStateChange", state);
    this.connectionState = state;
    this.connectionStateChange.executeIsolated(
      (error) => log("connectionStateChange listener failed", error),
      state,
    );
  }

  async getStats(timestamp?: number): Promise<RTCStats[]> {
    const stats: RTCStats[] = [];

    for (const dtlsTransport of this.dtlsTransports) {
      const transportStats = await dtlsTransport.getStats(timestamp);
      if (transportStats) {
        stats.push(...transportStats);
      }
    }

    return stats;
  }

  /**
   * Without `certificates` / `dtls.keys`, `certificateScope` decides the default:
   * - `"standard"` (default): a certificate generated for this peer connection (like browsers),
   *   kept for its lifetime; every DTLS transport of this peer connection uses it.
   * - `"process"`: the certificate shared by the whole process.
   */
  async ensureCerts() {
    // Again when the mode changed while a certificate was being generated
    while (!this.certificate) {
      const peerAuthentication = this.config.dtls.experimentalPeerAuthentication;
      // SDP HPKE without the classic fallback has no certificate at all
      if (peerAuthentication === "sdp-hpke-required") return;
      const mlDsa = usesMlDsaCertificate(peerAuthentication);
      // The process-wide certificate is ECDSA: never used for ML-DSA
      if (this.config.certificateScope === "standard" || mlDsa) {
        const generation = (this.certificatePromise ??= mlDsa
          ? RTCDtlsTransport.generateCertificate(peerAuthentication)
          : RTCDtlsTransport.generateCertificate());
        try {
          const certificate = await generation;
          if (this.certificatePromise !== generation) continue;
          this.certificate ??= certificate;
        } catch (error) {
          if (this.certificatePromise !== generation) continue;
          // let the next createOffer / createAnswer retry the generation
          this.certificatePromise = undefined;
          throw error;
        }
      } else {
        const certificate = await RTCDtlsTransport.SetupCertificate();
        if (this.config.dtls.experimentalPeerAuthentication !== peerAuthentication) {
          continue;
        }
        this.certificate = certificate;
      }
    }

    for (const dtlsTransport of this.dtlsTransports) {
      dtlsTransport.localCertificate = this.certificate;
    }
  }

  /**
   * @internal
   * The synchronous part of close() (W3C webrtc-pc `close()`):
   * `connectionState` and every DTLS transport become `closed` before
   * `RTCPeerConnection.close()` awaits anything; the alerts and the ICE /
   * socket teardown follow in close().
   */
  markClosed() {
    this.setConnectionState("closed");
    for (const transport of uniqueTransports([
      ...this.allDtlsTransports,
      ...this.ownedTransports,
    ])) {
      transport.markClosed();
    }
  }

  async close() {
    this.markClosed();

    const createdTransports = uniqueTransports([
      ...this.dtlsStateDisposers.keys(),
      ...this.allDtlsTransports,
      ...this.ownedTransports,
    ]);
    for (const release of [...this.dtlsStateDisposers.values()]) {
      release();
    }
    this.hpkeSession?.close();
    await Promise.allSettled(createdTransports.map((t) => t.stop()));
    this.ownedTransports.clear();

    this.iceGatheringStateChange.allUnsubscribe();
    this.iceConnectionStateChange.allUnsubscribe();
    this.onIceCandidate.allUnsubscribe();
    this.connectionStateChange.allUnsubscribe();
  }
}

function uniqueTransports(transports: (RTCDtlsTransport | undefined)[]) {
  return transports.reduce((acc: RTCDtlsTransport[], cur) => {
    if (cur && !acc.map((d) => d.id).includes(cur.id)) {
      acc.push(cur);
    }
    return acc;
  }, []);
}

const srtpProfiles = [
  SRTP_PROFILE.SRTP_AEAD_AES_128_GCM, // prefer
  SRTP_PROFILE.SRTP_AES128_CM_HMAC_SHA1_80,
];
