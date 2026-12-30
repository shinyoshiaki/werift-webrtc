import { SCTP_STATE } from "../../../sctp/src";
import { type PeerConfig, peerConfigHasDtls13 } from "../api/peerConfig";
import { debug, type Event } from "../imports/common";
import type { TransceiverManager } from "../media";
import type { NegotiationTransaction } from "../negotiationTransaction";
import type { SctpTransportManager } from "../sctpManager";
import { type MediaDescription, parseIceOptions } from "../sdp";
import type { SDPManager } from "../sdpManager";
import type { SecureTransportManager } from "../secureTransportManager";
import type { RTCDtlsTransport } from "../transport/dtls";
import type { RTCIceTransport } from "../transport/ice";
import type { RTCSignalingState } from "../types/domain";
import type { BundleTopology } from "./bundleTopology";

const log = debug(
  "werift:packages/webrtc/src/negotiation/transportActivation.ts",
);

/**
 * Starting transports for a negotiation: connecting the live ICE / DTLS /
 * SCTP bindings, connecting a provisional (pranswer) generation beside them,
 * activating the transport parameters a re-offer staged once its answer
 * commits, and retiring a first negotiation's provisional connection.
 * @internal
 */
export class TransportActivation {
  private readonly sdp: SDPManager;
  private readonly secure: SecureTransportManager;
  private readonly transceivers: TransceiverManager;
  private readonly sctp: SctpTransportManager;
  private readonly negotiation: NegotiationTransaction;
  private readonly topology: BundleTopology;
  private readonly host: {
    signalingState: () => RTCSignalingState;
    config: () => PeerConfig;
    /** The transport a transceiver starts on (BUNDLE policy aware). */
    createTransport: () => RTCDtlsTransport;
  };

  /**
   * Bumped when a first negotiation's provisional connection is retired: a
   * connect() still running for it no longer reports a connection state.
   */
  private connectEpoch = 0;

  constructor(
    sdp: SDPManager,
    secure: SecureTransportManager,
    transceivers: TransceiverManager,
    sctp: SctpTransportManager,
    negotiation: NegotiationTransaction,
    topology: BundleTopology,
    host: {
      signalingState: () => RTCSignalingState;
      config: () => PeerConfig;
      /** The transport a transceiver starts on (BUNDLE policy aware). */
      createTransport: () => RTCDtlsTransport;
    },
  ) {
    this.sdp = sdp;
    this.secure = secure;
    this.transceivers = transceivers;
    this.sctp = sctp;
    this.negotiation = negotiation;
    this.topology = topology;
    this.host = host;
  }

  /** Retire a first negotiation's provisional connection without losing app objects. */
  async cleanupInitialProvisional() {
    if (this.sdp.currentLocalDescription || this.sdp.currentRemoteDescription) {
      // The transports the rolled-back proposal added no longer count.
      this.secure.updateIceConnectionState();
      return;
    }
    this.connectEpoch++;
    const transports = [...this.secure.dtlsTransports];
    // A transport the rolled-back proposal connected, only gave remote
    // credentials and candidates, or only gathered is replaced: nothing of it
    // stays live, and the next description gathers and announces its own
    // candidates and their end.
    // Test: tests/transport/iceConnectionStateNegotiation.test.ts "a description applied after a rollback announces its candidates and their end again (%s)"
    if (
      transports.some(
        (dtls) =>
          dtls.state !== "new" ||
          !["new", "closed"].includes(dtls.iceTransport.state) ||
          dtls.iceTransport.gatheringState !== "new" ||
          !!dtls.iceTransport.getRemoteParameters(),
      )
    ) {
      if (this.sctp.sctpTransport) {
        await this.sctp.sctpTransport.stop();
        this.sctp.sctpRemotePort = undefined;
      }
      await Promise.all(transports.map((dtls) => dtls.stop()));
      for (const transceiver of this.transceivers.getTransceivers()) {
        transceiver.setDtlsTransport(this.host.createTransport());
      }
      if (this.sctp.sctpTransport) {
        this.sctp.sctpTransport.setDtlsTransport(this.host.createTransport());
      }
    }
    // Without a current session nothing is connected, whatever the
    // provisional connection had reported (the rolled-back proposal may also
    // have taken its transports with it): the public states start over.
    this.secure.updateIceConnectionState();
    this.secure.setConnectionState("new");
  }

