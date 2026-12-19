import { TCP_CHECK_RESPONSE_TIMEOUT_MS } from "./stun/const";
import type { TransactionRequestOptions } from "./types/model";

/**
 * Pacing interval (Ta) werift actually uses for connectivity checks: the
 * scheduling loop sends at most one check per 20 ms (`ice.ts` and
 * `failover.ts`). RFC 8445 §14.2 defaults Ta to 50 ms, but its §14.3 RTO
 * formula uses the agent's own Ta.
 */
export const CONNECTIVITY_CHECK_TA_MS = 20;
/** RFC 8445 §14.3: an ICE connectivity check RTO must not be below 500 ms. */
export const CONNECTIVITY_CHECK_RTO_MIN_MS = 500;
/** Default upper bound of the doubled RTO of one connectivity check transaction. */
export const CONNECTIVITY_CHECK_RTO_MAX_MS = 2000;
/** Retransmissions of a UDP connectivity check (initial send + 4 = 5). */
export const CONNECTIVITY_CHECK_RETRANSMISSIONS = 4;
/**
 * Practical upper bound of configured RTO timer values (`initialMs` /
 * `maxMs`) and the RTT term in ms. Larger finite values are clamped to this.
 * The RFC 8445 §14.3 load floor is handled separately below and is not
 * reduced by this configured timer bound.
 */
export const CONNECTIVITY_CHECK_MAX_TIMER_MS = 10_000;
/**
 * Node.js maximum delay of one setTimeout (2^31 - 1 ms, about 24.8 days).
 * A larger timer value would overflow and fire after 1 ms, so computed RTO
 * values are bounded by this numeric safety limit rather than by a checklist
 * pair-count cap.
 */
export const CONNECTIVITY_CHECK_TIMER_SAFETY_MAX_MS = 2 ** 31 - 1;
/**
 * Largest checklist load (Waiting + In-Progress pairs) whose `Ta × load`
 * RFC 8445 §14.3 load floor still fits in one Node timer. Every realistic
 * checklist is far below this number; up to this bound the load floor is
 * kept exactly (no arbitrary pair cap).
 */
export const CONNECTIVITY_CHECK_MAX_LOAD_PAIRS = Math.floor(
  CONNECTIVITY_CHECK_TIMER_SAFETY_MAX_MS / CONNECTIVITY_CHECK_TA_MS,
);
/**
 * RFC load-based initial RTO at that timer safety bound
 * (2,147,483,640 ms, rounded down to a whole Ta step).
 */
export const CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS =
  CONNECTIVITY_CHECK_TA_MS * CONNECTIVITY_CHECK_MAX_LOAD_PAIRS;
/**
 * Practical upper bound of configured retransmissions. Values outside the
 * integer range 0..8 keep the default of 4, so the lifetime loops stay
 * bounded and constant-time even for Number.MAX_SAFE_INTEGER / 2^53 inputs.
 */
export const CONNECTIVITY_CHECK_MAX_RETRANSMISSIONS = 8;
/**
 * Extra margin on the SPED Binding Response replay cache TTL for network
 * delay and independent or different peer retransmission schedules.
 */
export const CONNECTIVITY_CHECK_REPLAY_CACHE_MARGIN_MS = 30_000;

/**
 * Tuning of UDP connectivity check RTOs (`IceOptions.connectivityCheckRto`).
 * Every field is optional; an unset or invalid value keeps the default.
 */
