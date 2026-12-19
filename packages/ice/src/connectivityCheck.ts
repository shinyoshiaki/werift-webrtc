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
/** Upper bound of the doubled RTO of one connectivity check transaction. */
export const CONNECTIVITY_CHECK_RTO_MAX_MS = 2000;
/** Retransmissions of a UDP connectivity check (initial send + 4 = 5). */
export const CONNECTIVITY_CHECK_RETRANSMISSIONS = 4;

/**
 * Tuning of UDP connectivity check RTOs (`IceOptions.connectivityCheckRto`).
 * Every field is optional; an unset or invalid value keeps the default.
 */
export interface ConnectivityCheckRtoOptions {
  /**
   * Initial response timeout in milliseconds. When set it replaces the
   * RFC 8445 §14.3 formula (and the RTT term), then is capped at `maxMs`.
   * The default is `max(500, 20 × load, 2 × RTT + 200)` capped at `maxMs`.
   * Values below 500 are allowed for tests and unusual environments; RFC
   * 8445 §14.3 requires at least 500 ms for a normal ICE agent.
   */
  initialMs?: number;
  /**
   * Upper bound in milliseconds of the doubled response timeout (RFC 8489
   * Rm equivalent). Defaults to 2000. Also caps the initial timeout.
   */
  maxMs?: number;
  /** Retransmissions after the initial send; defaults to 4. */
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

function positiveFinite(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function retransmissionsOf(config?: ConnectivityCheckRtoOptions) {
  const value = config?.retransmissions;
  return value !== undefined && Number.isInteger(value) && value >= 0
    ? value
    : CONNECTIVITY_CHECK_RETRANSMISSIONS;
}

function maxTimeoutOf(config?: ConnectivityCheckRtoOptions) {
  return positiveFinite(config?.maxMs) ?? CONNECTIVITY_CHECK_RTO_MAX_MS;
}

/**
 * Pure policy of the response timeout and retransmissions of a connectivity
 * check, shared by the live checklist and the provisional checklist (RFC 8445
 * §14.3). TCP sends once with the TCP response timeout; UDP starts at
 * `MAX(500ms, Ta × load, 2 × RTT + 200ms)`, capped at `maxMs`, and doubles the
 * wait up to `maxMs` for each of the 4 retransmissions.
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

  const maxResponseTimeout = maxTimeoutOf(config);
  const retransmissions = retransmissionsOf(config);
  const normalizedLoad =
    Number.isFinite(load) && load > 0 ? Math.floor(load) : 0;
  const loadBased = CONNECTIVITY_CHECK_TA_MS * normalizedLoad;
  const rttBased =
    pairRtt !== undefined && Number.isFinite(pairRtt) && pairRtt > 0
      ? Math.round(pairRtt * 1000 * 2 + 200)
      : 0;
  const computedInitial = Math.max(
    CONNECTIVITY_CHECK_RTO_MIN_MS,
    loadBased,
    rttBased,
  );
  const initial = positiveFinite(config?.initialMs) ?? computedInitial;
  return {
    retransmissions,
    responseTimeout: Math.min(initial, maxResponseTimeout),
    maxResponseTimeout,
  };
}

/** Total wait (ms) of a transaction: the sum of the initial wait and every retransmission wait. */
export function connectivityCheckLifetimeMs(
  options: Pick<
    ConnectivityCheckTransactionOptions,
    "retransmissions" | "responseTimeout" | "maxResponseTimeout"
  >,
): number {
  let delay = options.responseTimeout;
  let total = 0;
  for (let attempt = 0; attempt <= options.retransmissions; attempt++) {
    total += delay;
    delay = Math.min(delay * 2, options.maxResponseTimeout);
  }
  return total;
}

/**
 * Maximum lifetime (ms) a connectivity check transaction can last under
 * `config`: the worst case when the initial timeout reaches its cap, and at
 * least the single TCP check timeout. The SPED Binding Response replay cache
 * keeps entries this long so a retransmission that arrives near the end of a
 * transaction is still answered with the same bytes.
 */
export function connectivityCheckMaxLifetimeMs(
  config?: ConnectivityCheckRtoOptions,
): number {
  const maxResponseTimeout = maxTimeoutOf(config);
  const configuredInitial = positiveFinite(config?.initialMs);
  const initial = Math.min(
    maxResponseTimeout,
    configuredInitial ?? maxResponseTimeout,
  );
  const udp = connectivityCheckLifetimeMs({
    retransmissions: retransmissionsOf(config),
    responseTimeout: initial,
    maxResponseTimeout,
  });
  return Math.max(udp, TCP_CHECK_RESPONSE_TIMEOUT_MS);
}