  /** Activate a re-offer's staged transport parameters at its final answer. */
  async activatePendingRemote(pendingOnly = false) {
    const offer = this.sdp.pendingRemoteDescription;
    if (!offer || offer.type !== "offer") return;
    type Media = (typeof offer.media)[number];
    // A BUNDLE group shares one transport: the tag m-line carries its ICE /
    // DTLS parameters, and candidates or end-of-candidates trickled on any
    // member m-line belong to that transport's generation.
    type TransportEntry = {
      provisional: boolean;
      tag?: Media;
      candidates: Map<string, Media["iceCandidates"][number]>;
      eoc: boolean;
      members: Media[];
    };
    const byTransport = new Map<RTCIceTransport, TransportEntry>();
    const entryByMedia = new Map<Media, TransportEntry>();
    try {
      for (const [index, media] of offer.media.entries()) {
        if (media.port === 0) continue;
        const dtls =
          (media.rtp.muxId &&
            this.negotiation.transportByMid.get(media.rtp.muxId)) ||
          (media.kind === "application"
            ? this.sctp.sctpTransport?.dtlsTransport
            : this.transceivers
                .getTransceivers()
                .find((t) => t.mid === media.rtp.muxId)?.dtlsTransport);
        if (!dtls) continue;
        const bundledNonTag = this.topology.isBundledNonTag(
          offer,
          media.rtp.muxId,
        );
        const provisional =
          pendingOnly &&
          !this.negotiation.isPendingOnlyTransport(dtls.iceTransport.id);
        if (media.kind === "application") {
          if (provisional) this.sctp.updateRemoteMaxMessageSize(media);
          else this.sctp.setRemoteSCTP(media, index);
        }
        const entry: TransportEntry = byTransport.get(dtls.iceTransport) ?? {
          provisional,
          candidates: new Map(),
          eoc: false,
          members: [],
        };
        byTransport.set(dtls.iceTransport, entry);
        entryByMedia.set(media, entry);
        entry.members.push(media);
        if (!bundledNonTag) {
          entry.tag = media;
          if (!provisional) {
            if (media.iceParams) {
              dtls.iceTransport.setRemoteParams(media.iceParams);
              dtls.iceTransport.setRemoteIceOptions(
                parseIceOptions(media.iceOptions),
              );
            }
            if (media.dtlsParams) {
              if (this.negotiation.startsNewDtlsAssociation(dtls)) {
                dtls.retireAssociationPath();
                try {
                  await this.sctp.resetForNewDtlsAssociation(dtls);
                } finally {
                  // The new association starts even when ending the old SCTP association fails.
                  // Test: tests/issue/927.test.ts "$direction handover: the old SCTP association failing to stop still binds the new association, which connects with the new peer"
                  dtls.beginNewAssociation(media.dtlsParams);
                }
              } else {
                dtls.setRemoteParams(media.dtlsParams);
              }
            }
          }
        }
        for (const candidate of media.iceCandidates) {
          entry.candidates.set(candidate.toJSON().candidate, candidate);
        }
        if (media.iceCandidatesComplete) entry.eoc = true;
      }
      // Candidates on a rejected m-line of an unsupported media type, on the
      // shared transport of its BUNDLE group.
      for (const media of offer.media) {
        const carrier = this.secure.candidateCarrier(offer, media);
        const entry = carrier && entryByMedia.get(carrier);
        if (!entry || carrier === media) continue;
        for (const candidate of media.iceCandidates) {
          entry.candidates.set(candidate.toJSON().candidate, candidate);
        }
        if (media.iceCandidatesComplete) entry.eoc = true;
        entry.members.push(media);
      }
    } catch (error) {
      // A failed description drops the sctp-port it deferred.
      // Test: tests/issue/927.test.ts "a deferred remote sctp-port of a failed handover answer does not reach the next description"
      this.sctp.discardDeferredRemoteSctp();
      throw error;
    }
    this.sctp.applyDeferredRemoteSctp();
    for (const [transport, entry] of byTransport) {
      // A member's candidate of another ICE generation (its own ufrag) does
      // not belong to the tag's generation.
      const ufrag = entry.tag?.iceParams?.usernameFragment;
      for (const [key, candidate] of entry.candidates) {
        if (ufrag && candidate.ufrag && candidate.ufrag !== ufrag) {
          entry.candidates.delete(key);
        }
      }
      if (entry.provisional) {
        if (entry.tag) {
          await this.applyProvisionalIce(
            transport,
            entry.tag,
            [...entry.candidates.values()],
            entry.eoc,
          );
        }
        continue;
      }
      for (const candidate of entry.candidates.values()) {
        transport.deliverRemoteCandidate(candidate);
      }
      if (entry.eoc) transport.deliverRemoteCandidate(undefined);
    }
    // End-of-candidates completes the transport's generation, so every m-line
    // of the description it carries (a BUNDLE group) records it.
    for (const entry of byTransport.values()) {
      if (!entry.eoc) continue;
      for (const media of entry.members) media.iceCandidatesComplete = true;
    }
  }

