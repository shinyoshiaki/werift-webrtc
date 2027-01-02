import * as timers from "node:timers/promises";
import { randomBytes } from "crypto";
import { Candidate, remoteTcpTypeForIncoming } from "./candidate";
import type {
  IceCandidateErrorInfo,
  IceServerReachedInfo,
  IceServerRef,
} from "./candidateError";
import { CandidateGatherer } from "./candidateGatherer";
import {
  CONNECTIVITY_CHECK_REPLAY_CACHE_TTL_MS,
  CONNECTIVITY_CHECK_TA_MS,
  connectivityCheckTiming,
} from "./connectivityCheck";
import { ConsentFreshness } from "./consent";
import { MdnsLookup } from "./dns/lookup";
import {
  IceRestartedError,
  type TransactionError,
  TransactionTimeout,
} from "./exceptions";
import {
  type FailoverHost,
  FailoverMonitor,
  type FailoverThresholds,
  resolveFailoverThresholds,
} from "./failover";
import {
  type IceGatheringErrorInfo,
  IceGatheringErrorReason,
} from "./gatheringError";
import { type Cancelable, cancelable, PQueue, randomString } from "./helper";
import {
  BACKUP_UNKNOWN_RTT_RESPONSE_TIMEOUT,
  CandidatePair,
  CandidatePairState,
  CONSENT_INTERVAL,
  CONSENT_TIMEOUT,
  compareCandidatePairPriority,
  consentResponseTimeoutMs,
  DEFAULT_INCOMING_CHECK_TIMEOUT,
  defaultOptions,
  FAILOVER_CONSENT_EXPIRED_GRACE,
  ICE_COMPLETED,
  ICE_FAILED,
  type IceConnection,
  type IceOptions,
  type IceState,
  isCandidateAllowedByGatherOptions,
  isRelayOnlyGathering,
  mergeIceServerOptions,
  type NormalizedTurnServer,
  normalizeIceServerOptions,
  sortCandidatePairs,
  validateRemoteCandidate,
} from "./iceBase";
import {
  type Address,
  debug,
  Event,
  isImmediateUdpSend,
  validateUdpBufferSizes,
} from "./imports/common";
import {
  buildCheckRequest,
  type CheckRequestParams,
  decodeTxUsername,
  isRoleConflict,
  receivedNomination,
  responseIntegrityMode,
} from "./internal/checkMessages";
import {
  type IceDatagramContext,
  isAuthenticatedHandshakePair,
} from "./internal/datagram";
import { getDefaultRouteAddresses } from "./internal/defaultRoute";
import {
  getAssignedInterfaceAddresses,
  getHostInterfaceAddresses,
  readNetworkInterfaces,
} from "./internal/hostInterfaces";
import { resolveHostAddresses } from "./internal/resolveHostAddresses";
import {
  type ConnectionSpedState,
  decoratePendingSped,
  getConnectionSpedRuntime,
  isConnectionSpedEnabled,
  setConnectionSpedRuntime,
} from "./internal/sped-bind";
import { SpedBindingResponseCache } from "./internal/sped-binding-cache";
import { StunKeyCache } from "./internal/stunKeyCache";
import {
  DEFAULT_NOMINATION_DELAY_MS,
  ICE_NOMINATION_ABANDONED,
  NOMINATION_ATTEMPTS,
  type NominationHint,
  type NominationHost,
  type NominationOutcome,
  pairKey,
  RegularNomination,
} from "./nomination/regularNomination";
import { SelectionController } from "./nomination/selectionController";
import { SelectionReplacement } from "./nomination/selectionReplacement";
import { type CheckAttempt, PairCheck } from "./pairCheck";
import { ProvisionalChecklist } from "./provisional";
import { type SpedRuntime, sameCandidatePair } from "./sped/runtime";
import { classes, methods } from "./stun/const";
import { Message, parseMessage } from "./stun/message";
import { StunProtocol } from "./stun/protocol";
import type { Protocol, TransactionRequestOptions } from "./types/model";

const log = debug("werift-ice : packages/ice/src/ice.ts : log");

/** Fallback STUN server when none is configured (constructor / setIceServers). */
const DEFAULT_STUN_SERVER: Address = ["stun.l.google.com", 19302];
/** @see tests/ice/check-list-before-candidates-end.test.ts "a grace of %s longer than a Node timer does not end at once" */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** @see packages/ice/tests/ice/interface-enumeration.test.ts「without servers or explicit addresses: ends with interface-enumeration-failed then no-candidates」(errorText) */
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * The URL `onIceCandidateError` names the built-in default STUN server by:
 * it is in no configuration, so werift synthesizes one.
 */
export const DEFAULT_STUN_SERVER_URL = "stun:stun.l.google.com:19302";

// The ICE agent. This file keeps the public API, the lifecycle (restart,
// close, state), the protocol event wiring and the live checklist
// (connect / checkStart / checkComplete / checkIncoming) and candidate
// gathering (gatherCandidates / getCandidatePromises). Its other parts live in
// collaborators the agent supplies through a host object:
// - consent.ts: RFC 7675 consent freshness of the selected pair
// - provisional.ts: the checklist of an ICE restart negotiated with a pranswer
// - nomination/regularNomination.ts: RFC 8445 regular nomination
// - nomination/selectionReplacement.ts: semi-aggressive nomination /
//   renomination replacing the selection
// - internal/checkMessages.ts: building and reading connectivity checks
export class Connection implements IceConnection {
  private _iceControlling: boolean;
  /** @internal SPED wiring (see internal/sped-bind.ts); PeerConfig.sped only. */
  readonly internalSped: ConnectionSpedState = { enabled: false };
  /** @internal Source/generation-aware datagram event (see internal/datagram.ts). */
  internalDatagramEvent?: Event<[IceDatagramContext]>;

  localUsername = randomString(4);
  localPassword = randomString(22);
  remoteIsLite = false;
  /** The peer advertised `a=ice-options:renomination` (see `IceOptions.renomination`). */
  remoteRenomination = false;
  remoteIceOptions: string[] = [];
  remotePassword: string = "";
  remoteUsername: string = "";
  /**
   * Remote ufrags of replaced generations (bounded). A late check one of them
   * sends is still answered but never adds a candidate or pair to the new
   * generation's checklist.
   */
  private retiredRemoteUsernames: string[] = [];
  checkList: CandidatePair[] = [];
  localCandidates: Candidate[] = [];
  /**
   * STUN servers gathering queries: the configured ones (see
   * normalizeIceServerOptions), or the built-in default when none is
   * configured and useDefaultStunServer is not false.
   */
  stunServers: Address[] = [];
  /** Whether stunServers is the built-in default (none configured). */
  private usesDefaultStunServer = false;
  /** TURN servers gathering allocates on, one allocation each. */
  turnServers: NormalizedTurnServer[] = [];
  options: IceOptions;
  remoteCandidatesEnd = false;
  /**
   * End-of-candidates arrived while earlier candidates were still resolving
   * (mDNS). No candidate is accepted any more; `remoteCandidatesEnd` follows
   * once those resolutions settle.
   */
  private remoteCandidatesEndRequested = false;
  /**
   * mDNS resolutions of remote candidates that arrived before
   * end-of-candidates. close() (and restart()) closes `lookup`, which rejects
   * them at once.
   */
  private readonly remoteResolutions = new Set<Promise<string>>();
  localCandidatesEnd = false;
  /** connect() began this generation's checks (their outcome sets the state). */
  private checksBegun = false;
  /** connect() stopped scheduling checks (a later pair must start its own). */
  private schedulingStopped = false;
  /**
   * The waits of connect() (one per concurrent call) for the peer's first
   * check on an empty check list; woken when a pair is added or the local
   * gathering ends (waitForIncomingCheck).
   */
  private readonly incomingCheckWaits = new Set<AbortController>();
  generation = -1;
  /**
   * Counts every reset of the remote generation: a local ICE restart and a
   * remote-only one. Remote-side work (a candidate's mDNS lookup, the wait
   * for end-of-candidates, consent, a nomination in flight) belongs to the
   * value it started with. A remote-only restart leaves `generation` (the
   * local gathering's) alone.
   */
  private remoteGeneration = 0;
  /**
   * Local credentials STUN requests may use, by ufrag: the current ones, the
   * generation the last restart replaced and a staged (provisional) one.
   */
  userHistory: { [username: string]: string } = {};
  /** restart() ran once (the constructor's first generation exists). */
  private restarted = false;
  private readonly tieBreaker: bigint = randomBytes(8).readBigUInt64BE(0);
  state: IceState = "new";
  /** close() ran; unlike `state`, a restart does not reset it. */
  private closed = false;
  /** Resolves remote mDNS candidates; closed (pending lookups cancelled) by restart() and close(). */
  lookup?: MdnsLookup;

  private _remoteCandidates: Candidate[] = [];
  // P2P接続完了したソケット
  nominated?: CandidatePair;
  /** Authenticated pair the remote peer last sent application data on. */
  private lastDataPair?: CandidatePair;
  /**
   * Selected pairs of the previous generation (ours and the one the peer was
   * sending on; nomination can be asymmetric). RFC 8445 §9: media continues
   * over the previously selected pair until the restart selects a new one.
   * The peer may keep using it after we nominate, so these are released once
   * the peer sends on an authenticated current-generation pair.
   */
  private previousSelectedPairs: CandidatePair[] = [];
  /** The ICE-lite nomination (first valid pair, in `checkStart`) is in flight. */
  private liteNominating = false;
  /** Regular nomination (RFC 8445 §8.1.1) of the live checklist. */
  private readonly nomination = new RegularNomination(
    this.liveNominationHost(),
  );
  /** Semi-aggressive nomination and renomination: replacing the selection. */
  private readonly selection = new SelectionReplacement({
    checkList: () => this.checkList,
    selected: () => this.nominated,
    controlling: () => this.iceControlling,
    closed: () => this.state === "closed",
    remoteGeneration: () => this.remoteGeneration,
    usesRenomination: () => this.usesRenomination(),
    usesSemiAggressiveNomination: () => this.usesSemiAggressiveNomination(),
    outbidsUnanswered: () => !this.negotiatedRenomination(),
    replacesSelection: () => this.replacesSelection(),
    replacesWith: (pair) => this.replacesWith(pair),
    outranks: (pair, other) => this.outranks(pair, other),
    bestValidPair: (pairs) => this.bestValidPair(pairs),
    isTcpPair: (pair) => this.isTcpPair(pair),
    check: (pair) => {
      pair.handle = this.checkStart(pair);
    },
    complete: (pair) => this.checkComplete(pair),
    sendNomination: (pair, signal, value) =>
      this.sendNomination(pair, signal, value),
    isStaleNomination: (pair, generation) =>
      this.isStaleNomination(pair, generation),
    roleConflict: () => this.switchRole(false),
    allows: (pair) => this.failoverAllows(pair),
    failoverReplaces: (pair) =>
      this.switchNomination?.pair === pair ||
      (this.selectionFailing() && this.failover.writable(pair)),
    nominationEnded: (pair) => {
      if (this.switchNomination?.pair === pair) {
        this.switchNomination = undefined;
      }
    },
    retriesForever: () => this.failoverEnabled(),
    selectionDown: () => this.selectionFailing(),
  });
  /** See `NominationHint`; set by the restart that ends a provisional checklist. */
  private nominationHint?: NominationHint;
  /** USE-CANDIDATE re-sent for a pair selected before the agent became controlling (`confirmSelections`). */
  private readonly selectionConfirmations = new Set<AbortController>();
  /**
   * Aborted when the remote generation ends (restart, restartRemote, close):
   * every check and nomination transaction of that generation stops with it.
   *
   * Every STUN request of the agent and what cancels it (a late result of an
   * ended generation changes no state of the generation that replaced it):
   * - `checkStart` (live check): its handle (`pair.handle`: checklist
   *   completed, replaced, other remote ufrag dropped) and this signal; an
   *   aborted check changes nothing.
   * - `retryCheck` (487 role conflict / 401 retry): the handle of the check
   *   it replaces and this signal (the retry is a `checkStart`).
   * - regular nomination in `checkStart` (toward an ICE-lite peer): the
   *   check's signal; `isStaleNomination` guards `liteNominating`, the pair
   *   state and `checkComplete`.
   * - `RegularNomination` (live: `sendNomination`): this signal and the
   *   attempt's own, which `reset()` (restart, restartRemote,
   *   resetNominatedPair, close) and `invalidate()` (role change) abort; a
   *   result of a replaced attempt is ignored. Its delay timer is cleared by
   *   `reset()`.
   * - `ProvisionalChecklist` checks and nominations: `generation.checks`
   *   (`end()`, a replacement pranswer, close); `belongs()`, and
   *   the provisional `RegularNomination` as above.
   * - consent checks (`ConsentFreshness`): a per-request `AbortController`
   *   and `consent.stop()`; its session id.
   * - `serverReflexiveCandidate` (gathering): `protocol.close()`; otherwise
   *   it ends by its retransmission timeout, and `stale()` drops the
   *   candidate (or the failure) of an ended gather.
   * - TURN client requests: the `closing` signal and `TurnProtocol.close()`;
   *   unless `turnTcpFallbackDelayMs` is off a UDP server's allocations end by
   *   `generationEnd`, which `restart()` aborts too.
   * Regression tests: `tests/ice/check-cancel.test.ts`.
   */
  private remoteChecks = new AbortController();
  /** The live checklist is settled: a pair was selected, or its nomination abandoned. */
  private checkListDone = false;
  /**
   * Aborted together with `checkListDone` (`endCheckList`), one per
   * generation (`reopenCheckList`): connect() stops waiting for the next
   * check slot (Ta) then.
   */
  private checkListEnd = new AbortController();
  /** Aborted by close(): a TURN allocation still running is released. */
  private readonly closing = new AbortController();
  /**
   * Aborted when restart() replaces the current generation, and for good by
   * close().
   * @see tests/pbt/relayLifetime/relayLifetimeProperty.test.ts "no allocation outlives its generation or the agent"
   */
  private generationEnd = new AbortController();
  /**
   * Results for connect() of the current generation. A restart replaces the
   * queue; a connect() of the replaced generation keeps the old one and
   * stops on that generation's `remoteChecks` signal instead (connectError).
   */
  private checkListState = new PQueue<number>();
  /** @see tests/ice/check-list-before-candidates-end.test.ts "%s: a peer-reflexive pair formed after the failure still connects" */
  private checkListEpoch = 0;
  private exhaustedEpoch: number | undefined;
  private earlyChecks: [Message, Address, Protocol][] = [];
  private earlyChecksDone = false;
  /**
   * Checks the staged generation the last restart() replaced received
   * before the commit (the peer applied the offer and checked the staged
   * ufrag before its answer arrived). Held only until the commit tells
   * whether that generation became live (`commitLocalCredentials`).
   */
  private endedStagedChecks?: {
    localUsername: string;
    checks: [Message, Address, Protocol][];
  };
  /**
   * The committed generation's checks of `endedStagedChecks`: connect()
   * replays those from the live remote ufrag as early checks. A peer that
   * does not repeat a check that already succeeded (Firefox) is otherwise
   * never learned as a peer-reflexive candidate of the new generation.
   */
  private carriedChecks: [Message, Address, Protocol][] = [];
  private localCandidatesStart = false;
  private protocols: Protocol[] = [];
  /** Prepared STUN integrity keys of the local and remote passwords. */
  private readonly stunKeys = new StunKeyCache();

  /**
   * The `integrityKey` / options arguments of `Protocol.request` for
   * `password`: a fresh `Buffer` of its UTF-8 bytes (what `Protocol`
   * implementations receive, as before) and the cached prepared key in the
   * options, which werift's protocols sign and verify with.
   */
  private integrityRequestArgs(
    password: string,
    options: TransactionRequestOptions,
  ): [Buffer, TransactionRequestOptions] {
    // From the password, not from the shared key's `bytes`, which a Protocol
    // implementation could have written to.
    // Test: tests/stun/preparedIntegrityKey.test.ts "writing to the prepared key's bytes does not change the password bytes of later requests"
    return [
      Buffer.from(password, "utf8"),
      { ...options, preparedIntegrityKey: this.stunKeys.get(password) },
    ];
  }
  /** RFC 7675 consent freshness of the selected pair. */
  private readonly consent = new ConsentFreshness({
    selected: () => this.nominated,
    state: () => this.state,
    setState: (state) => this.setState(state),
    remoteGeneration: () => this.remoteGeneration,
    remotePassword: () => this.remotePassword,
    integrityKey: (password) => this.stunKeys.get(password),
    iceLite: () => this.iceLite,
    integrityAlgorithm: () => this.options.messageIntegrity,
    buildRequest: (pair) =>
      this.buildRequest({
        nominate: this.shouldNominateConsentRequest(pair),
        nomination: this.consentNomination(pair),
        localUsername: this.localUsername,
        remoteUsername: this.remoteUsername,
        iceControlling: this.iceControlling,
        localCandidate: pair.localCandidate,
      }),
    generation: () => this.generation,
    decorateRequest: (request, pair) => this.decorateSpedRequest(request, pair),
    onResponse: (response, addr, pair, generation) =>
      this.consumeSpedStun(response, addr, pair.protocol, pair, generation),
    failover: {
      enabled: () => this.linkMonitorEnabled(),
      liveness: (pair) => this.failover.livenessOf(pair),
      thresholds: () => this.failoverThresholds,
      shortenBySilence: () => this.failoverEnabled(),
      responded: (pair) => {
        this.failover.responded(pair);
        this.onLinkChanged();
      },
      unanswered: (pair) => {
        this.failover.unanswered(pair);
        this.onLinkChanged();
      },
      expired: () => {
        // No data may be sent any more, but a writable backup may still
        // take over (the controlling agent nominates it, a controlled one
        // waits for the peer to). The agent is `disconnected` meanwhile and
        // fails unless the selection moves within
        // FAILOVER_CONSENT_EXPIRED_GRACE (or once no writable backup is
        // left, updateLinkState). The expired pair is not checked any more:
        // it is used again only if selected anew.
        if (!this.failover.hasWritableBackup()) {
          this.failover.reset();
          this.switching.stop();
          return false;
        }
        this.startConsentExpiredGrace();
        this.onLinkChanged();
        return true;
      },
    },
  });

  /**
   * Failover of the selected pair without an ICE restart (see
   * `failoverEnabled`): the backup pairs it monitors and the liveness of
   * the selected one.
   */
  private readonly failover = new FailoverMonitor(this.failoverHost());
  /**
   * The pair a nomination that moves the selection off a pair that still
   * outranks (or equals) it is sent for, until its outcome, and why
   * (`failover`: `evaluateFailover`; `receiving`, `rtt`:
   * `SelectionController`). When it succeeds the selection moves to it even
   * if the old pair answered again meanwhile (the peer may already have taken
   * the nomination). After `failover` and `receiving` the old pair's socket
   * is demoted (D4).
   * @see tests/ice/selection-controller.test.ts "receiving: a selection that recovers within RECEIVING_SWITCHING_DELAY stays; one that does not moves after it"
   * @see tests/ice/selection-controller.test.ts "an RTT switch within the hold is not a failover: the old pair is not demoted"
   */
  private switchNomination?: {
    pair: CandidatePair;
    reason: "failover" | "receiving" | "rtt";
  };
  /**
   * The agent failed over without negotiated renomination and nominates with
   * NOMINATION values from then on (see `renominateForFailover`). Kept across
   * ICE restarts: the values the peer took only grow.
   */
  private renominatesAfterFailover = false;
  /** The pairs `probeRelayPairs` has still to check, and the timer of the next. */
  private readonly relayProbes = new Set<CandidatePair>();
  private relayProbeTimer?: ReturnType<typeof setTimeout>;
  /**
   * The controlling agent's choice among the selection and the monitored
   * backups by receiving state and RTT (libwebrtc's ICE controller).
   */
  private readonly switching = new SelectionController({
    active: () =>
      this.iceControlling &&
      this.replacesSelection() &&
      this.failoverEnabled() &&
      !this.selection.nominating &&
      (this.state === "connected" || this.state === "completed") &&
      !this.selectionDown(),
    selected: () => this.nominated,
    candidates: () => this.failover.backupPairs,
    liveness: (pair) => this.failover.livenessOf(pair),
    thresholds: () => this.failoverThresholds,
    writable: (pair, now) => this.failover.writable(pair, now),
    allows: (pair) => this.replacesWith(pair) && this.failoverAllows(pair),
    comparePriority: (pair, other) =>
      compareCandidatePairPriority(
        pair.localCandidate,
        pair.remoteCandidate,
        other.localCandidate,
        other.remoteCandidate,
        this.iceControlling,
      ),
    switchTo: (pair, reason) => {
      if (reason === "receiving") this.renominateForFailover();
      this.switchNomination = { pair, reason };
      this.selection.nominate(pair);
    },
  });
  /** See `failoverThresholds`. */
  private failoverThresholdsCache?: {
    source: IceOptions["failover"];
    value: FailoverThresholds;
  };
  /**
   * The selected pair's consent expired while a backup was writable: the
   * agent fails when this fires unless the selection moved first
   * (FAILOVER_CONSENT_EXPIRED_GRACE).
   */
  private consentExpiredGrace?: ReturnType<typeof setTimeout>;
  /** The state `disconnected` replaced, restored when the selection works again. */
  private stateBeforeDisconnect?: IceState;
  private readonly resolvedSend = Promise.resolve();