export interface ConnectivityCheckRtoOptions {
  /**
   * Initial response timeout in milliseconds. When set it replaces the
   * RFC 8445 §14.3 formula (and the RTT term), then is capped at `maxMs`.
   * The default is `max(500, 20 × load, 2 × RTT + 200)`; the load term is a
   * lower bound not reduced by `maxMs` and kept exactly for every real
   * checklist load up to the Node timer safety bound (107,374,182 pairs;
   * 2,147,483,640 ms), while the RTT term is capped at `maxMs`. Finite
   * values are clamped to 10_000 ms; values below 500 are allowed for tests
   * and unusual environments.
   */
  initialMs?: number;
  /**
   * Upper bound in milliseconds of the doubled response timeout (RFC 8489
   * Rm equivalent). Defaults to 2000. Caps the RTT term and an explicit
   * `initialMs`; the effective RTO cap is raised to the initial value when
   * the RFC load floor requires a larger initial RTO. Finite values are
   * clamped to 10_000 ms.
   */
  maxMs?: number;
  /**
   * Retransmissions after the initial send; integer 0..8, defaults to 4.
   * Out-of-range or non-integer values keep the default.
   */
  retransmissions?: number;
}

/** The transaction options of one connectivity check. */
export interface ConnectivityCheckTransactionOptions {
  retransmissions: number;
  responseTimeout: number;
  maxResponseTimeout: number;
}

/** Inputs of {@link connectivityCheckTransactionOptions}. */
export interface ConnectivityCheckPolicyInput {
  /** Candidate transport, e.g. `"udp"` or `"tcp"` (case-insensitive). */
  transport: string;
  /** Pair RTT in seconds (`CandidatePair.rtt`), when a previous check measured it. */
  pairRtt?: number;
  /** Number of pairs of the checklist in Waiting or In-Progress. */
  load: number;
  /** `IceOptions.connectivityCheckRto`. */
  config?: ConnectivityCheckRtoOptions;
}

/** Positive finite timer value clamped to the practical maximum. */
function boundedTimer(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(value, CONNECTIVITY_CHECK_MAX_TIMER_MS)
    : undefined;
}

function boundedRetransmissions(value: number | undefined): number {
  return value !== undefined &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= CONNECTIVITY_CHECK_MAX_RETRANSMISSIONS
    ? value
    : CONNECTIVITY_CHECK_RETRANSMISSIONS;
}

function maxTimeoutOf(config?: ConnectivityCheckRtoOptions) {
  return boundedTimer(config?.maxMs) ?? CONNECTIVITY_CHECK_RTO_MAX_MS;
}

/**
 * Pure policy of the response timeout and retransmissions of a connectivity
 * check, shared by the live checklist and the provisional checklist (RFC 8445
 * §14.3). TCP sends once with the TCP response timeout; UDP starts at
 * `MAX(500ms, Ta × load, min(maxMs, 2 × RTT + 200ms))` (the load floor is not
 * reduced by maxMs and is kept exactly up to the Node timer safety bound),
 * and doubles the wait up to the effective max for each configured
 * retransmission. All inputs are bounded and every loop over retransmissions
 * is at most 8 iterations. Above MAX_LOAD_PAIRS (an unreachable pair count
 * for any real process) or for Infinity, the load term saturates at the
 * timer safety maximum so extreme numeric input stays finite.
 */
export function connectivityCheckTransactionOptions({
  transport,
  pairRtt,
  load,
  config,
}: ConnectivityCheckPolicyInput): ConnectivityCheckTransactionOptions {
  if (transport.toLowerCase() === "tcp") {
    return {
      retransmissions: 0,
      responseTimeout: TCP_CHECK_RESPONSE_TIMEOUT_MS,
      maxResponseTimeout: TCP_CHECK_RESPONSE_TIMEOUT_MS,
    };
  }

  const maxResponseTimeoutBase = maxTimeoutOf(config);
  const retransmissions = boundedRetransmissions(config?.retransmissions);
  const normalizedLoad =
    load === Number.POSITIVE_INFINITY
      ? CONNECTIVITY_CHECK_MAX_LOAD_PAIRS
      : Number.isFinite(load) && load > 0
        ? Math.min(Math.floor(load), CONNECTIVITY_CHECK_MAX_LOAD_PAIRS)
        : 0;
  const loadBased = Math.max(
    CONNECTIVITY_CHECK_RTO_MIN_MS,
    CONNECTIVITY_CHECK_TA_MS * normalizedLoad,
  );
  const rttRaw =
    pairRtt !== undefined && Number.isFinite(pairRtt) && pairRtt > 0
      ? pairRtt * 1000 * 2 + 200
      : 0;
  const rttBased = Math.min(
    CONNECTIVITY_CHECK_MAX_TIMER_MS,
    maxResponseTimeoutBase,
    rttRaw,
  );
  const computedInitial = Math.max(loadBased, rttBased);
  const configuredInitial = boundedTimer(config?.initialMs);
  const responseTimeout =
    configuredInitial !== undefined
      ? Math.min(configuredInitial, maxResponseTimeoutBase)
      : computedInitial;
  return {
    retransmissions,
    responseTimeout,
    // The cap never drops below the initial wait (RFC load floor may exceed
    // the configured/default cap).
    maxResponseTimeout: Math.max(maxResponseTimeoutBase, responseTimeout),
  };
}