  async applyProvisionalIce(
    iceTransport: RTCIceTransport,
    media: MediaDescription,
    candidates = media.iceCandidates,
    endOfCandidates = media.iceCandidatesComplete,
  ) {
    if (!iceTransport.hasStagedRestart || !media.iceParams) return;
    iceTransport.setProvisionalRemoteParams(media.iceParams);
    for (const candidate of candidates) {
      iceTransport.deliverProvisionalRemoteCandidate(candidate);
    }
    if (endOfCandidates) {
      iceTransport.deliverProvisionalRemoteCandidate(undefined);
    }
  }

  /**
   * Start ICE, DTLS and SCTP on every live transport that still needs it.
   *
   * ICE checks start only for a generation that has not run them (the first
   * negotiation or a committed restart); checks already running are
   * awaited, and an established, completed or failed generation is left to
   * its own state machine (consent freshness, a later ICE restart). A DTLS
   * handshake already running is awaited rather than started again. The
   * connection state changes only when this call started or awaited work.
   *
   * A DTLS transport that a live m-line still uses and that ends before it
   * was established makes `connectionState` `failed`, whether it became
   * `failed` (a fatal alert, a rejected certificate) or `closed` (the peer's
   * close_notify, a local `stop()`), so the attempt never stays
   * `connecting`. A retired transport (renegotiation, `close()`) leaves the
   * state to its owner.
   */
  async connect() {
    log("start connect");
    const config = this.host.config();
    if (config.sped === true && !peerConfigHasDtls13(config)) {
      throw new Error(
        "PeerConfig.sped requires DTLS 1.3 in dtls.protocolVersions",
      );
    }
    if (config.sped === true && config.dtls.helloRetryRequest) {
      throw new Error(
        "PeerConfig.sped cannot be combined with dtls.helloRetryRequest",
      );
    }
    const epoch = this.connectEpoch;

    const res = await Promise.allSettled(
      this.secure.dtlsTransports.map(async (dtlsTransport) => {
        const { iceTransport } = dtlsTransport;
        let progressed = false;
        let iceReady = ["connected", "completed"].includes(iceTransport.state);

        // Only a transport an applied description gave remote parameters
        // starts; one whose parameters arrive with a later description (a
        // renegotiation pranswer stages them for the final answer) waits.
        if (
          !iceTransport.checksStarted &&
          !iceTransport.getRemoteParameters()
        ) {
          return progressed;
        }
        // The offer gave it remote parameters, but the answer rejected it.
        if (this.secure.isIdle(dtlsTransport)) return progressed;
        // The ICE generation awaited below may end meanwhile (restart(),
        // resetRemoteGeneration()) or the transport retire (renegotiation,
        // close()): its outcome then changes no state, whether it failed,
        // was cancelled or connected. The connect() of the description that
        // carries the new generation reports that one.
        const generation = iceTransport.checksGeneration;
        const replaced = () =>
          iceTransport.checksGeneration !== generation ||
          !this.secure.dtlsTransports.includes(dtlsTransport);
        if (!iceTransport.checksStarted) {
          progressed = true;
          this.secure.setConnectionState("connecting");
          // A connectionstatechange subscriber may have restarted ICE: the
          // new generation's own connect() starts its checks.
          if (replaced()) return false;
          // SPED: the DTLS handshake rides on the ICE Binding exchange, so
          // both start together instead of DTLS waiting for ICE.
          const dtlsPromise =
            config.sped === true &&
            dtlsTransport.state === "new" &&
            dtlsTransport.hasRemoteParameters
              ? dtlsTransport.start()
              : undefined;
          const earlySctpPromise = dtlsPromise
            ? this.startEarlySctp(dtlsTransport, config)
            : undefined;
          const error = await Promise.all([
            iceTransport.start(),
            dtlsPromise,
            earlySctpPromise,
          ]).then(
            () => undefined,
            (err: unknown) => err ?? new Error("ICE start failed"),
          );
          if (replaced()) return false;
          if (error) {
            log("iceTransport.start failed", error);
            throw error;
          }
          iceReady = true;
          if (dtlsPromise) {
            // As for a DTLS transport started after ICE (below): start()
            // also returns when it closed meanwhile, which ends the attempt
            // as failed while a live m-line uses it, and SCTP on it is
            // ensured before this transport activation completes.
            if (
              (dtlsTransport.state as RTCDtlsTransport["state"]) !== "connected"
            ) {
              if (this.secure.dtlsTransports.includes(dtlsTransport)) {
                throw new Error(`DTLS transport ${dtlsTransport.state}`);
              }
              return false;
            }
            if (
              this.sctp.sctpTransport &&
              this.sctp.sctpTransport.dtlsTransport.id === dtlsTransport.id
            ) {
              await this.sctp.connectSctp();
            }
            return progressed;
          }
        } else if (iceTransport.state === "checking") {
          // Checks an earlier connect() (or a pranswer) started are awaited,
          // never started again.
          progressed = true;
          await iceTransport.checksSettled();
          if (replaced()) return false;
          iceReady = ["connected", "completed"].includes(iceTransport.state);
          if (!iceReady) {
            throw new Error(`ICE transport ${iceTransport.state}`);
          }
        }

        const needsStart =
          dtlsTransport.state === "new" || dtlsTransport.awaitsAssociationStart;
        if (dtlsTransport.state === "connecting" && !needsStart) {
          progressed = true;
          const state = await settledState(
            dtlsTransport.onStateChange,
            () => dtlsTransport.state,
            (state) => state !== "connecting",
          );
          if (state !== "connected") {
            throw new Error(`DTLS transport ${state}`);
          }
          this.startJoinedSctp(dtlsTransport);
          return true;
        }
        if (dtlsTransport.state === "connected") {
          this.startJoinedSctp(dtlsTransport);
        }
        if (!needsStart || !iceReady || !dtlsTransport.hasRemoteParameters) {
          return progressed;
        }

        progressed = true;
        this.secure.setConnectionState("connecting");
        // A start of a replaced association does not settle the new one.
        // Test: tests/issue/927.test.ts "a SPED handover while the first handshake runs: the replaced client's late connect() failure does not fail the new association"
        const association = dtlsTransport.association;
        const earlySctpPromise = this.startEarlySctp(dtlsTransport, config);
        // Attach handlers to both starts immediately. A fingerprint failure
        // can reject DTLS before the early SCTP association settles; awaiting
        // them sequentially would then leave its rejection unhandled.
        await Promise.all([
          dtlsTransport.start().catch((err) => {
            log("dtlsTransport.start failed", err);
            throw err;
          }),
          earlySctpPromise,
        ]);
        if (dtlsTransport.association !== association) return false;

        // start() also returns when the transport was closed meanwhile
        // (stop()): it never connected, so neither SCTP nor the connected
        // connectionState follows. A transport a live m-line still uses ends
        // the connection attempt as failed, so connecting never lingers; one
        // that was retired (renegotiation, close()) leaves the state to its
        // owner.
        if (
          (dtlsTransport.state as RTCDtlsTransport["state"]) !== "connected"
        ) {
          if (this.secure.dtlsTransports.includes(dtlsTransport)) {
            throw new Error(`DTLS transport ${dtlsTransport.state}`);
          }
          return false;
        }

        // SCTP on a newly started DTLS transport is ensured before this
        // transport activation completes.
        if (
          this.sctp.sctpTransport &&
          this.sctp.sctpTransport.dtlsTransport.id === dtlsTransport.id
        ) {
          await this.sctp.connectSctp();
        }
        return progressed;
      }),
    );

    if (epoch !== this.connectEpoch) return;
    // A transport can fail while this call waits (for example a fingerprint
    // re-validation failure); its earlier success must not report connected.
    if (
      res.find((r) => r.status === "rejected") ||
      this.secure.dtlsTransports.some((t) => t.state === "failed")
    ) {
      this.secure.setConnectionState("failed");
    } else if (res.some((r) => r.status === "fulfilled" && r.value)) {
      this.secure.setConnectionState("connected");
    }
  }