  /** Host, server-reflexive and relay gathering (`CandidateGatherer`). */
  private readonly gatherer = new CandidateGatherer({
    options: () => this.options,
    iceLite: () => this.iceLite,
    generation: () => this.generation,
    localUsername: () => this.localUsername,
    protocols: () => this.protocols,
    stunServers: () => this.stunServers,
    turnServers: () => this.turnServers,
    defaultStunServer: () =>
      this.usesDefaultStunServer
        ? { address: DEFAULT_STUN_SERVER, url: DEFAULT_STUN_SERVER_URL }
        : undefined,
    isGathering: (generation) => this.isGathering(generation),
    closing: () => this.closing.signal,
    generationEnd: () => this.generationEnd.signal,
    remoteCandidates: () => this.remoteCandidates,
    selecting: () => !this.nominated && !this.checkListDone,
    ensureProtocol: (protocol) => this.ensureProtocol(protocol),
    pairLocalProtocol: (protocol) => this.pairLocalProtocol(protocol),
    appendLocalCandidate: (candidate) => this.appendLocalCandidate(candidate),
    emitCandidateError: (stale, generation, server, failure, local) =>
      this.emitCandidateError(stale, generation, server, failure, local),
    emitServerReached: (stale, generation, server) =>
      this.emitServerReached(stale, generation, server),
    releaseTurn: (protocol) => this.releaseTurn(protocol),
    turnReleased: () => this.turnReleased(),
  });
  /** TURN allocations being released (see {@link Connection.releaseTurn}). */
  private readonly releasingTurn = new Set<Promise<void>>();
  /**
   * Settles when the background server-reflexive queries of the current
   * generation end (see {@link Connection.waitForLocalCandidatesEnd}).
   */

  private localCandidatesEndPromise?: Promise<void>;
  /**
   * @see tests/ice/check-list-before-candidates-end.test.ts "resolves when an ICE restart replaces the generation while its gathering is stalled"
   * @see tests/ice/check-list-before-candidates-end.test.ts "repeated waits in one generation leave no registration behind"
   */
  private generationWaitReleases = new Set<() => void>();
  /**
   * Remote candidates whose path may still get a wildcard socket
   * (`openUncoveredPath`): the scheduling of checks does not end before that.
   */
  private readonly openingPaths = new Set<Candidate>();
  /** ICE restart generation checked beside the selected current pair. */
  private readonly provisionalChecklist = new ProvisionalChecklist({
    closed: () => this.closed,
    integrityKey: (password) => this.stunKeys.get(password),
    iceLite: () => this.iceLite,
    iceControlling: () => this.iceControlling,
    remoteIsLite: () => this.remoteIsLite,
    localCandidatesEnd: () => this.localCandidatesEnd,
    options: () => this.options,
    protocols: () => this.protocols,
    mdnsLookup: () => {
      this.lookup ??= new MdnsLookup();
      return this.lookup;
    },
    isUncheckedPair: (pair) => this.isUncheckedPair(pair),
    isWildcardProtocol: (protocol) =>
      this.gatherer.isWildcardProtocol(protocol),
    wildcardPathUncovered: (remoteCandidate) =>
      this.gatherer.wildcardPathUncovered(remoteCandidate),
    nominatesFullPeer: () => this.nominatesFullPeer(),
    usesRegularNomination: () => this.usesRegularNomination(),
    replacesWith: (pair) => this.replacesWith(pair),
    regularNominationPairs: (pairs) => this.regularNominationPairs(pairs),
    bestValidPair: (pairs) => this.bestValidPair(pairs),
    outranks: (pair, other) => this.outranks(pair, other),
    nominationDelayMs: () => this.nominationDelayMs,
    messageIntegrity: () => this.options.messageIntegrity,
    checkTiming: (pair, pairs) => this.checkTiming(pair, pairs),
    nominationRequestOptions: (pair, pairs) =>
      this.nominationRequestOptions(pair, pairs),
    buildRequest: (params) => this.buildRequest(params),
    switchRole: (iceControlling) => this.switchRole(iceControlling),
  });
  readonly onData = new Event<[Buffer]>();
  readonly stateChanged = new Event<[IceState]>();
  readonly onIceCandidate: Event<[Candidate]> = new Event();
  /**
   * A STUN server query or TURN allocation of the current generation's
   * gathering failed (W3C `icecandidateerror`), synchronously and without
   * changing the gathering: other servers and sockets go on, and gathering
   * still completes. A server answering with an error gives its ERROR-CODE,
   * once per local socket and generation. One that is not reached (timeout,
   * `stunGatherTimeout`, DNS, connect or socket error) gives 701, once per
   * server and generation and only when no local socket reached it (a STUN
   * server is reported when the last socket's query ended). A TURN server's UDP attempt and its TCP fallback are
   * one failure, reported when both failed (a server's error code wins over
   * 701). A credential retry (401 / 438) that succeeds is not a failure.
   * Nothing is fired for a replaced generation or after close (the event
   * completes then). A STUN failure carries the host address of a socket
   * that asked; a TURN one carries none. The built-in default STUN server (none
   * configured, `useDefaultStunServer` not false) is named by the
   * synthesized URL {@link DEFAULT_STUN_SERVER_URL} in `server.urls`.
   */
  readonly onIceCandidateError = new Event<[IceCandidateErrorInfo]>();
  /**
   * The current generation's gathering reported an error (werift extension,
   * see {@link IceGatheringErrorInfo}). New reasons may be added: handle
   * unknown values.
   * @see tests/ice/interface-enumeration.test.ts "without servers or explicit addresses: ends with interface-enumeration-failed then no-candidates"
   * @see packages/ice/tests/ice/interface-enumeration.test.ts「a STUN server still gives a server-reflexive candidate」
   * @see packages/ice/tests/ice/interface-enumeration.test.ts「an unexpected exception reports gathering-failed, ends the generation and rejects」
   * @see packages/ice/tests/ice/interface-enumeration.test.ts「restarting from the no-candidates listener leaves the new generation ungathered」
   * @see packages/ice/tests/ice/interface-enumeration.test.ts「nothing is reported after close」
   * @see packages/ice/tests/ice/interface-enumeration.test.ts「nothing is reported for a generation an ICE restart replaced」
   * @see packages/ice/tests/ice/interface-enumeration.test.ts「a listener that throws does not stop the gathering or the later listeners」
   */
  readonly onGatheringError = new Event<[IceGatheringErrorInfo]>({
    onListenerError: (error) => log("onGatheringError listener threw", error),
  });
  /**
   * A STUN or TURN server of the current generation's gathering answered:
   * a STUN query or TURN allocation gave a candidate, or the server sent an
   * error response (see {@link IceServerReachedInfo}). Synchronous; nothing
   * is fired for a replaced generation or after close.
   */
  readonly onIceServerReached = new Event<[IceServerReachedInfo]>();

  /** The staged ICE restart generation (`ProvisionalChecklist`). */
  private get provisional() {
    return this.provisionalChecklist.generation;
  }

  /** @internal SPED controller; unset unless PeerConfig.sped (or tests) attach it. */
  private get spedRuntime(): SpedRuntime | undefined {
    return getConnectionSpedRuntime(this);
  }
  private set spedRuntime(runtime: SpedRuntime | undefined) {
    setConnectionSpedRuntime(this, runtime);
  }
  /**
   * Exact SPED Binding Response bytes keyed by STUN transaction id.
   * Handshake only: TTL = STUN transaction lifetime, LRU-capped.
   */
  private spedBindingCache = new SpedBindingResponseCache();

  constructor(_iceControlling: boolean, options?: Partial<IceOptions>) {
    validateUdpBufferSizes({
      udpRecvBufferSize: options?.udpRecvBufferSize,
      udpSendBufferSize: options?.udpSendBufferSize,
    });
    this._iceControlling = _iceControlling;
    this.options = {
      ...defaultOptions,
      ...options,
    };
    if (this.iceLite) {
      this._iceControlling = false;
    }
    this.applyStunTurnServersFromOptions();
    this.restart();
    log("new Connection", this.options);
  }

  /**
   * Replace STUN/TURN servers after construction.
   * Server-related fields are replaced (not partial-merged) so that removing
   * TURN clears residual credentials. W3C setConfiguration replaces the ICE
   * server list rather than merging additively.
   *
   * Used when servers are learned after the gatherer was built (e.g. WHIP
   * Link headers) and must take effect before the next gather pass.
   */
  setIceServers(options: Partial<IceOptions>) {
    // Server fields are assigned even when undefined, so a STUN-only update
    // or an unset TLS / address-family option leaves nothing behind.
    this.options = mergeIceServerOptions(this.options, options);
    this.applyStunTurnServersFromOptions();
    log("Connection ice servers updated", this.options);
  }

  /**
   * Derive Connection.stunServers / turnServers from this.options.
   * Shared by the constructor and setIceServers so both paths validate and
   * default identically.
   */
  private applyStunTurnServersFromOptions() {
    const { stunServers, turnServers } = normalizeIceServerOptions(
      this.options,
    );
    this.usesDefaultStunServer = !(
      stunServers.length > 0 || this.options.useDefaultStunServer === false
    );
    this.stunServers = this.usesDefaultStunServer
      ? [DEFAULT_STUN_SERVER]
      : stunServers;
    this.turnServers = turnServers;
  }

  /** @deprecated The first of {@link Connection.stunServers}. */
  get stunServer(): Address | undefined {
    return this.stunServers[0];
  }

  /** @deprecated Replaces {@link Connection.stunServers} with this one server (none for undefined). */
  set stunServer(server: Address | undefined) {
    this.stunServers = server ? [server] : [];
  }

  /** @deprecated The address of the first of {@link Connection.turnServers}. */
  get turnServer(): Address | undefined {
    return this.turnServers[0]?.address;
  }

  /**
   * @deprecated Replaces {@link Connection.turnServers} with this one server
   * and the deprecated turnUsername / turnPassword / turnTransport options
   * (none for undefined).
   */
  set turnServer(server: Address | undefined) {
    this.turnServers = server
      ? normalizeIceServerOptions({
          turnServer: server,
          turnUsername: this.options.turnUsername,
          turnPassword: this.options.turnPassword,
          turnTransport: this.options.turnTransport,
        }).turnServers
      : [];
  }

  get iceControlling() {
    return this._iceControlling;
  }

  set iceControlling(value: boolean) {
    if (this.iceLite) {
      value = false;
    }
    // RFC 8445 §6.1.1. tests/ice/ice.test.ts "an offer/answer without an ICE restart keeps the roles of the checks in progress (RFC 8445 §6.1.1)"
    // tests/ice/ice.test.ts "once the checks began only a role conflict changes the role; restartRemote() lets offer/answer assign it again"
    if (this.nominated || this.checksBegun) {
      return;
    }
    this.applyIceControlling(value);
  }

  get iceLite() {
    return this.options.iceLite;
  }

  /**
   * Keep the selected path of the generation a restart replaces: the peer
   * keeps sending media on it until it moves to the new selected pair
   * (RFC 8445 §9). Its datagrams stay deliverable as media only.
   */
  private retainSelectedPairs() {
    const selected = [this.nominated, this.lastDataPair].filter(
      (pair): pair is CandidatePair =>
        pair !== undefined && isAuthenticatedHandshakePair(pair),
    );
    if (selected.length > 0) {
      this.previousSelectedPairs = [...new Set(selected)];
    }
    this.lastDataPair = undefined;
  }

  async restart() {
    this.retainSelectedPairs();
    this.generation++;
    this.generationEnd.abort("restarted");
    // A closed agent allocates nothing more, also when it is restarted.
    if (!this.closing.signal.aborted) {
      this.generationEnd = new AbortController();
    }
    this.abandonInFlightStunTransactions();
    this.remoteGeneration++;

    const previous = this.restarted
      ? { [this.localUsername]: this.localPassword }
      : {};
    this.localUsername = randomString(4);
    this.localPassword = randomString(22);
    if (this.options.localPasswordPrefix) {
      this.localPassword =
        this.options.localPasswordPrefix +
        this.localPassword.slice(this.options.localPasswordPrefix.length);
    }
    // Only the replaced generation's credentials stay beside the new ones
    // (a check the remote peer sent before it applied the restart is still
    // answered); older generations and staged credentials are dropped, so
    // the history does not grow with every restart.
    this.userHistory = {
      ...previous,
      [this.localUsername]: this.localPassword,
    };
    this.restarted = true;

    this.retireRemoteUsername();
    this.remoteUsername = "";
    this.remotePassword = "";
    this.localCandidates = [];
    this._remoteCandidates = [];
    this.remoteCandidatesEnd = false;
    this.remoteCandidatesEndRequested = false;
    this.remoteResolutions.clear();
    this.localCandidatesEnd = false;
    this.localCandidatesEndPromise = undefined;
    this.releaseGenerationWaits();
    this.checksBegun = false;
    this.schedulingStopped = false;
    this.state = "new";
    this.lookup?.close?.();
    this.lookup = undefined;
    this.nominated = undefined;
    this.liteNominating = false;
    // Taken before `provisionalChecklist.reset()` drops the provisional checklist.
    const hint = this.provisionalNominationHint();
    this.nomination.reset();
    this.selection.abort();
    this.nominationHint = hint;
    this.cancelChecks();
    this.checkList = [];
    this.reopenCheckList();
    this.earlyChecks = [];
    this.earlyChecksDone = false;
    this.localCandidatesStart = false;

    // protocolsはincomingのearlyCheckに使うかもしれないので残す
    for (const protocol of this.protocols) {
      if (protocol.localCandidate) {
        protocol.localCandidate.refreshId();
        protocol.localCandidate.generation = this.generation;
        protocol.localCandidate.ufrag = this.localUsername;
      }
    }

    // Tear down consent timers/transactions; new credentials require a new session.
    this.consent.stop();
    this.spedBindingCache.clear();
    this.spedRuntime?.reset(this.generation);
    // Taken before `provisionalChecklist.reset()` drops the staged generation
    // (and the checks of replaced staged generations it kept). A generation
    // a pranswer started checking carries its checks too: its
    // `nominationHint` only prefers a pair, it creates none, so a final
    // answer without candidates from a peer that does not repeat a check
    // that succeeded would otherwise leave the checklist empty.
    const staged = this.provisional;
    this.carriedChecks = [];
    this.endedStagedChecks = staged
      ? { localUsername: staged.localUsername, checks: staged.receivedChecks }
      : undefined;
    this.provisionalChecklist.reset();
  }

  /** DTLS handshake datagram on an authenticated current-generation pair. */
  private async sendHandshakeOnAuthenticatedPair(
    pair: CandidatePair,
    bytes: Buffer,
    generation: number,
  ) {
    if (generation !== this.generation) {
      return;
    }
    if (!isAuthenticatedHandshakePair(pair)) {
      return;
    }
    this.spedRuntime?.pinHandshakePath(pair);
    await pair.protocol.sendData(bytes, pair.remoteAddr);
  }

  /**
   * Direct fallback only on a current-generation authenticated CandidatePair.
   * No pair (e.g. earlyChecks) means no wire send.
   */
  private async maybeSendSpedFallback(
    protocol: Protocol,
    addr: Address,
    generation: number,
  ) {
    const runtime = this.spedRuntime;
    if (!runtime || generation !== this.generation) {
      return;
    }
    if (runtime.fallbackStarted || runtime.session.state !== "fallback") {
      return;
    }
    const pair = runtime.lastPath ?? this.findPairByAddr(protocol, addr);
    if (!pair || !isAuthenticatedHandshakePair(pair)) {
      return;
    }
    if (runtime.lastPath && !sameCandidatePair(runtime.lastPath, pair)) {
      return;
    }
    runtime.pinHandshakePath(pair);
    const packets = runtime.beginFallback();
    const sendDirect = await runtime.hooks.onFallbackFlight(packets);
    if (sendDirect === false) {
      return;
    }
    for (const packet of packets) {
      await this.sendHandshakeOnAuthenticatedPair(pair, packet, generation);
    }
  }

  /**
   * UDP prflx with a pending C070-less Binding: lock unsupported once
   * trickle proves host/srflx, or end-of-candidates / nomination leaves a
   * lasting prflx. Nomination is enough: RFC 8838 allows ICE to complete
   * before end-of-candidates, and a nominated pair must not gain new
   * trickle candidates.
   * @returns the pair that locked unsupported, if any.
   */
  private settleSpedUnconfirmed(
    pair?: CandidatePair,
  ): CandidatePair | undefined {
    const runtime = this.spedRuntime;
    if (!runtime || runtime.session.peerSupport !== "unknown") {
      return undefined;
    }
    const pairs = pair ? [pair] : this.checkList;
    let locked: CandidatePair | undefined;
    for (const candidate of pairs) {
      if (
        runtime.settleUnconfirmedPair(candidate, {
          endOfCandidates: this.remoteCandidatesEnd,
          authenticated: isAuthenticatedHandshakePair(candidate),
          nominated: candidate.nominated || this.nominated === candidate,
        })
      ) {
        locked = candidate;
      }
    }
    return locked;
  }

  /**
   * Send the original L1 snapshot on the pair that locked fallback.
   * Prefer `preferredPair` so nomination settlement cannot race
   * `this.nominated` and land on an earlier authenticated checklist entry.
   */
  private async flushSpedUnconfirmedFallback(preferredPair?: CandidatePair) {
    const runtime = this.spedRuntime;
    if (!runtime || runtime.session.state !== "fallback") {
      return;
    }
    const pair =
      preferredPair ??
      this.nominated ??
      this.checkList.find((candidate) =>
        isAuthenticatedHandshakePair(candidate),
      );
    if (!pair) {
      return;
    }
    await this.maybeSendSpedFallback(
      pair.protocol,
      pair.remoteAddr,
      this.generation,
    );
  }

  /**
   * Only the remote side restarted (new remote credentials in an answer to an
   * offer that kept the local ones): the remote generation, its checks and
   * the selected pair start over; local credentials and candidates stay.
   */
  restartRemote() {
    this.retainSelectedPairs();
    this.remoteGeneration++;
    this.retireRemoteUsername();
    this.remoteUsername = "";
    this.remotePassword = "";
    this._remoteCandidates = [];
    this.remoteCandidatesEnd = false;
    this.remoteCandidatesEndRequested = false;
    this.remoteResolutions.clear();
    this.checksBegun = false;
    this.state = "new";
    this.nominated = undefined;
    this.liteNominating = false;
    this.nomination.reset();
    this.selection.abort();
    this.nominationHint = undefined;
    this.cancelChecks();
    this.checkList = [];
    this.reopenCheckList();
    this.earlyChecks = [];
    this.earlyChecksDone = false;
    this.endedStagedChecks = undefined;
    this.carriedChecks = [];
    this.consent.stop();
    this.provisionalChecklist.reset();
  }

  /**
   * Stop the checks and nominations in flight for the checklist a restart
   * replaces (or close ends), and start a signal for the next generation.
   */
  private cancelChecks() {
    this.remoteChecks.abort("restarted");
    this.remoteChecks = new AbortController();
    for (const pair of this.checkList) pair.handle?.resolve?.();
    this.selection.clearRetries();
    this.failover.reset();
    this.switching.stop();
    this.clearRelayProbes();
    this.clearConsentExpiredGrace();
  }

  /** A restart: nothing of the next generation's checklist is settled yet. */
  private reopenCheckList() {
    this.checkListDone = false;
    this.checkListEnd = new AbortController();
    this.exhaustedEpoch = undefined;
    this.checkListState = new PQueue<number>();
  }

  /**
   * The live checklist is settled with `result`. connect() goes on in a
   * later microtask, after the caller's synchronous work.
   */
  private endCheckList(
    result: typeof ICE_COMPLETED | typeof ICE_NOMINATION_ABANDONED,
  ) {
    this.checkListState.put(new Promise((r) => r(result)));
    this.checkListDone = true;
    this.checkListEnd.abort();
  }