/** Finite positive lifetime input clamped to the maximum supported load RTO. */
function boundedLifetimeTimer(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(value, CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS)
    : 0;
}

/**
 * Total wait (ms) of a transaction: the sum of the initial wait and every
 * retransmission wait. Inputs are bounded to the policy limits (including
 * the maximum supported load RTO), so the loop runs at most 9 times
 * regardless of the values passed.
 */
export function connectivityCheckLifetimeMs(
  options: Pick<
    ConnectivityCheckTransactionOptions,
    "retransmissions" | "responseTimeout" | "maxResponseTimeout"
  >,
): number {
  const retransmissions = boundedRetransmissions(options.retransmissions);
  const responseTimeout = boundedLifetimeTimer(options.responseTimeout);
  const maxResponseTimeout = Math.max(
    responseTimeout,
    boundedLifetimeTimer(options.maxResponseTimeout),
  );
  let delay = responseTimeout;
  let total = 0;
  for (let attempt = 0; attempt <= retransmissions; attempt++) {
    total += delay;
    delay = Math.min(delay * 2, maxResponseTimeout);
  }
  return total;
}

/**
 * Maximum lifetime (ms) a connectivity check transaction can last under a
 * local `config`, including the RFC load floor (which can raise the initial
 * timeout up to the Node timer safety maximum when no explicit `initialMs`
 * is set) and at least the single TCP check timeout.
 */
export function connectivityCheckMaxLifetimeMs(
  config?: ConnectivityCheckRtoOptions,
): number {
  const maxResponseTimeoutBase = maxTimeoutOf(config);
  const configuredInitial = boundedTimer(config?.initialMs);
  const initial =
    configuredInitial !== undefined
      ? Math.min(configuredInitial, maxResponseTimeoutBase)
      : CONNECTIVITY_CHECK_LOAD_RTO_MAX_MS;
  const maxResponseTimeout = Math.max(maxResponseTimeoutBase, initial);
  const udp = connectivityCheckLifetimeMs({
    retransmissions: boundedRetransmissions(config?.retransmissions),
    responseTimeout: initial,
    maxResponseTimeout,
  });
  return Math.max(udp, TCP_CHECK_RESPONSE_TIMEOUT_MS);
}

/**
 * Fixed TTL (ms) of the SPED Binding Response replay cache, independent of
 * the receiving agent's own RTO config: the longest schedule any valid peer
 * configuration can produce (9 sends × the 2,147,483,640 ms timer safety
 * bound) plus a margin for network delay and different peer schedules. It is
 * derived from the policy bounds only, so a receiver with a short schedule
 * still keeps the exact response bytes for a peer that retransmits on the
 * default or a heavily loaded schedule.
 */
export function connectivityCheckReplayCacheTtlMs(): number {
  return (
    connectivityCheckMaxLifetimeMs({
      maxMs: CONNECTIVITY_CHECK_MAX_TIMER_MS,
      retransmissions: CONNECTIVITY_CHECK_MAX_RETRANSMISSIONS,
    }) + CONNECTIVITY_CHECK_REPLAY_CACHE_MARGIN_MS
  );
}