  /** Start or arm the SCTP role while SPED handshake writes become available. */
  private startEarlySctp(dtlsTransport: RTCDtlsTransport, config: PeerConfig) {
    const sctp = this.sctp.sctpTransport;
    if (config.sped !== true || !sctp || sctp.dtlsTransport !== dtlsTransport) {
      return Promise.resolve();
    }
    if (dtlsTransport.role === "client") {
      // The passive association must be armed before an early server INIT.
      return this.sctp.connectSctp();
    }
    if (
      dtlsTransport.role === "server" &&
      config.warp?.allowEarlyServerData === true
    ) {
      return dtlsTransport
        .waitForWriteReady()
        .then(() =>
          dtlsTransport.isEarlyServerWriteAllowed()
            ? this.sctp.connectSctp()
            : undefined,
        )
        .catch((error) => {
          // Early SCTP is optional; authenticated startup can retry it.
          log("early SCTP start cancelled; retry after authentication", error);
        });
    }
    return Promise.resolve();
  }

  /**
   * An SCTP transport that joined an already connected DTLS transport (the
   * first application m-line of a renegotiation) starts its association
   * there; the DTLS start above only covers a new transport.
   */
  private startJoinedSctp(dtlsTransport: RTCDtlsTransport) {
    const sctp = this.sctp.sctpTransport;
    if (
      !sctp ||
      sctp.dtlsTransport !== dtlsTransport ||
      sctp.sctp.associationState !== SCTP_STATE.CLOSED
    ) {
      return;
    }
    this.sctp.connectSctp().catch((error) => {
      log("sctp start failed", error);
    });
  }