  /** Accept provisional checks without changing the selected current pair. */
  stageLocalCredentials(
    usernameFragment: string,
    password: string,
    gatherOptions?: Partial<IceOptions>,
  ) {
    this.userHistory[usernameFragment] = password;
    // A new offer replaces whatever an earlier restart left to commit.
    this.endedStagedChecks = undefined;
    this.provisionalChecklist.stage(usernameFragment, password, gatherOptions);
  }

  discardStagedLocalCredentials(usernameFragment: string) {
    if (this.provisional?.localUsername === usernameFragment) {
      this.provisionalChecklist.endKeepingChecks();
    }
    if (usernameFragment !== this.localUsername) {
      delete this.userHistory[usernameFragment];
    }
  }

  /** Remote credentials of the provisional generation (pranswer). */
  setProvisionalRemoteParams({
    usernameFragment,
    password,
  }: {
    usernameFragment: string;
    password: string;
  }) {
    this.provisionalChecklist.setRemoteParams({ usernameFragment, password });
  }

  async addProvisionalRemoteCandidate(remoteCandidate: Candidate | undefined) {
    await this.provisionalChecklist.addRemoteCandidate(remoteCandidate);
  }

  /** Start checks for the provisional generation; the selected pair is kept. */
  startProvisionalChecks() {
    this.provisionalChecklist.start();
  }

  get provisionalNominated() {
    return this.provisionalChecklist.nominated;
  }

  /** Called after restart, before re-gathering the chosen generation. */
  commitLocalCredentials(usernameFragment: string, password: string) {
    // Only the checks addressed to the committed ufrag carry over; a staged
    // generation a replacement offer or a rollback dropped never reaches here.
    const ended = this.endedStagedChecks;
    this.endedStagedChecks = undefined;
    if (ended?.localUsername === usernameFragment && !this.earlyChecksDone) {
      this.carriedChecks = ended.checks;
    }
    // The credentials restart() generated were never signalled: these replace them.
    if (this.localUsername !== usernameFragment) {
      delete this.userHistory[this.localUsername];
    }
    this.localUsername = usernameFragment;
    this.localPassword = password;
    this.userHistory[usernameFragment] = password;
    for (const protocol of this.protocols) {
      if (protocol.localCandidate) {
        protocol.localCandidate.ufrag = usernameFragment;
      }
    }
  }

  /**
   * Drop the remote candidates (and their pairs) that name a ufrag other than
   * `usernameFragment`: they belong to another remote generation and cannot
   * pass checks with its credentials. Candidates without a ufrag stay.
   */
  dropOtherRemoteGenerations(usernameFragment: string) {
    const stale = (candidate: Candidate) =>
      !!candidate.ufrag && candidate.ufrag !== usernameFragment;
    this._remoteCandidates = this._remoteCandidates.filter(
      (candidate) => !stale(candidate),
    );
    for (const pair of this.checkList) {
      if (stale(pair.remoteCandidate)) pair.handle?.resolve?.();
    }
    this.checkList = this.checkList.filter(
      (pair) => !stale(pair.remoteCandidate),
    );
    this.nomination.evaluate();
  }

  resetNominatedPair() {
    log("resetNominatedPair");
    this.nominated = undefined;
    this.liteNominating = false;
    this.nomination.reset();
    this.selection.abort();
    this.nominationHint = undefined;
    this.failover.reset();
    this.switching.stop();
    this.clearConsentExpiredGrace();
    // Drop old pair's consent timers/transactions; restarted when a new pair is nominated.
    this.consent.stop();
  }

  get remoteIce2() {
    return this.remoteIceOptions.includes("ice2");
  }

  setRemoteIceOptions(options: string[]) {
    log("setRemoteIceOptions", options);
    this.remoteIceOptions = [...options];
    this.remoteRenomination = options.includes("renomination");
  }

  setRemoteParams({
    iceLite,
    usernameFragment,
    password,
  }: {
    iceLite: boolean;
    usernameFragment: string;
    password: string;
  }) {
    // The password stays out of the log.
    log("setRemoteParams", { iceLite, usernameFragment });
    this.remoteIsLite = iceLite;
    if (usernameFragment !== this.remoteUsername) this.retireRemoteUsername();
    this.retiredRemoteUsernames = this.retiredRemoteUsernames.filter(
      (retired) => retired !== usernameFragment,
    );
    this.remoteUsername = usernameFragment;
    this.remotePassword = password;
    this.spedRuntime?.syncPathMtuFromConnection(this);
  }

  private retireRemoteUsername() {
    if (!this.remoteUsername) return;
    this.retiredRemoteUsernames = [
      ...this.retiredRemoteUsernames.filter((u) => u !== this.remoteUsername),
      this.remoteUsername,
    ].slice(-RETIRED_REMOTE_USERNAMES_MAX);
  }

  /** A check sent by a remote generation that was replaced. */
  private isRetiredRemoteCheck(message: Message) {
    const txUsername = message.getAttributeValue("USERNAME");
    if (typeof txUsername !== "string") return false;
    const sender = decodeTxUsername(txUsername).localUsername;
    return (
      sender !== this.remoteUsername &&
      this.retiredRemoteUsernames.includes(sender)
    );
  }

  // 4.1.1 Gathering Candidates
  /**
   * Gather the local candidates of the current generation.
   *
   * After an ICE restart everything the kept sockets already advertised is
   * advertised again synchronously, before this method first awaits: the host
   * candidates and the server-reflexive address each kept socket had. Only
   * work that needs a server follows (a fresh STUN query, a new TURN
   * allocation), so a caller may let it finish in the background.
   */
  async gatherCandidates() {
    const generation = this.generation;
    if (!this.localCandidatesStart) {
      this.localCandidatesStart = true;
      try {
        await this.gatherGeneration(generation);
      } catch (error) {
        // テスト: interface-enumeration.test.ts「an unexpected exception reports gathering-failed, ends the generation and rejects」「a second gatherCandidates() reports nothing more and the generation stays ended」
        log("gatherCandidates failed", error);
        this.emitGatheringError(
          generation,
          IceGatheringErrorReason.gatheringFailed,
          `gathering failed: ${errorMessage(error)}`,
          error,
        );
        if (this.isGathering(generation) && !this.localCandidatesEnd) {
          this.endLocalCandidates(generation);
        }
        throw error;
      }
    }
    // Gathering never moves the connection state: only the checks' outcome
    // does, so it becomes "connected" only with a selected pair. The end of
    // gathering is `localCandidatesEnd` (`waitForLocalCandidatesEnd()`).
  }

  /** @see packages/ice/tests/ice/interface-enumeration.test.ts「an unexpected exception reports gathering-failed, ends the generation and rejects」 */
  private async gatherGeneration(generation: number) {
    // An ICE restart allocates TURN afresh, which is how a restart recovers
    // from an allocation that died: the previous one leaves the generation.
    const previousTurn = this.protocols.filter(
      (protocol) => protocol.localCandidate?.type === "relay",
    );
    // The generation keeps only the sockets a fresh gathering with the
    // current options would open: a relay-only policy or useTcp turned off
    // since the previous generation closes the kept host (UDP / TCP)
    // sockets, so they are neither advertised, paired nor reachable.
    const excluded = this.protocols.filter(
      (protocol) =>
        !previousTurn.includes(protocol) &&
        !!protocol.localCandidate &&
        !isCandidateAllowedByGatherOptions(
          protocol.localCandidate,
          this.options,
        ),
    );
    this.protocols = this.protocols.filter(
      (protocol) =>
        !previousTurn.includes(protocol) && !excluded.includes(protocol),
    );
    void Promise.allSettled(excluded.map((protocol) => protocol.close()));
    for (const protocol of previousTurn) void this.releaseTurn(protocol);

    // ICE restart keeps transport protocols; re-advertise their host candidates
    // with the new generation / ufrag before gathering additional addresses.
    for (const [family, wildcard] of this.gatherer.wildcardProtocols) {
      if (!this.protocols.includes(wildcard)) {
        // Closed with the excluded sockets, or still opening for the
        // replaced generation: a fresh one is opened if needed.
        this.gatherer.wildcardProtocols.delete(family);
      }
    }
    for (const protocol of this.protocols) {
      if (protocol.localCandidate) {
        protocol.localCandidate.generation = this.generation;
        protocol.localCandidate.ufrag = this.localUsername;
        // A wildcard socket's local candidate is one of its
        // server-reflexive candidates, re-advertised below.
        if (!this.gatherer.isWildcardProtocol(protocol)) {
          this.appendLocalCandidate(protocol.localCandidate);
        }
        for (const reflexive of this.gatherer.reflexiveBySocket.get(protocol) ??
          []) {
          this.appendLocalCandidate(this.withGeneration(reflexive));
        }
      }
    }

    // テスト: interface-enumeration.test.ts「without servers or explicit addresses: ends with interface-enumeration-failed then no-candidates」「an explicit interfaceAddresses.udp4 still gives its host candidate」「additionalHostAddresses are gathered on a wildcard socket」「a STUN server still gives a server-reflexive candidate」「a TURN server still gives a relay candidate」
    const enumeration = readNetworkInterfaces();
    if (enumeration.error !== undefined) {
      log("network interface enumeration failed", enumeration.error);
      this.emitGatheringError(
        generation,
        IceGatheringErrorReason.interfaceEnumerationFailed,
        `network interface enumeration failed: ${errorMessage(enumeration.error)}`,
        enumeration.error,
      );
    }

    // A family bound to an explicit interface address gathers only that
    // address, so the advertised host candidate is the socket's address.
    const address = resolveHostAddresses({
      enumerated: getHostInterfaceAddresses(
        this.options.useIpv4,
        this.options.useIpv6,
        {
          useLinkLocalAddress: this.options.useLinkLocalAddress,
        },
        enumeration.interfaces,
      ),
      assigned: getAssignedInterfaceAddresses(enumeration.interfaces),
      interfaceAddresses: this.options.interfaceAddresses,
      additionalHostAddresses: this.options.additionalHostAddresses,
      useIpv4: this.options.useIpv4,
      useIpv6: this.options.useIpv6,
      log,
    });

    // The default-route address of each family: the source address of the
    // route to the configured STUN / TURN servers (none without one: no
    // other address is probed). Its host candidate gets the highest local preference, and its
    // socket is a representative of the family's server-reflexive queries.
    // Probed while the sockets bind: no server work waits for it.
    // relay-only gathers no host / server-reflexive candidate: only the TURN
    // servers it talks to are probed, so a STUN host (the built-in default
    // included) is never resolved (#902). `this.stunServers` stays as is, so
    // a later restart back to "all" probes it again.
    const routeProbeHosts = [
      ...(isRelayOnlyGathering(this.options)
        ? []
        : this.stunServers.map(([host]) => host)),
      ...this.turnServers.map(({ address: [host] }) => host),
    ];
    const defaultRoutes = this.untilSettledOrClosed(
      getDefaultRouteAddresses(
        this.options.useIpv4,
        this.options.useIpv6,
        routeProbeHosts,
      ),
      [] as string[],
    );

    const { primary, background } = this.gatherer.candidatePromises(
      address,
      this.options.stunGatherTimeout,
      generation,
      defaultRoutes,
    );
    // close() ends the gathering at once: the continuations above close
    // whatever a server query still opens for a closed agent.
    await this.untilSettledOrClosed(Promise.allSettled(primary), undefined);

    // A later ICE restart (or close) owns the agent now: this gathering
    // neither completes that generation nor touches its state.
    if (!this.isGathering(generation)) return;
    const pending = background.filter(({ settled }) => !settled);
    if (pending.length === 0) {
      this.endLocalCandidates(generation);
    } else {
      // The other host sockets' server-reflexive candidates trickle in;
      // end-of-candidates follows the last of them.
      this.localCandidatesEndPromise = this.untilSettledOrClosed(
        Promise.allSettled(pending.map(({ query }) => query)),
        undefined,
      ).then(() => {
        if (!this.isGathering(generation)) return;
        this.endLocalCandidates(generation);
      });
    }
  }

  /**
   * @see tests/ice/interface-enumeration.test.ts "without servers or explicit addresses: ends with interface-enumeration-failed then no-candidates"
   * @see tests/ice/check-list-before-candidates-end.test.ts "connect() rejects when the gathering ends without a relay after every pair failed while it ran"
   */
  private endLocalCandidates(generation: number) {
    if (this.localCandidates.length === 0) {
      this.emitGatheringError(
        generation,
        IceGatheringErrorReason.noCandidates,
        "gathering ended without any local candidate",
      );
    }
    // テスト: interface-enumeration.test.ts「restarting from the no-candidates listener」
    if (!this.isGathering(generation)) return;
    this.localCandidatesEnd = true;
    this.wakeIncomingCheckWaits();
    if (this.checksBegun) this.concludeCheckListIfExhausted();
  }

  /** @see packages/ice/tests/ice/interface-enumeration.test.ts「nothing is reported after close」 */
  private emitGatheringError(
    generation: number,
    reason: IceGatheringErrorReason,
    errorText: string,
    cause?: unknown,
  ) {
    if (!this.isGathering(generation) || this.closing.signal.aborted) return;
    const info: IceGatheringErrorInfo = {
      reason,
      errorText,
      ...(cause !== undefined ? { cause } : {}),
      generation,
    };
    log("ice gathering error", { reason, errorText });
    // テスト: interface-enumeration.test.ts「a listener that throws does not stop」
    this.onGatheringError.execute(info);
  }

  /**
   * Wait for `work` or close(), whichever comes first. Unlike racing a
   * promise that stays pending for the agent's lifetime, the close listener
   * goes away with this wait, so a settled gathering (and the candidates its
   * result holds) is not kept alive by every later restart.
   */
  private untilSettledOrClosed<T>(
    work: Promise<T>,
    closedValue: T,
  ): Promise<T> {
    const signal = this.closing.signal;
    if (signal.aborted) return Promise.resolve(closedValue);
    return new Promise<T>((resolve) => {
      let settled = false;
      const done = (value: T) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onClose);
        resolve(value);
      };
      const onClose = () => done(closedValue);
      signal.addEventListener("abort", onClose, { once: true });
      work.then(
        (value) => done(value),
        () => done(closedValue),
      );
    });
  }

  /**
   * Resolves when the current generation's gathering has ended
   * (`localCandidatesEnd`): {@link Connection.gatherCandidates} returns once
   * the host sockets, the TURN allocations and the representative socket's
   * server-reflexive query are done, while the other host sockets' queries
   * continue and trickle through `onIceCandidate`. Also resolves when the
   * agent closes or restarts (the generation ends without its end).
   */
  async waitForLocalCandidatesEnd() {
    const end = this.localCandidatesEndPromise;
    if (end) await this.untilReplacedOrSettled(end);
  }

  private untilReplacedOrSettled(work: Promise<unknown>): Promise<void> {
    let release!: () => void;
    const replaced = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.generationWaitReleases.add(release);
    return this.untilSettledOrClosed(Promise.race([work, replaced]), undefined)
      .then(() => {})
      .finally(() => this.generationWaitReleases.delete(release));
  }

  private releaseGenerationWaits() {
    const releases = [...this.generationWaitReleases];
    this.generationWaitReleases.clear();
    for (const release of releases) release();
  }

  /**
   * Whether gathering started for `generation` still belongs to the agent:
   * no ICE restart replaced the generation and the agent is not closed.
   */
  private isGathering(generation: number) {
    return this.generation === generation && this.state !== "closed";
  }

  /** A copy of `candidate` labelled with the current generation and ufrag. */
  private withGeneration(candidate: Candidate) {
    return new Candidate(
      candidate.foundation,
      candidate.component,
      candidate.transport,
      candidate.priority,
      candidate.host,
      candidate.port,
      candidate.type,
      candidate.relatedAddress,
      candidate.relatedPort,
      candidate.tcptype,
      this.generation,
      this.localUsername,
    );
  }

  /** Whether gathering contacts a STUN or TURN server (more than re-advertising sockets). */
  get gathersFromServers() {
    return this.stunServers.length > 0 || this.turnServers.length > 0;
  }

  private appendLocalCandidate(candidate: Candidate) {
    this.localCandidates.push(candidate);
    this.onIceCandidate.execute(candidate);
  }

  /**
   * Report a failed STUN query / TURN allocation of the gathering whose
   * `stale` is given (see onIceCandidateError). A failure that is not
   * reported (cancelled), belongs to a replaced generation or arrives after
   * close is dropped. A listener that throws does not stop the gathering.
   */
  private emitCandidateError(
    stale: () => boolean,
    generation: number,
    server: IceServerRef,
    failure: { errorCode: number; errorText: string } | undefined,
    local?: { address: string; port: number },
  ) {
    if (!failure || stale() || this.closing.signal.aborted) return;
    const info: IceCandidateErrorInfo = {
      server,
      ...(local ? { address: local.address, port: local.port } : {}),
      errorCode: failure.errorCode,
      errorText: failure.errorText,
      generation,
    };
    log("ice candidate error", {
      server: { ...server, urls: undefined },
      errorCode: info.errorCode,
      errorText: info.errorText,
    });
    try {
      this.onIceCandidateError.execute(info);
    } catch (error) {
      log("onIceCandidateError listener threw", error);
    }
  }

  /** Report that `server` answered the gathering whose `stale` is given. */
  private emitServerReached(
    stale: () => boolean,
    generation: number,
    server: IceServerRef,
  ) {
    if (stale() || this.closing.signal.aborted) return;
    try {
      this.onIceServerReached.execute({ server, generation });
    } catch (error) {
      log("onIceServerReached listener threw", error);
    }
  }

  private ensureProtocol(protocol: Protocol) {
    protocol.onRequestReceived.subscribe((msg, addr, data) => {
      // Asynchronous (SPED awaits the DTLS inject before answering): a
      // failure, e.g. thrown by a filterStunResponse callback, is logged as
      // it was when the request was handled synchronously, never left as an
      // unhandled rejection.
      this.handleBindingRequest(protocol, msg, addr, data).catch((error) => {
        log("handleBindingRequest", error);
      });
    });
    protocol.onDataReceived.subscribe((data, addr) => {
      try {
        // The source-aware datagram event has internal subscribers only
        // (SPED, the WebRTC DTLS transport): without one, a datagram (RTP /
        // SRTP included) skips the pair lookup. The authenticated path it
        // tracks (restart retention) is read only through this event.
        if (this.internalDatagramEvent) {
          const pair = this.resolveDatagramPair(protocol, addr);
          const authenticated =
            addr !== undefined &&
            pair !== undefined &&
            isAuthenticatedHandshakePair(pair);
          if (authenticated) {
            this.lastDataPair = pair;
            if (this.previousSelectedPairs.length > 0) {
              this.previousSelectedPairs.length = 0;
            }
          }
          this.internalDatagramEvent.execute1({
            bytes: data,
            // Never copy pair.remoteAddr into source: a missing addr must not
            // look like an authenticated 5-tuple match.
            source: addr ?? ["0.0.0.0", 0],
            protocol,
            pair,
            generation: this.generation,
            authenticated,
            // A new-generation pair for the same 5-tuple may already exist
            // (WAITING/IN_PROGRESS) before it is authenticated; that must not
            // hide the retained previous selected path.
            fromPreviousSelectedPair:
              !authenticated && this.isPreviousSelectedPair(protocol, addr),
          });
        }

        // Update statistics for the nominated pair
        const activePair = this.nominated;
        if (activePair && activePair.protocol === protocol) {
          activePair.packetsReceived++;
          activePair.bytesReceived += data.length;
        }
        if (addr && this.failoverEnabled()) {
          this.failoverDataReceived(protocol, addr);
        }
        if (!this.iceControlling && addr) {
          this.selection.controlledDataReceived(protocol, addr);
        }

        this.onData.execute1(data);
      } catch (error) {
        log("dataReceived", error);
      }
    });
    protocol.onConnectionClosed?.subscribe((remoteAddr) => {
      this.handleConnectionClosed(protocol, remoteAddr);
    });
    protocol.onPathBroken?.subscribe((remoteAddr, error) => {
      this.failoverPathBroken(protocol, remoteAddr, error);
    });
  }

  private async handleBindingRequest(
    protocol: Protocol,
    msg: Message,
    addr: Address,
    data: Buffer,
  ) {
    // Every incoming check is authenticated before it can answer, switch the
    // role, reach the application filter, add a peer-reflexive candidate or
    // a pair, or be queued (RFC 8445 §7.3, RFC 8489 §9.1.3). A request that
    // fails is dropped silently instead of answered with 400 / 401: the
    // agent's ports are reachable by anyone, and an unsigned error response
    // to a forged source would turn the agent into a reflector. This is the
    // handling the SPED path already had.
    if (msg.messageMethod !== methods.BINDING) {
      log("drop non-Binding STUN request", msg.messageMethod);
      return;
    }

    const spedBoundary = isConnectionSpedEnabled(this);
    const localPassword = this.bindingRequestPassword(msg);
    if (localPassword === undefined) {
      log("drop Binding Request with an unknown USERNAME");
      return;
    }
    const verified = parseMessage(data, this.stunKeys.get(localPassword));
    if (!verified) {
      log("drop unauthenticated Binding Request");
      return;
    }
    const { remoteUsername: localUsername } = decodeTxUsername(
      verified.getAttributeValue("USERNAME"),
    );

    const isCurrentGeneration = localUsername === this.localUsername;

    if (!isCurrentGeneration) {
      const provisional = this.provisional;
      const isProvisional =
        !!provisional && localUsername === provisional.localUsername;
      if (
        isProvisional &&
        provisional &&
        !this.provisionalChecklist.allows(provisional, protocol)
      ) {
        return;
      }
      if (
        (isProvisional || !spedBoundary) &&
        this.resolveRoleConflict(
          verified,
          addr,
          protocol,
          localPassword,
          this.iceControlling,
        )
      ) {
        return;
      }
      // The application filter applies to every generation's check, as for
      // the current generation (options.filterStunResponse).
      if (
        this.options.filterStunResponse &&
        !this.options.filterStunResponse(verified, addr, protocol)
      ) {
        return;
      }
      const response = new Message(
        methods.BINDING,
        classes.RESPONSE,
        verified.transactionId,
      );
      response
        .setAttribute("XOR-MAPPED-ADDRESS", addr)
        .addIntegrity(
          this.stunKeys.get(localPassword),
          this.spedRuntime?.session.embedding
            ? "sha1"
            : responseIntegrityMode(verified),
        )
        .addFingerprint();
      protocol.sendStun(response, addr).catch((e) => {
        log("sendStun error", e);
      });
      if (provisional && isProvisional) {
        this.provisionalChecklist.checkIncoming(
          provisional,
          verified,
          addr,
          protocol,
        );
      } else if (!spedBoundary) {
        // Without SPED an older generation's check is handled as before.
        this.queueOrCheckIncoming(verified, addr, protocol);
      }
      return;
    }

    const { iceControlling } = this;
    await this.handleCurrentGenerationBinding(
      protocol,
      verified,
      addr,
      localPassword,
      iceControlling,
      spedBoundary,
    );
  }

  /**
   * The local password of the generation an incoming check addresses: its
   * USERNAME must be `localUfrag:remoteUfrag` (RFC 8445 §7.2.2) whose local
   * ufrag is the current generation's, a staged (provisional) one, or the
   * generation a restart replaced. Anything else, a USERNAME without ":"
   * included, is undefined and the request is dropped.
   */
  private bindingRequestPassword(msg: Message): string | undefined {
    const txUsername = msg.getAttributeValue("USERNAME");
    if (typeof txUsername !== "string" || !txUsername.includes(":")) {
      return undefined;
    }
    const { remoteUsername: localUsername } = decodeTxUsername(txUsername);
    if (!localUsername) return undefined;
    if (localUsername === this.localUsername) return this.localPassword;
    return Object.hasOwn(this.userHistory, localUsername)
      ? this.userHistory[localUsername]
      : undefined;
  }

  /** Queue a check until connect() while the checklist is empty, else handle it. */
  private queueOrCheckIncoming(
    message: Message,
    addr: Address,
    protocol: Protocol,
  ) {
    if (this.checkList.length === 0 && !this.earlyChecksDone) {
      this.earlyChecks.push([message, addr, protocol]);
    } else {
      this.checkIncoming(message, addr, protocol);
    }
  }

  /**
   * @returns true when the request is fully handled (an error response was
   * sent, or the role switched and the peer retries).
   */
  private resolveRoleConflict(
    verified: Message,
    addr: Address,
    protocol: Protocol,
    localPassword: string,
    iceControlling: boolean,
  ): boolean {
    // 7.2.1.1.  Detecting and Repairing Role Conflicts
    if (iceControlling && verified.attributesKeys.includes("ICE-CONTROLLING")) {
      if (this.tieBreaker >= verified.getAttributeValue("ICE-CONTROLLING")) {
        this.respondError(
          verified,
          addr,
          protocol,
          [487, "Role Conflict"],
          localPassword,
        );
        return true;
      } else {
        this.switchRole(false);
      }
    } else if (
      !iceControlling &&
      verified.attributesKeys.includes("ICE-CONTROLLED")
    ) {
      if (
        this.iceLite ||
        this.tieBreaker < verified.getAttributeValue("ICE-CONTROLLED")
      ) {
        this.respondError(
          verified,
          addr,
          protocol,
          [487, "Role Conflict"],
          localPassword,
        );
        return true;
      } else {
        this.switchRole(true);
        return true;
      }
    }

    return false;
  }

  private async handleCurrentGenerationBinding(
    protocol: Protocol,
    verified: Message,
    addr: Address,
    localPassword: string,
    iceControlling: boolean,
    spedBoundary: boolean,
  ) {
    if (
      this.resolveRoleConflict(
        verified,
        addr,
        protocol,
        localPassword,
        iceControlling,
      )
    ) {
      return;
    }

    if (
      this.options.filterStunResponse &&
      !this.options.filterStunResponse(verified, addr, protocol)
    ) {
      return;
    }

    // A late check of the peer's replaced generation keeps its old path's
    // consent (RFC 8445 §9) but must not add a peer-reflexive candidate or a
    // pair to the new generation.
    if (this.isRetiredRemoteCheck(verified)) {
      const response = new Message(
        methods.BINDING,
        classes.RESPONSE,
        verified.transactionId,
      );
      response
        .setAttribute("XOR-MAPPED-ADDRESS", addr)
        .addMessageIntegrity(this.stunKeys.get(localPassword))
        .addFingerprint();
      protocol.sendStun(response, addr).catch((e) => {
        log("sendStun error", e);
      });
      return;
    }

    const generation = this.generation;
    // SPED needs the pair (and its prflx candidate) before the response so
    // the response can carry DTLS, and holds every check until connect().
    // Without SPED a check is queued only while the checklist is still empty
    // and the pair is formed by checkIncoming() after the response.
    const deferIncoming = spedBoundary
      ? !this.earlyChecksDone
      : this.checkList.length === 0 && !this.earlyChecksDone;
    let pair = this.findPairByAddr(protocol, addr);
    if (!pair && spedBoundary) {
      pair = this.ensureIncomingPair(verified, addr, protocol);
    }

    const txHex = verified.transactionIdHex;
    const replayCached = async (bytes: Buffer) => {
      if (
        this.spedRuntime &&
        pair &&
        this.spedRuntime.isLiveGeneration(generation)
      ) {
        await this.spedRuntime.handleAuthenticatedStun(
          verified,
          addr,
          generation,
          pair,
        );
      }
      const replay = new Message(
        methods.BINDING,
        classes.RESPONSE,
        verified.transactionId,
      ).fixBytes(bytes);
      protocol.sendStun(replay, addr).catch((e) => {
        log("sendStun error", e);
      });
      if (deferIncoming) {
        this.earlyChecks.push([verified, addr, protocol]);
      } else {
        this.checkIncoming(verified, addr, protocol);
      }
      if (this.spedRuntime && generation === this.generation) {
        this.settleSpedUnconfirmed(pair);
        await this.maybeSendSpedFallback(protocol, addr, generation);
      }
    };

    // The Binding Response replay cache is SPED state: without SPED a
    // request is answered as before, keeping nothing per transaction.
    if (spedBoundary) {
      const cachedResponse = this.cachedSpedBindingResponse(txHex);
      if (cachedResponse) {
        await replayCached(cachedResponse);
        return;
      }

      const inFlight = this.spedBindingCache.getInFlight(txHex);
      if (inFlight) {
        const ready = await inFlight;
        if (ready && this.generation === generation) {
          await replayCached(ready);
        }
        return;
      }
    }

    const finish = spedBoundary
      ? this.spedBindingCache.begin(txHex).finish
      : () => {};
    let result: Buffer | undefined;
    try {
      if (
        this.spedRuntime &&
        pair &&
        this.spedRuntime.isLiveGeneration(generation)
      ) {
        await this.spedRuntime.handleAuthenticatedStun(
          verified,
          addr,
          generation,
          pair,
        );
        if (generation !== this.generation) {
          return;
        }
        const raced = this.cachedSpedBindingResponse(txHex);
        if (raced) {
          result = raced;
          await replayCached(raced);
          return;
        }
      }

      const response = new Message(
        methods.BINDING,
        classes.RESPONSE,
        verified.transactionId,
      );
      response.setAttribute("XOR-MAPPED-ADDRESS", addr);
      if (pair) {
        const decorated = this.spedRuntime
          ? this.spedRuntime.decorateOutgoing(response, pair)
          : decoratePendingSped(this, response, pair);
        if (!decorated) {
          return;
        }
      }
      response
        .addIntegrity(
          this.stunKeys.get(localPassword),
          this.spedRuntime?.session.embedding
            ? "sha1"
            : responseIntegrityMode(verified),
        )
        .addFingerprint();
      if (spedBoundary) {
        const wire = Buffer.from(response.bytes);
        this.storeSpedBindingResponse(txHex, wire);
        result = wire;
      }
      protocol.sendStun(response, addr).catch((e) => {
        log("sendStun error", e);
      });

      if (deferIncoming) {
        this.earlyChecks.push([verified, addr, protocol]);
      } else {
        this.checkIncoming(verified, addr, protocol);
      }

      if (this.spedRuntime && generation === this.generation) {
        this.settleSpedUnconfirmed(pair);
        await this.maybeSendSpedFallback(protocol, addr, generation);
      }
    } finally {
      finish(result);
    }
  }

  private shouldCacheSpedBindingResponse(): boolean {
    return this.spedRuntime?.session.embedding === true;
  }

  private cachedSpedBindingResponse(txHex: string): Buffer | undefined {
    if (!this.shouldCacheSpedBindingResponse()) {
      this.spedBindingCache.clearEntries();
      return undefined;
    }
    return this.spedBindingCache.get(txHex);
  }

  private storeSpedBindingResponse(txHex: string, bytes: Buffer): void {
    if (!this.shouldCacheSpedBindingResponse()) {
      this.spedBindingCache.clearEntries();
      return;
    }
    this.spedBindingCache.set(
      txHex,
      bytes,
      CONNECTIVITY_CHECK_REPLAY_CACHE_TTL_MS,
    );
  }

  /**
   * @internal
   * Handshake complete: drop Binding Response replay entries immediately
   * instead of waiting for the next Binding or TTL.
   */
  forgetSpedBindingResponseCache(): void {
    this.spedBindingCache.clearEntries();
  }

  /**
   * RFC 6544: the selected TCP connection is the only path for this component;
   * once it is closed no application data or consent check can reach the peer,
   * so fail the same way as a consent expiry instead of waiting for it.
   */
  private handleConnectionClosed(protocol: Protocol, remoteAddr: Address) {
    const nominated = this.nominated;
    if (
      !nominated ||
      nominated.protocol !== protocol ||
      nominated.remoteAddr[0] !== remoteAddr[0] ||
      nominated.remoteAddr[1] !== remoteAddr[1]
    ) {
      return;
    }
    if (this.state === "closed" || this.state === "failed") {
      return;
    }
    log("selected tcp connection closed", nominated.toJSON());
    this.consent.stop();
    this.setState("failed");
  }

  async connect() {
    // """
    // Perform ICE handshake.
    //
    // This coroutine returns if a candidate pair was successfully nominated
    // and raises an exception otherwise.
    // """
    log("start connect ice");
    if (!this.localCandidatesEnd) {
      if (!this.localCandidatesStart) {
        throw new Error("Local candidates gathering was not performed");
      }
    }
    if (!this.remoteUsername || !this.remotePassword) {
      throw new Error("Remote username or password is missing");
    }
    this.checksBegun = true;
    // The generation this connect() checks ends with restart(),
    // restartRemote() or close() (they abort `remoteChecks`). Every wait
    // below stops on `ended` and settles at once (connectError), and nothing
    // after it touches the state, check list or results (`checkListState`)
    // of the generation that replaced this one.
    const ended = this.remoteChecks.signal;
    const queue = this.checkListState;
    const pacing = AbortSignal.any([ended, this.checkListEnd.signal]);
    const untilEnded = this.untilEnded(ended);
    const results = this.checkListResults(queue, untilEnded);
    // テスト: tests/pbt/checkListGrace/checkListGraceProperty.test.ts "猶予の内に相手が check を始めれば接続し、猶予の後か始めなければ猶予の後に失敗する"
    const failureGraceEnds = Date.now() + this.failureGraceSeconds() * 1000;

    // # 5.7.1. Forming Candidate Pairs
    for (const c of this.remoteCandidates) {
      this.pairRemoteCandidate(c);
    }
    this.sortCheckList();

    if (!this.iceLite) {
      this.unfreezeInitial();
    }

    // The ufrag names the generation; the password stays out of the log.
    log(
      "earlyChecks",
      this.localUsername,
      this.earlyChecks.length,
      this.carriedChecks.length,
    );
    // # handle early checks
    // Checks the staged generation received before the commit come first:
    // only those from the remote ufrag the answer carried and on a socket
    // the generation still uses (an older remote generation's checks are
    // not part of this checklist).
    const carried = this.carriedChecks;
    this.carriedChecks = [];
    this.endedStagedChecks = undefined;
    for (const [message, addr, protocol] of carried) {
      const txUsername = message.getAttributeValue("USERNAME");
      if (
        typeof txUsername !== "string" ||
        decodeTxUsername(txUsername).localUsername !== this.remoteUsername
      ) {
        continue;
      }
      if (this.protocols.includes(protocol)) {
        // Replayed as an early check is, SPED included: restart() reset the
        // SPED session for this generation (probing, peer support unknown).
        this.checkIncoming(message, addr, protocol);
        this.settleSpedUnconfirmed(this.findPairByAddr(protocol, addr));
        await this.maybeSendSpedFallback(protocol, addr, this.generation);
        // A restart during the wait ended this generation: the replay must
        // not go on into (or clear the early checks of) the next one.
        if (ended.aborted) throw this.connectError();
      } else if (protocol.localCandidate?.type === "relay") {
        // The commit replaced the TURN allocation the check arrived on, so
        // it cannot be answered there; the peer's address is still learned
        // and checked from the current sockets.
        this.learnPeerReflexive(message, addr, protocol);
      }
    }
    for (const [message, addr, protocol] of this.earlyChecks) {
      if (!this.protocols.includes(protocol)) {
        // The gathering after a restart closed the socket (a replaced TURN
        // allocation) the check arrived on: no pair can be checked there.
        // As above, an address of the live remote generation is learned.
        // Test: tests/ice/turn-restart.test.ts "a nominating check of the %s generation that arrived on the replaced allocation starts no check there, and the restart connects"
        const txUsername = message.getAttributeValue("USERNAME");
        if (
          protocol.localCandidate?.type === "relay" &&
          typeof txUsername === "string" &&
          decodeTxUsername(txUsername).localUsername === this.remoteUsername
        ) {
          this.learnPeerReflexive(message, addr, protocol);
        }
        continue;
      }
      this.checkIncoming(message, addr, protocol);
      this.settleSpedUnconfirmed(this.findPairByAddr(protocol, addr));
      await this.maybeSendSpedFallback(protocol, addr, this.generation);
      // As above: the next generation keeps its own early checks and
      // `earlyChecksDone`.
      if (ended.aborted) throw this.connectError();
    }
    this.earlyChecks = [];
    this.earlyChecksDone = true;
    // Arms the wait for a preferred pair even while the checklist is empty.
    this.nomination.evaluate();

    if (this.iceLite) {
      // An ICE-lite agent sends no checks: with no pair yet, only a check
      // from the peer (or a trickled candidate) can add one, and like a full
      // agent it waits `incomingCheckTimeout` for it.
      if (
        !this.nominated &&
        this.checkList.length === 0 &&
        !(await this.waitForIncomingCheck(ended))
      ) {
        if (ended.aborted) throw this.connectError();
        if (!this.nominated) throw new Error("ICE negotiation failed");
      }
      if (ended.aborted) throw this.connectError();
      if (!this.nominated) {
        let res: number = ICE_FAILED;
        while (!this.checkListDone) {
          const read = await results.next(failureGraceEnds);
          if (ended.aborted) throw this.connectError();
          if (read === undefined) {
            if (this.checkListFailedForGood()) break;
            continue;
          }
          res = read;
          log("checkListState", res);
          if (res === ICE_COMPLETED) {
            break;
          }
          if (res === ICE_FAILED && this.checkListFailedForGood()) {
            if (Date.now() >= failureGraceEnds) break;
            results.awaitGrace();
          }
        }

        if (res !== ICE_COMPLETED && !this.nominated) {
          if (this.state !== "closed") {
            this.setState("failed");
          }
          throw new Error("ICE negotiation failed");
        }
      }

      this.setState("connected");
      return;
    }

    // # perform checks
    // 5.8.  Scheduling Checks
    scheduling: for (;;) {
      for (;;) {
        // A restart resets `remoteCandidatesEnd`, so schedulingChecks()
        // would keep returning true and checking the new generation's pairs.
        if (ended.aborted) throw this.connectError();
        if (this.state === "closed") break scheduling;
        // Settled: no further check starts here. `pacing` no longer spaces
        // them, and the checks of the pairs that outrank a selection that may
        // still be replaced go on in
        // `SelectionReplacement.checkOutrankingPairs`.
        if (this.checkListDone) break scheduling;
        if (!this.schedulingChecks()) break;
        await this.waitForNextCheckSlot(pacing);
      }
      // No pair to check (the peer offered only active TCP candidates, or
      // none this agent can reach): a check from the peer can still add a
      // peer-reflexive pair, so the empty check list does not fail at once.
      const pairAdded = await this.waitForIncomingCheck(ended);
      if (ended.aborted) throw this.connectError();
      if (!pairAdded) break;
    }
    this.schedulingStopped = true;

    // # wait for completion
    let res: number = ICE_FAILED;
    // The nomination may still wait for a pair an incoming check forms
    // (`NominationHint`), even with an empty checklist.
    while (
      (this.checkList.length > 0 || this.nomination.waiting) &&
      res === ICE_FAILED
    ) {
      const read = await results.next(failureGraceEnds);
      // Before cancelling "remaining checks": after a restart `checkList`
      // is the new generation's.
      if (ended.aborted) throw this.connectError();
      if (read === undefined) {
        // テスト: tests/ice/check-list-before-candidates-end.test.ts "a triggered check still running when the grace ends is waited for"
        if (this.checkListFailedForGood()) break;
        continue;
      }
      res = read;
      log("checkListState", res);
      // テスト: tests/ice/check-list-before-candidates-end.test.ts "connect() rejects when the peer's end-of-candidates comes after every pair failed"
      if (res === ICE_FAILED && this.checkListFailedForGood()) {
        if (Date.now() >= failureGraceEnds) break;
        results.awaitGrace();
      }
    }

    // # cancel remaining checks
    // (but those of pairs that may still replace the selection)
    const selected = this.nominated;
    const keepsChecking =
      !!selected && this.iceControlling && this.replacesSelection();
    for (const check of this.checkList) {
      if (
        keepsChecking &&
        this.replacesWith(check) &&
        this.outranks(check, selected)
      ) {
        continue;
      }
      check.handle?.resolve?.();
    }

    if (res !== ICE_COMPLETED && !this.nominated) {
      if (this.state !== "closed") {
        this.setState("failed");
      }
      throw new Error("ICE negotiation failed");
    }

    // # start consent freshness tests
    this.queryConsent();

    this.setState("connected");
  }

  /** Wait one Ta, or until `signal` aborts (the checklist settled or ended). */
  private async waitForNextCheckSlot(signal: AbortSignal) {
    try {
      await timers.setTimeout(CONNECTIVITY_CHECK_TA_MS, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  /**
   * The error connect() ends with when its generation ended: close() fails
   * it as before (`ICE negotiation failed`); a restart (local or
   * remote-only) cancels it with `IceRestartedError`, which says nothing
   * about the generation that replaced it.
   */
  private connectError() {
    if (this.closed) return new Error("ICE negotiation failed");
    log("connect of a replaced generation cancelled by an ICE restart");
    return new IceRestartedError();
  }

  /**
   * Resolves (with ICE_FAILED, which no caller acts on: each checks
   * `ended` first) once `ended` aborts, so a wait raced against it stops.
   */
  private untilEnded(ended: AbortSignal) {
    return new Promise<number>((resolve) => {
      if (ended.aborted) return resolve(ICE_FAILED);
      ended.addEventListener("abort", () => resolve(ICE_FAILED), {
        once: true,
      });
    });
  }

  /** @see tests/pbt/checkListGrace/checkListGraceProperty.test.ts "猶予の内に相手が check を始めれば接続し、猶予の後か始めなければ猶予の後に失敗する" */
  private checkListResults(queue: PQueue<number>, untilEnded: Promise<number>) {
    let pending: Promise<number> | undefined;
    let graceArmed = false;
    return {
      awaitGrace: () => {
        graceArmed = true;
      },
      next: async (graceEnds: number): Promise<number | undefined> => {
        pending ??= queue.get();
        if (!graceArmed) {
          const res = await Promise.race([pending, untilEnded]);
          pending = undefined;
          return res;
        }
        graceArmed = false;
        const timer = new AbortController();
        const graceEnded = (async () => {
          for (;;) {
            const left = graceEnds - Date.now();
            if (!(left > 0)) return undefined;
            await timers.setTimeout(Math.min(left, MAX_TIMER_MS), undefined, {
              signal: timer.signal,
            });
          }
        })().catch(() => undefined);
        try {
          const res = await Promise.race([
            pending.then((v) => ({ v })),
            untilEnded.then((v) => ({ v })),
            graceEnded,
          ]);
          if (res === undefined) return undefined;
          pending = undefined;
          return res.v;
        } finally {
          timer.abort("settled");
        }
      },
    };
  }

  /** @see tests/pbt/checkListGrace/checkListGraceProperty.test.ts "fixed: connect() rejects once the grace ends when the peer never checks" */
  private failureGraceSeconds() {
    const seconds =
      this.options.incomingCheckTimeout ?? DEFAULT_INCOMING_CHECK_TIMEOUT;
    return seconds > 0 ? seconds : 0;
  }

  /**
   * With an empty check list, wait for a pair (a check from the peer taught a
   * peer-reflexive candidate, RFC 8445 section 7.3.1.3, the only way to
   * connect to a peer whose TCP candidates are all active, RFC 6544; or a
   * trickled candidate). Resolves true when a pair was added, so that the
   * scheduling loop runs again; false when:
   * - the local gathering ended without a socket that could receive a check
   *   (at once, also when it ends during the wait: an ICE-lite agent may
   *   connect while it still gathers),
   * - `incomingCheckTimeout` ran out (a deadline fixed when the wait began;
   *   being woken does not extend it), or
   * - the generation ended (`ended`; the caller settles with connectError).
   * Every concurrent caller wakes on its own.
   */
  private async waitForIncomingCheck(ended: AbortSignal) {
    const seconds =
      this.options.incomingCheckTimeout ?? DEFAULT_INCOMING_CHECK_TIMEOUT;
    if (this.checkList.length > 0 || ended.aborted || !(seconds > 0)) {
      return false;
    }
    log("empty check list, waiting for an incoming check", seconds);
    const deadline = Date.now() + seconds * 1000;
    for (;;) {
      // Nothing local can receive a check, and gathering will not add one.
      if (this.protocols.length === 0 && this.localCandidatesEnd) return false;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const wake = new AbortController();
      this.incomingCheckWaits.add(wake);
      try {
        await timers.setTimeout(Math.min(remaining, MAX_TIMER_MS), undefined, {
          signal: AbortSignal.any([wake.signal, ended]),
        });
        if (deadline - Date.now() > 0) continue;
        return false;
      } catch {
        // Woken: a pair was added, the gathering ended, or the generation ended.
      } finally {
        this.incomingCheckWaits.delete(wake);
      }
      if (ended.aborted || this.closed) return false;
      if (this.checkList.length > 0) return true;
      // The gathering ended without a pair: check its sockets again.
    }
  }

  /** Wake every wait of connect() for an incoming check (waitForIncomingCheck). */
  private wakeIncomingCheckWaits() {
    for (const wait of this.incomingCheckWaits) wait.abort("wake");
  }

  private unfreezeInitial() {
    // # unfreeze first pair for the first component
    const [firstPair] = this.checkList;
    if (!firstPair) return;
    if (firstPair.state === CandidatePairState.FROZEN) {
      firstPair.updateState(CandidatePairState.WAITING);
    }

    // # unfreeze pairs with same component but different foundations
    const seenFoundations = new Set(firstPair.localCandidate.foundation);
    for (const pair of this.checkList) {
      if (
        pair.component === firstPair.component &&
        !seenFoundations.has(pair.localCandidate.foundation) &&
        pair.state === CandidatePairState.FROZEN
      ) {
        pair.updateState(CandidatePairState.WAITING);
        seenFoundations.add(pair.localCandidate.foundation);
      }
    }
  }

  // 5.8 Scheduling Checks
  private schedulingChecks() {
    // Ordinary Check
    {
      // # find the highest-priority pair that is in the waiting state
      const pair = this.checkList
        .filter((pair) => {
          if (
            isRelayOnlyGathering(this.options) &&
            pair.protocol.type === StunProtocol.type
          )
            return false;
          return true;
        })
        .find((pair) => pair.state === CandidatePairState.WAITING);
      if (pair) {
        pair.handle = this.checkStart(pair);
        return true;
      }
    }

    {
      // # find the highest-priority pair that is in the frozen state
      const pair = this.checkList.find(
        (pair) => pair.state === CandidatePairState.FROZEN,
      );
      if (pair) {
        pair.handle = this.checkStart(pair);
        return true;
      }
    }

    // # if we expect more candidates, keep going: remote ones until
    // end-of-candidates, local ones until this generation's gathering ends
    // (a relay candidate of an ICE restart can follow the remote ones).
    // The socket of an uncovered path may still be opening, too.
    if (
      !this.remoteCandidatesEnd ||
      !this.localCandidatesEnd ||
      this.isOpeningPath()
    ) {
      return !this.checkListDone;
    }

    return false;
  }

  /**
   * Mirror libwebrtc semi-aggressive nomination (not required by RFC 7675):
   * attach USE-CANDIDATE to consent checks of the selected pair when we are
   * controlling and the remote is ICE-lite, or we nominate semi-aggressively
   * (a peer that became controlled after a role conflict, or lost the
   * nominating response, learns the selection from them).
   */
  private shouldNominateConsentRequest(pair: CandidatePair): boolean {
    return (
      this.iceControlling &&
      this.nominated?.id === pair.id &&
      (this.remoteIsLite || this.usesSemiAggressiveNomination())
    );
  }

  /**
   * `usesRenomination`: the NOMINATION value consent checks of the selected pair
   * carry, so the peer keeps (or learns) the selection. A pair selected
   * without a renomination of this agent (the peer nominated it while this
   * agent was controlled) takes the next value.
   */
  private consentNomination(pair: CandidatePair) {
    if (!this.usesRenomination() || this.nominated?.id !== pair.id) {
      return undefined;
    }
    if (pair.nomination === 0)
      pair.nomination = this.selection.nextNominationValue();
    return pair.nomination;
  }

  /**
   * @internal
   * Return whether application data can be delivered on the selected pair.
   * This is kept separate from {@link send} so transports that buffer data
   * can distinguish an unavailable path from a successful no-op.
   */
  canSendApplicationData(): boolean {
    const activePair = this.applicationDataPair();
    if (!activePair) {
      return false;
    }
    if (this.state === "closed" || this.state === "failed") {
      return false;
    }
    // Local ICE-lite does not run consent checks; full agents need fresh consent.
    if (this.iceLite) {
      return true;
    }
    // Full ICE requires consent from a successful Binding response. A remote
    // USE-CANDIDATE only records nomination; it does not prove that this peer
    // can receive application data on the pair.
    return this.consent.fresh;
  }

  private applicationDataPair(): CandidatePair | undefined {
    if (
      this.nominated &&
      this.nominated.state === CandidatePairState.SUCCEEDED
    ) {
      return this.nominated;
    }
    return this.checkList.find(
      (pair) =>
        pair.state === CandidatePairState.SUCCEEDED &&
        isAuthenticatedHandshakePair(pair) &&
        (pair.nominated || (this.iceLite && pair.remoteNominated)),
    );
  }

  /** Start RFC 7675 consent freshness for the selected pair. */
  private queryConsent() {
    this.consent.start();
  }

  async close() {
    // """
    // Close the connection.
    // """

    this.closed = true;
    this.setState("closed");
    this.onIceCandidateError.complete();
    this.onGatheringError.complete();
    this.onIceServerReached.complete();
    this.closing.abort("closed");
    this.generationEnd.abort("closed");
    this.releaseGenerationWaits();
    this.cancelChecks();
    this.provisionalChecklist.reset();
    this.endedStagedChecks = undefined;
    this.carriedChecks = [];
    // Before the first await: a pending mDNS lookup is cancelled here, so no
    // response arriving while the protocols close adds a remote candidate.
    this.lookup?.close?.();
    this.lookup = undefined;
    this.remoteResolutions.clear();

    // # stop consent freshness tests
    this.consent.stop();

    // # stop check list
    if (this.checkList && !this.checkListDone) {
      this.checkListState.put(
        new Promise((r) => {
          r(ICE_FAILED);
        }),
      );
    }

    this.nominated = undefined;
    this.lastDataPair = undefined;
    this.previousSelectedPairs = [];
    this.liteNominating = false;
    this.nomination.reset();
    this.selection.abort();
    this.nominationHint = undefined;
    const pendingWildcards = [
      ...this.gatherer.wildcardProtocols.values(),
    ].filter((protocol) => !this.protocols.includes(protocol));
    this.gatherer.wildcardProtocols.clear();
    // One protocol that fails to close does not keep the others open, and
    // close() itself does not reject.
    // They close in parallel: a TURN server that does not answer delays its
    // own protocol only (TurnProtocol.close()).
    await Promise.all(
      [...this.protocols, ...pendingWildcards].map((protocol) =>
        this.closeProtocol(protocol),
      ),
    );
    // Allocations an earlier generation left are still being deleted.
    while (this.releasingTurn.size > 0) await this.turnReleased();

    this.protocols = [];
    this.localCandidates = [];

    this.spedBindingCache.clear();
    this.spedRuntime?.abort();
    this.spedRuntime = undefined;
    this.stunKeys.clear();
  }

  /** Close `protocol`; a failure is logged and does not reject. */
  private async closeProtocol(protocol: Protocol) {
    try {
      await protocol.close?.();
    } catch (error) {
      log("failed to close protocol", protocol.type, error);
    }
  }

  /**
   * Close a TURN allocation that left (or never joined) the generation.
   * `close()` and a relay gathering that needs its port wait for it.
   */
  private releaseTurn(protocol: Protocol): Promise<void> {
    const release = this.closeProtocol(protocol).finally(() => {
      this.releasingTurn.delete(release);
    });
    this.releasingTurn.add(release);
    return release;
  }

  /** Resolves when the TURN allocations being released now are closed. */
  private async turnReleased() {
    await Promise.all(this.releasingTurn);
  }

  private setState(state: IceState) {
    this.state = state;
    this.stateChanged.execute(state);
    if (state === "failed" || state === "closed") {
      this.spedRuntime?.abort();
    }
  }

  /**
   * Known constraint (as in develop): candidates are not deduplicated. A
   * description applied again in the same generation (BUNDLE split and
   * merge after an ICE restart) adds its candidates and pairs a second time,
   * until the next restart. Deduplicating here alone breaks the pairs a
   * provisional generation dropped and the repeated add rebuilds; a fix needs
   * the pairing and provisional lifecycle together.
   */
  async addRemoteCandidate(remoteCandidate: Candidate | undefined) {
    // """
    // Add a remote candidate or signal end-of-candidates.

    // To signal end-of-candidates, pass `None`.

    // :param remote_candidate: A :class:`Candidate` instance or `None`.
    // """

    // A closed agent takes no candidate (and opens no mDNS socket).
    if (this.closed) return;

    if (!remoteCandidate) {
      if (this.remoteCandidatesEnd || this.remoteCandidatesEndRequested) {
        return;
      }
      // Candidates that arrived before end-of-candidates finish first.
      this.remoteCandidatesEndRequested = true;
      if (this.remoteResolutions.size > 0) {
        const generation = this.remoteGeneration;
        await Promise.allSettled([...this.remoteResolutions]);
        if (this.remoteGeneration !== generation || this.closed) return;
      }
      this.remoteCandidatesEnd = true;
      this.nomination.evaluate();
      // テスト: tests/ice/check-list-before-candidates-end.test.ts "connect() rejects when the peer's end-of-candidates comes after every pair failed"
      if (this.checksBegun) this.concludeCheckListIfExhausted();
      const settled = this.settleSpedUnconfirmed();
      await this.flushSpedUnconfirmedFallback(settled);
      return;
    }

    // RFC 8838: a completed generation takes no further candidates.
    if (this.remoteCandidatesEnd || this.remoteCandidatesEndRequested) {
      return;
    }

    if (remoteCandidate.host.includes(".local")) {
      const generation = this.remoteGeneration;
      try {
        if (!this.lookup) {
          this.lookup = new MdnsLookup();
        }
        const resolution = this.lookup.lookup(remoteCandidate.host);
        this.remoteResolutions.add(resolution);
        try {
          remoteCandidate.host = await resolution;
        } finally {
          this.remoteResolutions.delete(resolution);
        }
      } catch (error) {
        return;
      }
      // An ICE restart, completion or close while resolving ends this candidate's generation.
      if (
        this.remoteGeneration !== generation ||
        this.remoteCandidatesEnd ||
        this.closed
      )
        return;
    }

    try {
      validateRemoteCandidate(remoteCandidate);
    } catch (error) {
      return;
    }

    log("addRemoteCandidate", remoteCandidate);
    const adopted = this.adoptExistingPrflx(remoteCandidate);
    if (adopted) {
      this.pairRemoteCandidate(adopted);
      this.sortCheckList();
      const settled = this.settleSpedUnconfirmed();
      await this.flushSpedUnconfirmedFallback(settled);
      return;
    }
    this._remoteCandidates.push(remoteCandidate);

    this.pairRemoteCandidate(remoteCandidate);
    this.sortCheckList();
  }

  /**
   * Trickle may signal host/srflx/relay after the address was learned as
   * prflx. Reuse that Candidate so SPED eligibility follows the signaled type.
   */
  private adoptExistingPrflx(signaled: Candidate): Candidate | undefined {
    const existing = this._remoteCandidates.find(
      (candidate) =>
        candidate.type === "prflx" &&
        candidate.host === signaled.host &&
        candidate.port === signaled.port &&
        candidate.transport.toLowerCase() === signaled.transport.toLowerCase(),
    );
    if (!existing) {
      return undefined;
    }
    existing.type = signaled.type;
    existing.foundation = signaled.foundation;
    existing.priority = signaled.priority;
    existing.relatedAddress = signaled.relatedAddress;
    existing.relatedPort = signaled.relatedPort;
    existing.tcptype = signaled.tcptype;
    return existing;
  }

  send = (data: Buffer): Promise<void> => {
    // RFC 7675: after consent expiry, do not send application data on the 5-tuple.
    // Same order as canSendApplicationData(), without resolving the pair twice.
    const activePair = this.applicationDataPair();
    if (!activePair) {
      return this.resolvedSend;
    }
    if (this.state === "closed" || this.state === "failed") {
      return this.resolvedSend;
    }
    if (!this.iceLite && !this.consent.fresh) {
      return this.resolvedSend;
    }
    let sending: Promise<void>;
    try {
      sending = activePair.protocol.sendData(data, activePair.remoteAddr);
    } catch (error) {
      return Promise.reject(error);
    }
    if (sending && isImmediateUdpSend(sending)) {
      // UdpTransport's shared resolved result: no continuation promise needed.
      activePair.packetsSent++;
      activePair.bytesSent += data.length;
      return sending;
    }
    return Promise.resolve(sending).then(() => {
      // Update statistics
      activePair.packetsSent++;
      activePair.bytesSent += data.length;
    });
  };

  getDefaultCandidate() {
    const candidates = this.localCandidates.sort(
      (a, b) => a.priority - b.priority,
    );
    const [candidate] = candidates;
    return candidate;
  }

  // for test only
  set remoteCandidates(value: Candidate[]) {
    if (this.remoteCandidatesEnd)
      throw new Error("Cannot set remote candidates after end-of-candidates.");
    this._remoteCandidates = [];
    for (const remoteCandidate of value) {
      try {
        validateRemoteCandidate(remoteCandidate);
      } catch (error) {
        continue;
      }
      this._remoteCandidates.push(remoteCandidate);
    }

    this.remoteCandidatesEnd = true;
  }
  get remoteCandidates() {
    return this._remoteCandidates;
  }

  get candidatePairs() {
    return this.checkList;
  }

  private sortCheckList() {
    sortCandidatePairs(this.checkList, this.iceControlling);
  }

  private findPair(protocol: Protocol, remoteCandidate: Candidate) {
    const pair = this.checkList.find(
      (pair) =>
        pair.protocol === protocol && pair.remoteCandidate === remoteCandidate,
    );
    return pair;
  }

  /**
   * Several remote candidates can share one transport address (a srflx equal
   * to its host base), so one 5-tuple may have several pairs. Checks are
   * accounted on one of them only; prefer the authenticated pair so the
   * 5-tuple is not judged by a FROZEN/FAILED duplicate.
   */
  private findPairByAddr(protocol: Protocol, addr: Address) {
    let first: CandidatePair | undefined;
    for (const pair of this.checkList) {
      if (pair.protocol !== protocol || !pair.hasRemoteAddr(addr)) {
        continue;
      }
      if (isAuthenticatedHandshakePair(pair)) return pair;
      first ??= pair;
    }
    return first;
  }

  /**
   * Datagrams map to a pair by protocol and remote 5-tuple.
   * Nominated is preferred only when the source matches that pair.
   */
  private resolveDatagramPair(
    protocol: Protocol,
    addr?: Address,
  ): CandidatePair | undefined {
    if (addr) {
      if (
        this.nominated?.protocol === protocol &&
        this.nominated.hasRemoteAddr(addr)
      ) {
        return this.nominated;
      }
      return this.findPairByAddr(protocol, addr);
    }
    if (this.nominated?.protocol === protocol) {
      return this.nominated;
    }
    return this.checkList.find((candidate) => candidate.protocol === protocol);
  }

  private isPreviousSelectedPair(protocol: Protocol, addr?: Address) {
    if (addr === undefined) {
      return false;
    }
    return this.previousSelectedPairs.some(
      (previous) =>
        previous.protocol === protocol && previous.hasRemoteAddr(addr),
    );
  }

  private decorateSpedRequest(request: Message, pair: CandidatePair): boolean {
    const runtime = this.spedRuntime;
    return runtime
      ? runtime.decorateOutgoing(request, pair)
      : decoratePendingSped(this, request, pair);
  }

  private bindingResponseSourceMatches(
    addr: Address | undefined,
    pair: CandidatePair,
  ): boolean {
    return (
      addr != null &&
      addr[0] === pair.remoteAddr[0] &&
      addr[1] === pair.remoteAddr[1]
    );
  }

  private isStaleConnectivityCheck(
    pair: CandidatePair,
    generation: number,
  ): boolean {
    if (generation !== this.generation) {
      return true;
    }
    // Restart clears the list. Unlisted pair in an empty list is a unit-test
    // checkStart, not a stale generation.
    if (this.checkList.length === 0) {
      return false;
    }
    return !this.checkList.includes(pair);
  }

  private abandonInFlightStunTransactions() {
    for (const protocol of this.protocols) {
      const transactions = (
        protocol as {
          transactions?: Record<string, { abandon?: () => void }>;
        }
      ).transactions;
      if (!transactions) {
        continue;
      }
      for (const transaction of Object.values(transactions)) {
        transaction.abandon?.();
      }
    }
  }

  private async consumeSpedStun(
    message: Message,
    addr: Address,
    protocol: Protocol,
    pair: CandidatePair | undefined,
    generation: number,
  ) {
    const runtime = this.spedRuntime;
    if (generation !== this.generation) {
      return;
    }
    if (!pair || !runtime || !runtime.isLiveGeneration(generation)) {
      return;
    }
    await runtime.handleAuthenticatedStun(message, addr, generation, pair);
    if (
      generation !== this.generation ||
      !runtime.isLiveGeneration(generation)
    ) {
      return;
    }
    if (pair) {
      runtime.syncRtt(pair);
    }
    this.settleSpedUnconfirmed(pair);
    await this.maybeSendSpedFallback(protocol, addr, generation);
  }

  private applyIceControlling(iceControlling: boolean) {
    const becameControlling = !this._iceControlling && iceControlling;
    const roleChanged = this._iceControlling !== iceControlling;
    if (roleChanged) {
      this.invalidateNominations();
      this.selection.clearRetries();
      // Checks in flight carry the old role: the backups' stop (monitoring
      // starts again under the new role below), and so do the selected
      // pair's consent requests (not counted as unanswered; the next one
      // carries the new role).
      this.failover.halt();
      this.switching.stop();
      this.consent.cancelRequests();
      // USE-CANDIDATE received while controlled came from a peer that was
      // controlling then; as the controlling agent this one nominates itself.
      if (iceControlling) {
        for (const pair of [
          ...this.checkList,
          ...(this.provisional?.pairs ?? []),
        ]) {
          pair.remoteNominated = false;
          pair.remoteNomination = 0;
        }
      }
    }
    this._iceControlling = iceControlling;
    for (const pair of this.checkList) {
      pair.iceControlling = iceControlling;
    }
    if (roleChanged) {
      this.failover.refresh();
      this.probeRelayPairs(this.checkList);
    }
    if (becameControlling) this.confirmSelections();
  }

  /**
   * The agent became controlling with a pair already selected (live or
   * provisional), e.g. one the peer nominated while this agent was
   * controlled. The selection stays (RFC 8445 §8.1.1 allows no other pair),
   * but the peer, controlled now, may still wait for a nomination: send
   * USE-CANDIDATE for that pair, repeated on timeouts as a nomination is.
   * A peer that selected the pair already keeps it.
   */
  private confirmSelections() {
    if (!this.nominatesFullPeer()) return;
    const live = this.nominated;
    if (live && this.state !== "closed" && this.checkList.includes(live)) {
      void this.confirmSelection(
        (signal) =>
          this.sendNomination(live, signal, this.consentNomination(live)),
        () => this.nominated === live && this.state !== "closed",
      );
    }
    const generation = this.provisional;
    const provisional = generation?.nominated;
    if (generation && provisional && generation.pairs.includes(provisional)) {
      void this.confirmSelection(
        (signal) =>
          this.provisionalChecklist.nominate(
            generation,
            provisional,
            AbortSignal.any([generation.checks.signal, signal]),
          ),
        () =>
          this.provisional === generation &&
          generation.nominated === provisional,
      );
    }
  }

  private async confirmSelection(
    send: (signal: AbortSignal) => Promise<NominationOutcome>,
    selected: () => boolean,
  ) {
    const abort = new AbortController();
    this.selectionConfirmations.add(abort);
    try {
      for (let attempt = 1; attempt <= NOMINATION_ATTEMPTS; attempt++) {
        const outcome = await send(abort.signal);
        if (abort.signal.aborted || !selected() || !this.iceControlling) {
          return;
        }
        if (outcome === "unanswered") continue;
        // 487: the peer is controlling and wins; it nominates.
        if (outcome === "role-conflict") this.switchRole(false);
        return;
      }
    } catch (error) {
      log("confirm selection failed", error);
    } finally {
      this.selectionConfirmations.delete(abort);
    }
  }

  /**
   * The role changed: a nomination in flight (live or provisional) was sent
   * as the controlling agent and must not select a pair, fail one, or fail
   * the agent under the new role. Its transaction stops; a controlling agent
   * later nominates afresh.
   */
  private invalidateNominations() {
    this.liteNominating = false;
    this.nomination.invalidate();
    this.selection.abort();
    for (const abort of this.selectionConfirmations) abort.abort();
    this.selectionConfirmations.clear();
    if (this.provisional) {
      this.provisional.liteNominating = false;
      this.provisional.nomination.invalidate();
    }
  }

  private switchRole(iceControlling: boolean) {
    log("switch role", iceControlling);
    // Role conflicts must be repaired even after a prior generation or while
    // connectivity checks are in flight (RFC 8445 §7.2.5.1 / §7.3.1.1).
    if (this.iceLite) {
      iceControlling = false;
    }
    this.applyIceControlling(iceControlling);
    this.sortCheckList();
    // Only a controlling agent nominates: start (or stop) waiting for it.
    this.nomination.evaluate();
    this.provisional?.nomination.evaluate();
    this.selection.evaluate();
  }

  private checkComplete(pair: CandidatePair) {
    pair.handle = undefined;
    if (pair.state === CandidatePairState.SUCCEEDED) {
      const settled = this.settleSpedUnconfirmed(pair);
      void this.flushSpedUnconfirmedFallback(settled ?? pair);
      this.selection.forgetRetry(pair);
      // Updating the Nominated Flag

      // https://www.rfc-editor.org/rfc/rfc8445#section-7.3.1.5,
      // Once the nominated flag is set for a component of a data stream, it
      // concludes the ICE processing for that component.  See Section 8.
      // So disallow overwriting of the pair nominated for that component
      if (
        pair.nominated &&
        // The pair belongs to the live remote generation: it is in the
        // current checklist (a restart resets it, so a check still in flight
        // from a discarded generation cannot select its pair) and its remote
        // candidate names the live remote ufrag, if it names one. The SDP
        // `generation` attribute counts the peer's own restarts and is not
        // comparable with the local generation (a remote-only restart, or a
        // peer that numbers differently).
        this.checkList.includes(pair) &&
        (pair.remoteCandidate.ufrag == undefined ||
          pair.remoteCandidate.ufrag === this.remoteUsername) &&
        // One selection, except that semi-aggressive nomination and
        // renomination replace it with a better nominated pair
        // (`SelectionReplacement.replaces`).
        (this.nominated == undefined || this.selection.replaces(pair))
      ) {
        const previous = this.nominated;
        const switching =
          this.switchNomination?.pair === pair
            ? this.switchNomination.reason
            : undefined;
        if (switching) this.switchNomination = undefined;
        // Failover: the selection moves off a pair that stopped answering
        // (or stopped receiving), or a failover nomination sent while it did
        // not answer succeeded.
        const failingOver =
          !!previous &&
          (this.selectionFailing() ||
            switching === "failover" ||
            switching === "receiving");
        log(
          failingOver
            ? "selected pair failed over"
            : previous
              ? "selected pair replaced"
              : "nominated",
          pair.toJSON(),
          { previous: previous?.toJSON(), reason: switching },
        );
        this.nominated = pair;
        this.liteNominating = false;
        this.nomination.stop();
        if (failingOver) {
          // The old pair is a backup of its socket now: the selection moves
          // back only once that socket answers again (FailoverMonitor.allows),
          // with a new nomination.
          previous.nominated = false;
          this.failover.demote(previous);
        } else if (previous && switching === "rtt") {
          // Test: tests/ice/selection-controller.test.ts "equal priority: the selection moves to the pair whose RTT is 11 ms lower, nominating it"
          previous.nominated = false;
        }
        // RFC 7675 section 5.1: the successful connectivity check that
        // selected the pair is its initial consent, so data may flow at once
        // instead of waiting for the consent lifecycle to start.
        this.consent.fresh = true;
        this.clearConsentExpiredGrace();
        this.pruneTcpConnections(pair);
        this.failover.selected(pair);

        // After resetNominatedPair / renomination while already connected,
        // restart consent freshness on the new selected pair.
        if (
          !this.iceLite &&
          (this.state === "connected" ||
            this.state === "completed" ||
            this.state === "disconnected")
        ) {
          this.queryConsent();
        }

        // 8.1.2.  Updating States

        // The agent MUST remove all Waiting and Frozen pairs in the check
        // list and triggered check queue for the same component as the
        // nominated pairs for that media stream. A controlling agent that
        // may replace the selection keeps the pairs that outrank it, and
        // failover keeps the backup of each other socket.
        const keepsChecking = this.iceControlling && this.replacesSelection();
        const backups = this.failover.keeps();
        for (const p of this.checkList) {
          if (
            p.component === pair.component &&
            (
              [
                CandidatePairState.WAITING,
                CandidatePairState.FROZEN,
              ] as CandidatePairState[]
            ).includes(p.state) &&
            !(
              keepsChecking &&
              this.replacesWith(p) &&
              this.outranks(p, pair)
            ) &&
            !backups.has(p)
          ) {
            p.updateState(CandidatePairState.FAILED);
            if (this.failoverEnabled()) this.failover.prunedWithoutCheck(p);
          }
        }
        this.probeRelayPairs(this.checkList);
        this.updateLinkState();
        // SPED cannot ride a relay / TURN selection: with support undecided
        // nothing would carry the handshake, so send it directly.
        if (this.spedRuntime?.settleIneligibleSelectedPair(pair)) {
          void this.flushSpedUnconfirmedFallback(pair);
        }
      }

      // Once there is at least one nominated pair in the valid list for
      // every component of at least one media stream and the state of the
      // check list is Running:
      if (this.nominated) {
        this.failover.refresh();
        if (!this.checkListDone) {
          log("ICE completed");
          this.endCheckList(ICE_COMPLETED);
        }
        if (this.iceControlling && this.replacesSelection()) {
          this.selection.evaluate();
          void this.selection.checkOutrankingPairs();
          this.selection.scheduleRetries();
          // Test: tests/ice/selection-controller.test.ts "equal priority: the selection moves to the pair whose RTT is 11 ms lower, nominating it"
          this.switching.evaluate();
        }
        return;
      }

      log("not completed", pair.toJSON());

      // 7.1.3.2.3.  Updating Pair States
      for (const p of this.checkList) {
        if (
          p.localCandidate.foundation === pair.localCandidate.foundation &&
          p.state === CandidatePairState.FROZEN
        ) {
          p.updateState(CandidatePairState.WAITING);
        }
      }
    }

    this.nomination.evaluate();
    this.selection.evaluate();
    this.selection.scheduleRetries();
    // A backup (or a failover target) that failed is replaced.
    if (this.nominated) this.failover.refresh();

    this.concludeCheckListIfExhausted();
  }

  /**
   * Fail the check list once no pair can succeed and no nomination can still
   * select one. Background gathering and remote trickle both delay this.
   */
  private concludeCheckListIfExhausted() {
    if (!this.checkListExhausted()) return;
    log("ICE failed");
    this.exhaustedEpoch = this.checkListEpoch;
    this.checkListState.put(
      new Promise((r) => {
        r(ICE_FAILED);
      }),
    );
  }

  private checkListExhausted() {
    if (
      this.nominated ||
      this.liteNominating ||
      this.selection.nominating ||
      this.nomination.inFlight ||
      this.nomination.waiting
    ) {
      return false;
    }

    {
      const list: CandidatePairState[] = [
        CandidatePairState.SUCCEEDED,
        CandidatePairState.FAILED,
      ];
      if (this.checkList.find(({ state }) => !list.includes(state))) {
        return false;
      }
    }

    if (!this.iceControlling) {
      const target = CandidatePairState.SUCCEEDED;
      if (this.checkList.find(({ state }) => state === target)) {
        return false;
      }
    }

    // RFC 8838 §8: with trickle ICE the check list fails only once neither
    // side can add candidates any more; a relay candidate still being gathered
    // (or a remote one before end-of-candidates) may yet pair and succeed.
    return (
      !this.checkListDone && this.localCandidatesEnd && this.remoteCandidatesEnd
    );
  }

  // 3.  Terminology : Check
  checkStart = (pair: CandidatePair) =>
    cancelable<void>(async (r, _f, onCancel) => {
      // """
      // Starts a check.
      // """

      log("check start", pair.toJSON());
      // Resolving the handle (the checklist completed or was replaced) stops
      // its requests too.
      const checks = new AbortController();
      onCancel.once(() => checks.abort());
      // The remote generation ending (restart / close) stops it as well.
      const signal = AbortSignal.any([checks.signal, this.remoteChecks.signal]);
      const remoteGeneration = this.remoteGeneration;

      pair.updateState(CandidatePairState.IN_PROGRESS);
      const { remotePassword, remoteUsername, generation } = this;
      const localUsername = pair.localCandidate.ufrag ?? this.localUsername;
      const stopIfStale = () => {
        if (!this.isStaleConnectivityCheck(pair, generation)) {
          return false;
        }
        r();
        return true;
      };

      // Semi-aggressive nomination: USE-CANDIDATE while nothing is selected
      // and for a pair that outranks the selected one. Regular nomination
      // (RegularNomination) and renomination (`SelectionReplacement.evaluate`) nominate
      // with a separate check; an ordinary check carries nothing.
      const build = (): CheckAttempt | undefined => {
        const nominate =
          this.usesSemiAggressiveNomination() &&
          this.replacesWith(pair) &&
          (!this.nominated ||
            (this.outranks(pair, this.nominated) && this.failoverAllows(pair)));
        const request = this.buildRequest({
          nominate,
          localUsername,
          remoteUsername,
          iceControlling: this.iceControlling,
          localCandidate: pair.localCandidate,
        });
        return this.decorateSpedRequest(request, pair)
          ? { request, nominate }
          : undefined;
      };
      const first = build();
      if (!first) {
        if (stopIfStale()) {
          return;
        }
        pair.updateState(CandidatePairState.FAILED);
        this.checkComplete(pair);
        r();
        return;
      }

      const outcome = await new PairCheck({
        pair,
        integrityKey: Buffer.from(remotePassword, "utf8"),
        preparedIntegrityKey: this.stunKeys.get(remotePassword),
        signal,
        build: () =>
          this.isStaleConnectivityCheck(pair, generation) ? undefined : build(),
        integrityAlgorithm: this.options.messageIntegrity,
        timing: () => this.checkTiming(pair),
      }).run(first);
      const { request, nominate } = outcome.attempt;

      try {
        if ("error" in outcome) throw outcome.error;
        const { response, addr, rtt } = outcome;
        if (stopIfStale()) {
          return;
        }
        if (!this.bindingResponseSourceMatches(addr, pair)) {
          pair.updateState(CandidatePairState.FAILED);
          this.checkComplete(pair);
          r();
          return;
        }

        pair.responsesReceived++;
        this.failover.responded(pair);
        // Test: tests/ice/link-monitor.test.ts "a connectivity check of the selected pair answered while disconnected ($name) restores connected at once, before the next consent check"
        if (pair.id === this.nominated?.id) this.onLinkChanged();

        pair.recordRoundTrip(rtt);

        // The password stays out of the log.
        log("response received", request.toJSON(), response.toJSON(), addr, {
          localUsername,
          remoteUsername,
          generation,
          rtt,
        });
        this.spedRuntime?.tryMarkDirectHandshakeReady(pair, generation);
        await this.consumeSpedStun(
          response,
          addr,
          pair.protocol,
          pair,
          generation,
        );
        if (stopIfStale()) {
          return;
        }
      } catch (error: any) {
        // A cancelled check (its handle resolved, or its generation ended)
        // changes nothing. `TransactionCancelled` without that is the pair's
        // own socket closed: the pair fails, since a check started again
        // there would end at once, forever.
        // Test: tests/ice/turn-restart.test.ts "a check on a socket that closed fails its nominated pair instead of starting again"
        if (signal.aborted) {
          this.checkCancelled(pair, remoteGeneration);
          r();
          return;
        }
        if (stopIfStale()) {
          return;
        }
        const exc: TransactionError = error;
        // 7.1.3.1.  Failure Cases
        log(
          "failure case",
          request.toJSON(),
          exc.response ? JSON.stringify(exc.response.toJSON(), null, 2) : error,
          // The password stays out of the log.
          {
            localUsername,
            remoteUsername,
            generation,
          },
          pair.remoteAddr,
        );
        if (exc.response?.getAttributeValue("ERROR-CODE")[0] === 487) {
          if (request.attributesKeys.includes("ICE-CONTROLLED")) {
            this.switchRole(true);
          } else if (request.attributesKeys.includes("ICE-CONTROLLING")) {
            this.switchRole(false);
          }
          await this.retryCheck(pair, onCancel);
          r();
          return;
        }
        if (exc.response?.getAttributeValue("ERROR-CODE")[0] === 401) {
          log("retry 401", pair.toJSON());
          await this.retryCheck(pair, onCancel);
          r();
          return;
        } else {
          // timeout
          log("checkStart CandidatePairState.FAILED", pair.toJSON());
          pair.updateState(CandidatePairState.FAILED);
          this.checkComplete(pair);
          r();
          return;
        }
      }

      if (stopIfStale()) {
        return;
      }

      // # success
      // The peer's USE-CANDIDATE selects the pair only while this agent is
      // controlled: one received before a role switch made it controlling is
      // not a nomination any more (the peer is controlled now and waits for
      // this agent's USE-CANDIDATE), so it nominates by itself below.
      if (pair.remoteNominated && !this.iceControlling) {
        // # nominated by the remote party
        pair.nominated = true;
      } else if (
        this.iceControlling &&
        this.remoteIsLite &&
        !this.liteNominating
      ) {
        // # ICE-lite peer: nominate the first pair that succeeds
        this.liteNominating = true;
        const request = this.buildRequest({
          nominate: true,
          localUsername,
          remoteUsername,
          iceControlling: this.iceControlling,
          localCandidate: pair.localCandidate,
        });
        if (!this.decorateSpedRequest(request, pair)) {
          if (stopIfStale()) {
            return;
          }
          pair.updateState(CandidatePairState.FAILED);
          this.checkComplete(pair);
          r();
          return;
        }
        try {
          pair.requestsSent++;
          const [nomResponse, nomAddr] = await pair.protocol.request(
            request,
            pair.remoteAddr,
            ...this.integrityRequestArgs(this.remotePassword, {
              ...this.nominationRequestOptions(pair),
              signal,
            }),
          );
          if (stopIfStale()) {
            return;
          }
          if (!this.bindingResponseSourceMatches(nomAddr, pair)) {
            pair.updateState(CandidatePairState.FAILED);
            this.checkComplete(pair);
            r();
            return;
          }
          pair.responsesReceived++;
          this.spedRuntime?.tryMarkDirectHandshakeReady(pair, generation);
          await this.consumeSpedStun(
            nomResponse,
            nomAddr,
            pair.protocol,
            pair,
            generation,
          );
          if (stopIfStale()) {
            return;
          }
        } catch (error) {
          // A nomination of a generation that ended (or a cancelled check)
          // must not touch the state of the generation that replaced it.
          if (
            signal.aborted ||
            this.isStaleNomination(pair, remoteGeneration)
          ) {
            r();
            return;
          }
          this.liteNominating = false;
          if (stopIfStale()) {
            return;
          }
          pair.updateState(CandidatePairState.FAILED);
          this.checkComplete(pair);
          r();
          return;
        }
        if (this.isStaleNomination(pair, remoteGeneration)) {
          r();
          return;
        }
        if (stopIfStale()) {
          return;
        }
        pair.nominated = true;
      } else if (
        nominate &&
        this.iceControlling &&
        this.remoteGeneration === remoteGeneration
      ) {
        // # semi-aggressive: the check that succeeded carried USE-CANDIDATE
        pair.nominated = true;
      }

      pair.updateState(CandidatePairState.SUCCEEDED);
      this.checkComplete(pair);
      r();
    });

  /**
   * A check of the live checklist cancelled before its outcome (the
   * checklist completed, `connect` cancels the remaining checks) leaves the
   * pair Waiting instead of In-Progress, so the peer's checks on it still
   * trigger one (7.2.1.4): a controlled agent that selected a lower pair can
   * then follow a later nomination of this one. A nomination already received
   * for it is checked at once (its triggering check came while the cancelled
   * one was still in flight). A generation that ended or a closed agent
   * changes nothing.
   */
  private checkCancelled(pair: CandidatePair, remoteGeneration: number) {
    if (
      pair.state !== CandidatePairState.IN_PROGRESS ||
      this.state === "closed" ||
      this.remoteGeneration !== remoteGeneration ||
      !this.checkList.includes(pair)
    ) {
      return;
    }
    pair.updateState(CandidatePairState.WAITING);
    if (pair.remoteNominated && !this.iceControlling) {
      pair.handle = this.checkStart(pair);
    }
  }

  /**
   * 487 / 401 retry of a check: the retry is cancelled with the check it
   * replaces (its handle) and, through checkStart, with the generation.
   */
  private async retryCheck(pair: CandidatePair, onCancel: Event<[any]>) {
    const retry = this.checkStart(pair);
    onCancel.once(() => retry.resolve());
    await retry.awaitable;
  }

  private isTcpPair(pair: CandidatePair) {
    return pair.localCandidate.transport.toLowerCase() === "tcp";
  }

  /** The timing of the checks of `pair`, one of the checklist `pairs`. */
  private checkTiming(
    pair: CandidatePair,
    pairs: readonly CandidatePair[] = this.checkList,
  ) {
    return connectivityCheckTiming({
      transport: pair.localCandidate.transport,
      load: pairs.filter(
        ({ state }) =>
          state === CandidatePairState.WAITING ||
          state === CandidatePairState.IN_PROGRESS,
      ).length,
      config: this.options.connectivityCheckTiming,
    });
  }

  /**
   * A nominating check is one transaction whose request is resent at the
   * interval of the ordinary checks: `NOMINATION_ATTEMPTS` counts
   * transactions, and the peer sees one nomination.
   */
  private nominationRequestOptions(
    pair: CandidatePair,
    pairs?: readonly CandidatePair[],
  ): TransactionRequestOptions {
    const { intervalMs, timeoutMs } = this.checkTiming(pair, pairs);
    return {
      retransmissions: 0,
      retransmitInterval: intervalMs,
      responseTimeout: timeoutMs,
      onRequestSent: (attempt) => {
        if (attempt > 0) pair.retransmissionsSent++;
      },
      integrityAlgorithm: this.options.messageIntegrity,
    };
  }

  /** The agent is controlling and both agents are full ICE. */
  private nominatesFullPeer() {
    return this.iceControlling && !this.remoteIsLite && !this.iceLite;
  }

  /** Both agents advertised renomination (`IceOptions.renomination`). */
  private negotiatedRenomination() {
    return !!this.options.renomination && this.remoteRenomination;
  }

  /**
   * The controlling agent nominates with NOMINATION values, whatever
   * `IceOptions.nomination` says: renomination was negotiated (instead of
   * USE-CANDIDATE), or the agent failed over (together with USE-CANDIDATE,
   * see `renominateForFailover`).
   */
  private usesRenomination() {
    return (
      this.nominatesFullPeer() &&
      (this.negotiatedRenomination() ||
        (this.renominatesAfterFailover &&
          this.options.nomination !== "regular"))
    );
  }

  /**
   * The selection is about to leave a pair that stopped answering or
   * receiving, usually for one of lower priority. USE-CANDIDATE alone does
   * not move every controlled agent there: Pion follows it only to a
   * higher-priority pair and would keep sending on the dead one. A larger
   * NOMINATION value moves it (pion/ice v4.2.3 and later), negotiated or not. The
   * attribute is comprehension-optional (RFC 8489 §14), so a peer that does
   * not know it ignores it and still reads the USE-CANDIDATE sent with it
   * (`buildRequest`).
   *
   * The pair being left takes the value USE-CANDIDATE counts as (1), so a
   * consent check of it sent during the switch never outbids the new pair.
   * @see tests/ice/failover-renomination.test.ts "a controlled peer that follows USE-CANDIDATE only to a higher-priority pair (Pion) moves to the backup and back with the agent (the selection $cause)"
   * @see tests/ice/failover-renomination.test.ts "consent checks of the old pair sent while the failover nomination is in flight carry a smaller NOMINATION value"
   */
  private renominateForFailover() {
    if (this.usesRenomination()) return;
    this.renominatesAfterFailover = true;
    if (this.nominated) {
      this.nominated.nomination = this.selection.nextNominationValue();
    }
  }

  /**
   * `nomination: "regular"`: RFC 8445 §8.1.1 regular nomination for every
   * transport. A check that succeeds only makes its pair valid;
   * `RegularNomination` later picks one valid pair and nominates it once
   * with a separate USE-CANDIDATE check.
   */
  private usesRegularNomination() {
    return (
      this.nominatesFullPeer() &&
      this.options.nomination === "regular" &&
      !this.usesRenomination()
    );
  }

  /**
   * The default, as libwebrtc: checks carry USE-CANDIDATE until a pair is
   * selected and afterwards for pairs that outrank the selected one, so the
   * first pair that succeeds is selected at once and a higher-priority pair
   * that succeeds later (a TURN/UDP candidate trickled after a TURN/TCP one
   * connected) replaces it. A first-success-wins nomination would keep the
   * lower-priority pair for the whole session.
   */
  private usesSemiAggressiveNomination() {
    return (
      this.nominatesFullPeer() &&
      this.options.nomination !== "regular" &&
      !this.usesRenomination()
    );
  }

  /**
   * The controlling agent may move the selection to a higher-priority pair
   * (semi-aggressive nomination, renomination): checks of pairs that outrank
   * the selected one go on after the first selection.
   */
  private replacesSelection() {
    return this.usesSemiAggressiveNomination() || this.usesRenomination();
  }

  /**
   * A pair semi-aggressive nomination and renomination may select: not an
   * ICE-TCP pair (each TCP pair is its own connection, and nominating more
   * than one could leave the agents on different connections after pruning;
   * TCP pairs keep regular nomination, see `regularNominationPairs`), nor
   * one the agent never checks (forceTurn).
   */
  private replacesWith(pair: CandidatePair) {
    return !this.isTcpPair(pair) && !this.isUncheckedPair(pair);
  }

  /**
   * The pairs `RegularNomination` nominates from: every pair with
   * `nomination: "regular"`, otherwise the ICE-TCP pairs (as before
   * semi-aggressive nomination, #721).
   */
  private regularNominationPairs(pairs: readonly CandidatePair[]) {
    return this.usesRegularNomination()
      ? pairs
      : pairs.filter((pair) => this.isTcpPair(pair));
  }

  /** `IceOptions.nominationDelayMs`, or its default when unset or invalid. */
  private get nominationDelayMs() {
    const delay = this.options.nominationDelayMs;
    return delay !== undefined && Number.isFinite(delay) && delay >= 0
      ? delay
      : DEFAULT_NOMINATION_DELAY_MS;
  }

  /** A pair the agent never checks itself (forceTurn keeps it from the schedule). */
  private isUncheckedPair(pair: CandidatePair) {
    return !!this.options.forceTurn && pair.protocol.type === StunProtocol.type;
  }

  /** The highest-priority valid pair of `pairs`. */
  private bestValidPair(pairs: CandidatePair[]) {
    let best: CandidatePair | undefined;
    for (const pair of pairs) {
      if (
        pair.state === CandidatePairState.SUCCEEDED &&
        (!best || this.outranks(pair, best))
      ) {
        best = pair;
      }
    }
    return best;
  }

  private outranks(pair: CandidatePair, other: CandidatePair) {
    return (
      compareCandidatePairPriority(
        pair.localCandidate,
        pair.remoteCandidate,
        other.localCandidate,
        other.remoteCandidate,
        this.iceControlling,
      ) > 0
    );
  }

  /**
   * The live checklist's side of regular nomination (`RegularNomination`):
   * the controlling agent nominates the best valid pair once the checklist
   * is quiet (see `decideNomination`).
   */
  private liveNominationHost(): NominationHost {
    return {
      active: () =>
        this.nominatesFullPeer() && !this.nominated && this.state !== "closed",
      checking: () => this.checksBegun,
      pairs: () => this.regularNominationPairs(this.checkList),
      remoteCandidatesEnd: () => this.remoteCandidatesEnd,
      localCandidatesEnd: () => this.localCandidatesEnd,
      delayMs: () => this.nominationDelayMs,
      unchecked: (pair) => this.isUncheckedPair(pair),
      outranks: (pair, other) => this.outranks(pair, other),
      preferred: () => {
        const hint = this.nominationHint;
        if (
          !hint ||
          // Semi-aggressive nomination and renomination may replace the
          // selection; the hint belongs to regular nomination.
          !this.usesRegularNomination() ||
          hint.localUsername !== this.localUsername ||
          hint.remoteUsername !== this.remoteUsername ||
          hint.remotePassword !== this.remotePassword ||
          // The commit closed the pair's socket (a TURN allocation an ICE
          // restart replaces, an excluded host socket): the path is gone for
          // the peer too, so the usual rules choose.
          !this.protocols.includes(hint.protocol)
        ) {
          return undefined;
        }
        return (pair) => pairKey(pair) === hint.key;
      },
      owns: (pair) => this.state !== "closed" && this.checkList.includes(pair),
      send: (pair, signal) => this.sendNomination(pair, signal),
      nominated: (pair) => {
        pair.nominated = true;
        this.checkComplete(pair);
      },
      rejected: (pair) => {
        // The peer did not select this pair: only it fails, and
        // checkComplete nominates the next one.
        pair.updateState(CandidatePairState.FAILED);
        this.checkComplete(pair);
      },
      // RFC 8445 §7.2.5.1: the peer is controlling too and wins; the
      // nomination was not accepted. Become controlled: the pair stays
      // valid and the peer nominates.
      roleConflict: () => this.switchRole(false),
      abandoned: (pair) => this.nominationAbandoned(pair),
      // The valid pair it waited for may be gone (another remote generation
      // dropped): the checklist may have failed meanwhile.
      deadlinePassed: () => this.concludeCheckListIfExhausted(),
    };
  }

  /**
   * Send the USE-CANDIDATE check for a live `pair` (see `NominationOutcome`),
   * or with `nomination` the renomination check that carries that
   * NOMINATION value instead.
   */
  private async sendNomination(
    pair: CandidatePair,
    signal: AbortSignal,
    nomination?: number,
  ): Promise<NominationOutcome> {
    const request = this.buildRequest({
      nominate: nomination === undefined,
      nomination,
      localUsername: pair.localCandidate.ufrag ?? this.localUsername,
      remoteUsername: this.remoteUsername,
      iceControlling: this.iceControlling,
      localCandidate: pair.localCandidate,
    });
    if (!this.decorateSpedRequest(request, pair)) {
      return "rejected";
    }
    const generation = this.generation;
    pair.requestsSent++;
    try {
      const [response, addr] = await pair.protocol.request(
        request,
        pair.remoteAddr,
        ...this.integrityRequestArgs(this.remotePassword, {
          ...this.nominationRequestOptions(pair),
          signal: AbortSignal.any([this.remoteChecks.signal, signal]),
        }),
      );
      pair.responsesReceived++;
      this.spedRuntime?.tryMarkDirectHandshakeReady(pair, generation);
      await this.consumeSpedStun(
        response,
        addr,
        pair.protocol,
        pair,
        generation,
      );
      return "nominated";
    } catch (error) {
      log("nomination failed", pair.toJSON(), error);
      if (isRoleConflict(error)) return "role-conflict";
      return error instanceof TransactionTimeout ? "unanswered" : "rejected";
    }
  }

  /**
   * No attempt of a USE-CANDIDATE check was answered, or the pair a
   * provisional nomination may have selected (`NominationHint`) failed or
   * never appeared. A request may still have reached the peer, and a
   * controlled agent keeps the first pair
   * nominated to it (RFC 8445 §8.1.1): nominating another pair could leave
   * the two agents on different pairs. The agent nominates nothing else,
   * connect() rejects and the agent fails (an ICE restart starts over), as a
   * consent expiry does.
   */
  private nominationAbandoned(pair?: CandidatePair) {
    pair?.updateState(CandidatePairState.FAILED);
    if (!this.checkListDone) {
      this.endCheckList(ICE_NOMINATION_ABANDONED);
    }
    this.setState("failed");
  }

  /**
   * At the restart that ends the provisional checklist (a final answer): the
   * pair it nominated, or sent a USE-CANDIDATE to that the peer did not
   * refuse (see `NominationHint`).
   */
  private provisionalNominationHint(): NominationHint | undefined {
    const generation = this.provisional;
    const pair = generation?.nominated ?? generation?.nomination.maybeSelected;
    if (!generation?.remoteUsername || !generation.remotePassword || !pair) {
      return undefined;
    }
    return {
      localUsername: generation.localUsername,
      remoteUsername: generation.remoteUsername,
      remotePassword: generation.remotePassword,
      key: pairKey(pair),
      protocol: pair.protocol,
    };
  }

  /** The agent was closed or restarted while the ICE-lite nomination was in flight. */
  private isStaleNomination(pair: CandidatePair, generation: number) {
    return (
      this.state === "closed" ||
      this.remoteGeneration !== generation ||
      !this.checkList.includes(pair)
    );
  }

  /**
   * @see tests/ice/check-list-before-candidates-end.test.ts "%s: a peer-reflexive pair formed after the failure still connects"
   * @see tests/ice/check-list-before-candidates-end.test.ts "a triggered check still running when the grace ends is waited for"
   * @see tests/pbt/checkListGrace/checkListGraceProperty.test.ts "fixed: a late check from the peer recovers a check list whose every pair failed"
   */
  private checkListFailedForGood() {
    return (
      this.exhaustedEpoch !== undefined &&
      this.exhaustedEpoch === this.checkListEpoch &&
      this.checkListExhausted()
    );
  }

  private addPair(pair: CandidatePair) {
    this.checkListEpoch++;
    const best = this.bestValidPair(this.checkList);
    this.checkList.push(pair);
    this.sortCheckList();
    this.wakeIncomingCheckWaits();
    this.probeRelayPairs([pair]);
    this.nomination.pairAdded(pair, best);
    // A pair that may replace the selection is checked after it too.
    const selected = this.nominated;
    if (
      selected &&
      this.iceControlling &&
      this.replacesSelection() &&
      this.replacesWith(pair) &&
      this.outranks(pair, selected) &&
      this.failoverAllows(pair)
    ) {
      void this.selection.checkOutrankingPairs();
    }
    // A pair of another socket may become its backup.
    if (selected) this.failover.refresh();
  }

  private ensureIncomingPair(
    message: Message,
    addr: Address,
    protocol: Protocol,
  ): CandidatePair {
    const txUsername = message.getAttributeValue("USERNAME");
    const { remoteUsername: localUsername } = decodeTxUsername(txUsername);

    let remoteCandidate = this.remoteCandidateAt(addr, protocol);
    const [host, port] = addr;
    if (!remoteCandidate && isConnectionSpedEnabled(this)) {
      // SPED: a pair of this protocol and remote address exists already (its
      // candidate is no longer listed). The check belongs to it: a second
      // pair of the same 5-tuple would split the authenticated path SPED
      // pins. Without SPED a new peer-reflexive pair is formed as before.
      const existing = this.findPairByAddr(protocol, addr);
      if (existing) {
        return existing;
      }
    }
    if (!remoteCandidate) {
      remoteCandidate = new Candidate(
        randomString(10),
        1,
        protocol.localCandidate?.transport ?? "udp",
        message.getAttributeValue("PRIORITY"),
        host,
        port,
        "prflx",
        undefined,
        undefined,
        protocol.localCandidate?.transport === "tcp"
          ? remoteTcpTypeForIncoming(protocol.localCandidate.tcptype)
          : undefined,
        undefined,
        undefined,
      );
      this._remoteCandidates.push(remoteCandidate);
    }

    let pair = this.findPair(protocol, remoteCandidate);
    if (!pair) {
      pair = new CandidatePair(protocol, remoteCandidate, this.iceControlling);
      pair.updateState(CandidatePairState.WAITING);
      this.addPair(pair);
    }
    return pair;
  }

  // 7.2.  STUN Server Procedures
  // 7.2.1.3、7.2.1.4、および7.2.1.5
  checkIncoming(message: Message, addr: Address, protocol: Protocol) {
    // """
    // Handle a successful incoming check.
    // """
    // `message` was authenticated by handleBindingRequest (USERNAME and
    // MESSAGE-INTEGRITY, RFC 8445 §7.3): `requestsReceived` makes the pair an
    // authenticated path for direct DTLS (isAuthenticatedHandshakePair).

    const pair = this.ensureIncomingPair(message, addr, protocol);
    pair.noteIncomingRequest(message.transactionIdHex);
    pair.requestsReceived++;
    pair.responsesSent++;
    this.failover.received(pair);
    // The pair's local candidate is the protocol's shared candidate of the
    // current generation. A late check addressed to an earlier ufrag (consent
    // on the old pair during an ICE restart) must not relabel it, or the next
    // description would advertise it under that old ufrag.

    // The passwords stay out of the log.
    log("Triggered Checks", message.toJSON(), pair.toJSON(), {
      localUsername: this.localUsername,
      remoteUsername: this.remoteUsername,
      generation: this.generation,
    });

    const nomination = receivedNomination(message);
    if (nomination > 0 && !this.iceControlling) {
      // We don't un-nominate a pair: keep the larger nomination.
      pair.remoteNomination = Math.max(pair.remoteNomination, nomination);
    }

    if (this.iceLite) {
      if (nomination > 0 && !this.iceControlling) {
        pair.remoteNominated = true;
        pair.nominated = true;
        pair.updateState(CandidatePairState.SUCCEEDED);
        this.checkComplete(pair);
        this.spedRuntime?.tryMarkDirectHandshakeReady(pair, this.generation);
      }
      return;
    }

    // 7.2.1.4.  Triggered Checks
    if (
      (
        [
          CandidatePairState.WAITING,
          CandidatePairState.FAILED,
        ] as CandidatePairState[]
      ).includes(pair.state)
    ) {
      pair.handle = this.checkStart(pair);
    } else if (pair.state === CandidatePairState.IN_PROGRESS) {
      pair.triggerCheck?.();
    }

    // 7.2.1.5. Updating the Nominated Flag
    // (USE-CANDIDATE, or a NOMINATION value with renomination; a pair
    // already selected may be replaced, see `SelectionReplacement.replaces`)
    if (nomination > 0 && !this.iceControlling) {
      pair.remoteNominated = true;
      if (pair.state === CandidatePairState.SUCCEEDED) {
        pair.nominated = true;
        this.checkComplete(pair);
      }
    }
  }

  /**
   * The remote candidate a check from `addr` on `protocol` comes from: same
   * address and the socket's transport. A candidate of another transport at
   * the same address is another candidate (RFC 8445 §5.1.1), so a check on a
   * TCP socket never pairs with a UDP candidate of that address.
   */
  private remoteCandidateAt([host, port]: Address, protocol: Protocol) {
    const transport = (
      protocol.localCandidate?.transport ?? "udp"
    ).toLowerCase();
    return this.remoteCandidates.find(
      (c) =>
        c.host === host &&
        c.port === port &&
        c.transport.toLowerCase() === transport,
    );
  }

  /**
   * 7.2.1.3: learn a peer-reflexive remote candidate without answering on
   * `protocol`. A USE-CANDIDATE on the check is not carried over: it
   * nominated the pair of the replaced socket, which no longer exists, so the
   * peer nominates again on the pairs of the current sockets.
   */
  private learnPeerReflexive(
    message: Message,
    addr: Address,
    protocol: Protocol,
  ) {
    const [host, port] = addr;
    const transport = protocol.localCandidate?.transport ?? "udp";
    // A TCP candidate gets the tcptype a peer-reflexive candidate learned on
    // this socket has (as `ensureIncomingPair` forms it).
    if (this.remoteCandidateAt(addr, protocol)) return;
    const remoteCandidate = new Candidate(
      randomString(10),
      1,
      transport,
      message.getAttributeValue("PRIORITY"),
      host,
      port,
      "prflx",
      undefined,
      undefined,
      transport.toLowerCase() === "tcp"
        ? remoteTcpTypeForIncoming(protocol.localCandidate?.tcptype)
        : undefined,
      undefined,
      undefined,
    );
    this._remoteCandidates.push(remoteCandidate);
    this.pairRemoteCandidate(remoteCandidate);
  }

  /**
   * @param admit after a selection that may still be replaced, only pairs
   *   that could replace it join the checklist.
   */
  private tryPair(
    protocol: Protocol,
    remoteCandidate: Candidate,
    admit = this.admitsPair(),
    routeChecked = false,
  ) {
    if (!routeChecked && this.gatherer.isWildcardProtocol(protocol)) {
      void this.gatherer
        .wildcardPathUncovered(remoteCandidate)
        .then((uncovered) => {
          // As pairLocalProtocol: once a pair is selected (which also ends
          // the checklist) only a selection that may still be replaced
          // takes more pairs.
          const replaceable =
            !!this.nominated && this.iceControlling && this.replacesSelection();
          if (
            uncovered &&
            ((!this.nominated && !this.checkListDone) || replaceable) &&
            this.state !== "closed" &&
            this.protocols.includes(protocol) &&
            this.remoteCandidates.includes(remoteCandidate)
          ) {
            this.pairUncoveredPath(protocol, remoteCandidate);
          }
        });
      return;
    }
    if (
      protocol.localCandidate?.canPairWith(remoteCandidate) &&
      !(
        protocol.localCandidate.transport.toLowerCase() === "tcp" &&
        protocol.localCandidate.tcptype === "passive" &&
        remoteCandidate.type !== "prflx"
      ) &&
      !this.findPair(protocol, remoteCandidate)
    ) {
      const pair = new CandidatePair(
        protocol,
        remoteCandidate,
        this.iceControlling,
      );
      if (
        this.options.filterCandidatePair &&
        !this.options.filterCandidatePair(pair)
      ) {
        return;
      }
      if (admit && !admit(pair)) return;
      pair.updateState(CandidatePairState.WAITING);
      this.addPair(pair);
    }
  }

  /** Pair a wildcard socket with a candidate whose path no host socket covers. */
  private pairUncoveredPath(protocol: Protocol, remoteCandidate: Candidate) {
    this.tryPair(protocol, remoteCandidate, this.admitsPair(), true);
    this.sortCheckList();
    const pair = this.findPair(protocol, remoteCandidate);
    if (this.schedulingStopped && pair?.state === CandidatePairState.WAITING) {
      pair.handle = this.checkStart(pair);
    }
  }

  /**
   * The IPv4 wildcard socket may not have been gathered
   * (`IceOptions.wildcardStunSocket`); open it when `remoteCandidate` needs it
   * (`CandidateGatherer.openForRemotePath`).
   */
  private openUncoveredPath(remoteCandidate: Candidate) {
    if (this.openingPaths.has(remoteCandidate)) return;
    const opening = this.gatherer.openForRemotePath(remoteCandidate);
    if (!opening) return;
    this.openingPaths.add(remoteCandidate);
    void opening
      .catch((error) => {
        log("failed to open a socket for a remote path", error);
        return undefined;
      })
      .then((protocol) => {
        this.openingPaths.delete(remoteCandidate);
        // A restart or close replaced the candidate.
        if (this.closed || !this.remoteCandidates.includes(remoteCandidate)) {
          return;
        }
        if (protocol && !this.nominated && !this.checkListDone) {
          this.pairUncoveredPath(protocol, remoteCandidate);
        }
      });
  }

  private isOpeningPath() {
    return (
      this.openingPaths.size > 0 &&
      this.remoteCandidates.some((candidate) =>
        this.openingPaths.has(candidate),
      )
    );
  }

  /** See `tryPair`: undefined admits every pair. */
  private admitsPair(): ((pair: CandidatePair) => boolean) | undefined {
    const selected = this.nominated;
    if (!selected || !this.iceControlling || !this.replacesSelection()) {
      return undefined;
    }
    // Failover: a pair of another socket, or of the selected pair's socket
    // to another remote address, may become a backup.
    const failover = this.failoverEnabled();
    return (pair) =>
      this.replacesWith(pair) &&
      (this.outranks(pair, selected) ||
        (failover &&
          (pair.protocol !== selected.protocol ||
            pair.remoteAddr[0] !== selected.remoteAddr[0] ||
            pair.remoteAddr[1] !== selected.remoteAddr[1])));
  }

  /**
   * Failover of the selected pair without an ICE restart (libwebrtc
   * compatible) applies to the agent's mode: both agents are full ICE and the
   * agent uses semi-aggressive nomination or renomination (the modes in which
   * a controlling agent may replace the selection, `replacesSelection`; a
   * controlled agent follows the peer's nominations). Regular nomination
   * (RFC 8445 §8.1.1 allows no other pair without an ICE restart) and ICE-lite
   * keep the selection until consent expires.
   */
  private failoverScope() {
    if (this.iceLite || this.remoteIsLite || this.state === "closed") {
      return false;
    }
    if (this.negotiatedRenomination()) return true;
    return this.options.nomination !== "regular";
  }

  /** {@link failoverScope}, and the selected pair is not ICE-TCP (its closed connection fails the agent). */
  private failoverEnabled() {
    const transport = this.nominated?.protocol?.localCandidate?.transport;
    return (
      transport !== undefined &&
      transport.toLowerCase() !== "tcp" &&
      this.failoverScope()
    );
  }

  /**
   * The selected pair's loss is told as `disconnected` (`updateLinkState`)
   * in every mode that sends consent checks, failover or not.
   * Test: tests/ice/link-monitor.test.ts "sustained loss ($name): disconnected within 10 s of the cut, failed 30 s after the last consent response, no data afterwards"
   * Test: tests/ice/link-monitor.test.ts "a silent but healthy pair ($name): no media or data for 60 s, consent answered, stays connected"
   */
  private linkMonitorEnabled() {
    return !this.iceLite && this.state !== "closed" && !!this.nominated;
  }

  /** `IceOptions.failover` with its defaults (resolved again when the options change). */
  private get failoverThresholds(): FailoverThresholds {
    const source = this.options.failover;
    let cache = this.failoverThresholdsCache;
    if (!cache || cache.source !== source) {
      cache = { source, value: resolveFailoverThresholds(source) };
      this.failoverThresholdsCache = cache;
    }
    return cache.value;
  }

  /**
   * Failover: the selected pair stopped receiving (`isNotReceiving`) while
   * its consent is still fresh and it is not unwritable yet.
   * `SelectionController` makes that switch; this lets its nomination
   * replace the selection.
   * @see tests/ice/failover.test.ts "the selected pair stops answering and receiving: once it has not been receiving for 1 s (from the later of 2.5 s of silence and an unanswered check), the agent moves to the backup that receives, before the pair is unwritable (§15 A)"
   */
  private selectionNotReceiving() {
    const selected = this.nominated;
    return (
      !!selected &&
      this.failoverEnabled() &&
      this.consent.fresh &&
      this.failover.notReceiving(selected)
    );
  }

  /** Failover: the selection may move to a backup ({@link selectionDown} or {@link selectionNotReceiving}). */
  private selectionFailing() {
    return this.selectionDown() || this.selectionNotReceiving();
  }

  /** Failover: the selected pair stopped answering (unwritable) or its consent expired. */
  private selectionDown() {
    const selected = this.nominated;
    return (
      !!selected &&
      this.failoverEnabled() &&
      (!this.consent.fresh || this.failover.knownUnwritable(selected))
    );
  }

  /** Whether `pair` may be nominated to move the selection up (see `FailoverMonitor.allows`). */
  private failoverAllows(pair: CandidatePair) {
    return !this.failoverEnabled() || this.failover.allows(pair);
  }

  private failoverHost(): FailoverHost {
    return {
      enabled: () => this.failoverEnabled(),
      monitorsSelection: () => this.linkMonitorEnabled(),
      selected: () => this.nominated,
      pairs: () => this.checkList,
      eligible: (pair) => this.replacesWith(pair),
      iceControlling: () => this.iceControlling,
      thresholds: () => this.failoverThresholds,
      movesSelectionUp: () => this.iceControlling && this.replacesSelection(),
      ping: (pair, signal) => this.pingBackup(pair, signal),
      validated: (pair) => this.validateBackup(pair),
      dropped: (pair) => {
        if (pair !== this.nominated) {
          pair.updateState(CandidatePairState.FAILED);
        }
      },
      changed: () => this.onLinkChanged(),
      recovered: () => this.selection.evaluate(),
    };
  }

  /** The writability of a monitored pair may have changed. */
  private onLinkChanged() {
    this.evaluateFailover();
    this.updateLinkState();
    // Test: tests/ice/selection-controller.test.ts "receiving: a selection that recovers within RECEIVING_SWITCHING_DELAY stays; one that does not moves after it"
    this.switching.evaluate();
  }

  /**
   * Failover (controlling): the selected pair stopped answering, so nominate
   * the best writable backup (`FailoverMonitor.target`) with the next
   * NOMINATION value (see `renominateForFailover`). Its
   * success moves the selection (`replacesSelectedPair`). A controlled agent
   * only follows the peer's nominations.
   *
   * A nomination in flight goes on while its pair is writable. One of a pair
   * that is not would hold the failover back for its whole transaction, so
   * it is given up for a writable backup.
   *
   * A selected pair that only stopped receiving is `SelectionController`'s.
   * @see tests/ice/failover.test.ts "an unanswered nomination of a dead pair does not hold the failover to a writable backup back (renomination %s)"
   * @see tests/ice/failover.test.ts "the selected pair stops answering and receiving: once it has not been receiving for 1 s (from the later of 2.5 s of silence and an unanswered check), the agent moves to the backup that receives, before the pair is unwritable (§15 A)"
   */
  private evaluateFailover() {
    if (
      !this.iceControlling ||
      !this.replacesSelection() ||
      this.state === "closed" ||
      this.state === "failed"
    ) {
      return;
    }
    if (!this.selectionDown()) return;
    const target = this.failover.target();
    const nominating = this.selection.nominatingPair;
    if (nominating) {
      if (
        !target ||
        target === nominating ||
        this.failover.writable(nominating)
      ) {
        return;
      }
      log("give up nomination for failover", nominating.toJSON());
      this.selection.abort();
    }
    if (!target) {
      // Nothing to fail over to: check the failed pairs that outrank the
      // selection now (a path that came back may be one of them).
      this.selection.checkFailedOutranking();
      return;
    }
    log("failover", target.toJSON(), {
      selected: this.nominated?.toJSON(),
      reason: "unwritable",
    });
    this.renominateForFailover();
    this.switchNomination = { pair: target, reason: "failover" };
    this.selection.nominate(target);
  }

  /**
   * The agent's state from the selected pair and the backups (see
   * `linkMonitorEnabled`).
   * `disconnected` while the selected pair is unwritable and no backup is
   * writable; back to the state it replaced only once the selected pair is
   * writable again (it recovered, or the selection moved to a backup); a
   * backup that answers before the selection moved to it keeps the agent
   * `disconnected`. `failed` once the selected pair's consent expired with no
   * writable backup left.
   */
  private updateLinkState() {
    if (!this.linkMonitorEnabled()) return;
    const state = this.state;
    if (
      state !== "connected" &&
      state !== "completed" &&
      state !== "disconnected"
    ) {
      return;
    }
    const selected = this.nominated!;
    const selectedUp =
      this.consent.fresh && !this.failover.knownUnwritable(selected);
    if (selectedUp) {
      // The selected pair answers again, or the selection moved to a
      // backup that answers (a replacement is selected with a fresh
      // response).
      if (state === "disconnected") {
        this.setState(this.stateBeforeDisconnect ?? "connected");
      }
      return;
    }
    if (!this.consent.fresh) {
      // Consent expired: nothing can be sent. Disconnected while a writable
      // backup may still take over within the grace period, else failed.
      if (
        this.consentExpiredGrace !== undefined &&
        this.failover.hasWritableBackup()
      ) {
        if (state !== "disconnected") {
          this.stateBeforeDisconnect = state;
          this.setState("disconnected");
        }
        return;
      }
      log("consent expired without a writable backup");
      this.failConsentExpired();
      return;
    }
    // A writable backup the selection may still move to (the controlling
    // agent's nomination, the controlled agent's peer): not disconnected
    // yet, but not recovered either until the selection moved.
    if (this.failover.hasWritableBackup()) return;
    if (state !== "disconnected") {
      this.stateBeforeDisconnect = state;
      this.setState("disconnected");
    }
  }

  /** See `consentExpiredGrace`. */
  private startConsentExpiredGrace() {
    if (this.consentExpiredGrace !== undefined) return;
    this.consentExpiredGrace = setTimeout(() => {
      this.consentExpiredGrace = undefined;
      if (this.consent.fresh) return;
      const state = this.state;
      if (state === "closed" || state === "failed") return;
      log("consent expired and the selection did not move to a backup");
      this.failConsentExpired();
    }, FAILOVER_CONSENT_EXPIRED_GRACE);
  }

  private clearConsentExpiredGrace() {
    if (this.consentExpiredGrace === undefined) return;
    clearTimeout(this.consentExpiredGrace);
    this.consentExpiredGrace = undefined;
  }

  /** The selected pair's consent expired and no backup took over: the agent fails (an ICE restart recovers). */
  private failConsentExpired() {
    this.clearConsentExpiredGrace();
    this.consent.stop();
    this.failover.reset();
    this.switching.stop();
    this.setState("failed");
  }

  /**
   * Failover: sending on `protocol` (to `remoteAddr`, or on every path of it
   * when undefined: its TURN allocation is lost) failed in a way that says
   * the path is gone (`Protocol.onPathBroken`). The monitored pairs on it are
   * unwritable at once, so the selection fails over without waiting for
   * unanswered checks (libwebrtc drops the connections of a port that is
   * gone).
   */
  private failoverPathBroken(
    protocol: Protocol,
    remoteAddr: Address | undefined,
    error: Error,
  ) {
    if (!this.linkMonitorEnabled()) return;
    if (this.state === "closed" || this.state === "failed") return;
    if (!this.failover.broken(protocol, remoteAddr)) return;
    log("failover path broken", remoteAddr, error);
    // The selected pair's next check comes at the weak interval, so a path
    // that comes back is seen soon.
    this.consent.recheck();
    this.onLinkChanged();
  }

  /** Failover: application data arrived on `protocol` from `addr`. */
  private failoverDataReceived(protocol: Protocol, addr: Address) {
    const selected = this.nominated;
    if (
      selected &&
      selected.protocol === protocol &&
      selected.hasRemoteAddr(addr)
    ) {
      this.failover.received(selected);
      return;
    }
    for (const pair of this.failover.backupPairs) {
      if (pair.protocol === protocol && pair.hasRemoteAddr(addr)) {
        this.failover.received(pair);
        return;
      }
    }
  }

  /**
   * Failover: one check of a backup pair, as libwebrtc pings its
   * connections: no nomination (USE-CANDIDATE / NOMINATION only when the
   * selection moves to it), a single transmission with the consent response
   * timeout. Resolves true when it was answered from the pair's address.
   */
  private async pingBackup(
    pair: CandidatePair,
    signal: AbortSignal,
    options: TransactionRequestOptions = {
      retransmissions: 0,
      responseTimeout:
        pair.rtt === undefined
          ? BACKUP_UNKNOWN_RTT_RESPONSE_TIMEOUT
          : consentResponseTimeoutMs(pair.rtt),
      integrityAlgorithm: this.options.messageIntegrity,
    },
  ) {
    const { iceControlling } = this;
    const request = this.buildRequest({
      nominate: false,
      localUsername: pair.localCandidate.ufrag ?? this.localUsername,
      remoteUsername: this.remoteUsername,
      iceControlling,
      localCandidate: pair.localCandidate,
    });
    pair.requestsSent++;
    const { retransmissionsSent } = pair;
    const startedAt = performance.now();
    try {
      const [, addr] = await pair.protocol.request(
        request,
        pair.remoteAddr,
        ...this.integrityRequestArgs(this.remotePassword, {
          ...options,
          signal: AbortSignal.any([this.remoteChecks.signal, signal]),
        }),
      );
      if (
        signal.aborted ||
        addr[0] !== pair.remoteAddr[0] ||
        addr[1] !== pair.remoteAddr[1]
      ) {
        return false;
      }
      pair.responsesReceived++;
      // The answer to a request sent again does not tell which copy it answers.
      if (pair.retransmissionsSent === retransmissionsSent) {
        pair.recordRoundTrip((performance.now() - startedAt) / 1000);
      }
      return true;
    } catch (error) {
      // 487: repair the role conflict as a check does (RFC 8445 §7.2.5.1).
      if (
        !signal.aborted &&
        isRoleConflict(error) &&
        this.iceControlling === iceControlling
      ) {
        this.switchRole(!iceControlling);
      }
      return false;
    }
  }

  /** A pair checked outside the checklist answered: it is valid now. */
  private validateBackup(pair: CandidatePair) {
    pair.updateState(CandidatePairState.SUCCEEDED);
    if (pair.remoteNominated && !this.iceControlling) pair.nominated = true;
    this.checkComplete(pair);
  }

  /**
   * Controlled agent, after the selection: check once each of `pairs` that is
   * on a TURN relay, outranks the selection and was never checked (one
   * transaction, resent as an ordinary check), paced by Ta. The controlling
   * peer moves the selection, but its checks pass a relay only from an address the agent sent to (a TURN
   * permission, RFC 8656 §9), and a peer that was not told the candidate
   * learns the relay only from a check. The backup checks (`FailoverMonitor`)
   * try one pair per socket at a time, so the peer's unreachable host
   * candidates, which rank first, would keep both agents off a late relay.
   * Test: tests/ice/turn-late-relay.test.ts "$role, $dead unreachable host candidates of the peer: both agents move to the UDP relay"
   * @see tests/pbt/lateRelay/lateRelayProperty.test.ts "both agents move to a late UDP relay whatever unreachable candidates the peer signals"
   */
  private probeRelayPairs(pairs: readonly CandidatePair[]) {
    if (this.iceControlling || this.iceLite || !this.nominated) return;
    for (const pair of pairs) {
      if (this.awaitsProbe(pair)) this.relayProbes.add(pair);
    }
    // Not at once: a pair added for a check of the peer gets a triggered check.
    if (this.relayProbes.size > 0) {
      this.relayProbeTimer ??= setTimeout(() => this.sendRelayProbe(), 0);
    }
  }

  /** See `probeRelayPairs`. */
  private awaitsProbe(pair: CandidatePair) {
    return (
      pair.localCandidate.type === "relay" &&
      pair.requestsSent === 0 &&
      !!this.nominated &&
      this.outranks(pair, this.nominated) &&
      this.replacesWith(pair) &&
      this.checkList.includes(pair)
    );
  }

  private sendRelayProbe() {
    this.relayProbeTimer = undefined;
    if (this.iceControlling || !this.nominated) {
      this.relayProbes.clear();
      return;
    }
    for (const pair of this.relayProbes) {
      this.relayProbes.delete(pair);
      // Checked meanwhile (a backup check, a triggered check).
      if (!this.awaitsProbe(pair)) continue;
      this.relayProbeTimer = setTimeout(
        () => this.sendRelayProbe(),
        RELAY_PROBE_INTERVAL_MS,
      );
      void this.probeRelayPair(pair);
      return;
    }
  }

  private async probeRelayPair(pair: CandidatePair) {
    const answered = await this.pingBackup(
      pair,
      this.remoteChecks.signal,
      this.nominationRequestOptions(pair),
    );
    if (
      answered &&
      !this.iceControlling &&
      this.checkList.includes(pair) &&
      pair.state !== CandidatePairState.SUCCEEDED
    ) {
      this.validateBackup(pair);
    }
  }

  /** Drop the checks `probeRelayPairs` has not sent yet (a restart, close). */
  private clearRelayProbes() {
    if (this.relayProbeTimer !== undefined) clearTimeout(this.relayProbeTimer);
    this.relayProbeTimer = undefined;
    this.relayProbes.clear();
  }

  /**
   * Pair a local candidate gathered after remote candidates arrived (a late
   * TURN allocation, a slow host socket) with them.
   */
  private pairLocalProtocol(protocol: Protocol) {
    // RFC 8445 §8.1.2: once a pair is selected, the check list takes no more
    // Waiting pairs, so a candidate gathered later starts no check. A
    // selection that may still be replaced (semi-aggressive nomination,
    // renomination) takes them: a late TURN/UDP allocation may outrank a
    // TURN/TCP pair selected before it.
    if (this.state === "closed") return;
    const replaceable =
      !!this.nominated && this.iceControlling && this.replacesSelection();
    if ((this.nominated || this.checkListDone) && !replaceable) {
      // Failover (a controlled agent): the new socket may keep a backup.
      const selected = this.nominated;
      if (!selected || !this.failoverEnabled()) return;
      for (const remoteCandidate of this.remoteCandidates) {
        this.tryPair(
          protocol,
          remoteCandidate,
          (pair) =>
            this.replacesWith(pair) && pair.protocol !== selected.protocol,
        );
      }
      return;
    }
    for (const remoteCandidate of this.remoteCandidates) {
      this.tryPair(protocol, remoteCandidate);
    }
  }

  private pairRemoteCandidate = (remoteCandidate: Candidate) => {
    for (const protocol of this.protocols) {
      this.tryPair(protocol, remoteCandidate);
    }
    this.openUncoveredPath(remoteCandidate);
  };

  /** A connectivity check from this agent (`buildCheckRequest`). */
  private buildRequest(params: Omit<CheckRequestParams, "tieBreaker">) {
    return buildCheckRequest({
      ...params,
      // Without negotiated renomination the peer may not know NOMINATION.
      nominate:
        params.nominate ||
        (params.nomination !== undefined && !this.negotiatedRenomination()),
      tieBreaker: this.tieBreaker,
    });
  }

  private pruneTcpConnections(selectedPair: CandidatePair) {
    for (const protocol of this.protocols) {
      if (protocol.localCandidate?.transport.toLowerCase() !== "tcp") {
        continue;
      }

      if (
        "pruneForSelection" in protocol &&
        typeof protocol.pruneForSelection === "function"
      ) {
        void protocol.pruneForSelection(
          protocol === selectedPair.protocol
            ? selectedPair.remoteAddr
            : undefined,
        );
      }
    }
  }

  private respondError(
    request: Message,
    addr: Address,
    protocol: Protocol,
    errorCode: [number, string],
    /**
     * The password of the local ufrag the request is addressed to: a check
     * for a staged (provisional) generation is verified with its password.
     */
    localPassword = this.localPassword,
  ) {
    const response = new Message(
      request.messageMethod,
      classes.ERROR,
      request.transactionId,
    );
    response
      .setAttribute("ERROR-CODE", errorCode)
      .addIntegrity(
        this.stunKeys.get(localPassword),
        responseIntegrityMode(request),
      )
      .addFingerprint();
    protocol.sendStun(response, addr).catch((e) => {
      log("sendStun error", e);
    });
  }
}

/** Ta (ms): the spacing of the checks of `probeRelayPairs`. */
const RELAY_PROBE_INTERVAL_MS = 20;

/** Replaced remote ufrags remembered to recognise their late checks. */
const RETIRED_REMOTE_USERNAMES_MAX = 4;