  /** Connect a provisional ICE/DTLS generation without changing live bindings. */
  async connectPending() {
    const pending = [
      ...new Set(this.negotiation.transportByMid.values()),
    ].filter((transport) =>
      this.negotiation.isPendingOnlyTransport(transport.iceTransport.id),
    );
    for (const iceTransport of this.secure.iceTransports) {
      if (!this.negotiation.isPendingOnlyTransport(iceTransport.id)) {
        iceTransport.startProvisionalChecks();
      }
    }
    // Like connect(): checks of a generation start once (a pranswer applied
    // again awaits the running ones, an established generation is left
    // alone), and a DTLS handshake starts once.
    await Promise.all(
      pending.map(async (transport) => {
        const { iceTransport } = transport;
        // As in connect(): checks of an ended generation, or of a transport
        // that is no longer pending only (promoted by the final answer or
        // discarded), lead nowhere.
        const generation = iceTransport.checksGeneration;
        const replaced = () =>
          iceTransport.checksGeneration !== generation ||
          !this.negotiation.isPendingOnlyTransport(iceTransport.id);
        if (!iceTransport.checksStarted) {
          if (!iceTransport.getRemoteParameters()) return;
          iceTransport.connection.iceControlling =
            this.host.signalingState() === "have-remote-pranswer";
          const error = await iceTransport.start().then(
            () => undefined,
            (err: unknown) => err ?? new Error("ICE start failed"),
          );
          if (replaced()) return;
          if (error) throw error;
        } else if (iceTransport.state === "checking") {
          await iceTransport.checksSettled();
          if (replaced()) return;
        }
        if (!["connected", "completed"].includes(iceTransport.state)) return;
        if (transport.state === "connecting") {
          await settledState(
            transport.onStateChange,
            () => transport.state,
            (state) => state !== "connecting",
          );
          return;
        }
        if (transport.state === "new" && transport.hasRemoteParameters) {
          await transport.start();
        }
      }),
    );
  }
}

/**
 * The first state `done` accepts: the current one, or a later one `event`
 * reports. A completed event (the transport stopped) settles with the state
 * the transport is left in.
 */
function settledState<S>(
  event: Event<[S]>,
  current: () => S,
  done: (state: S) => boolean,
) {
  return new Promise<S>((resolve) => {
    if (done(current()) || event.ended) {
      resolve(current());
      return;
    }
    const { unSubscribe } = event.subscribe(
      (state) => {
        if (!done(state)) return;
        unSubscribe();
        resolve(state);
      },
      () => resolve(current()),
    );
  });
}
