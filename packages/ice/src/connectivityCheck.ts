// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { TCP_CHECK_RESPONSE_TIMEOUT_MS } from "./stun/const";

/**
 * Pacing interval (Ta) werift actually uses for connectivity checks: the
 * scheduling loop starts at most one check per 20 ms (`ice.ts` and
 * `failover.ts`). The repeated checks of a checklist keep the same rate.
 */
export const CONNECTIVITY_CHECK_TA_MS = 20;
/** Default time between two checks of one UDP pair (pion/ice uses 200 ms too). */
export const CONNECTIVITY_CHECK_INTERVAL_MS = 200;
/** Default time a UDP pair is checked without an answer before it fails. */
export const CONNECTIVITY_CHECK_TIMEOUT_MS = 7_500;
/** Largest configurable `intervalMs` / `timeoutMs`; larger values are clamped. */
export const CONNECTIVITY_CHECK_MAX_TIMEOUT_MS = 60_000;
/** Margin of the replay cache TTL for the network delay of the last request. */
export const CONNECTIVITY_CHECK_REPLAY_CACHE_MARGIN_MS = 30_000;

/**
 * Timing of UDP connectivity checks (`IceOptions.connectivityCheckTiming`).
 * Every field is optional; an unset or invalid value (not a positive finite
 * number) keeps the default, and values above 60_000 are clamped to it.
 */
export interface ConnectivityCheckTimingOptions {
  /**
   * Milliseconds between two checks of one pair. Defaults to 200. The
   * interval is never shorter than 20 ms × the pairs still being checked, so
   * a checklist repeats about one check per 20 ms, however many pairs it has.
   */
  intervalMs?: number;
  /**
   * Milliseconds a pair is checked without an answer before it fails.
   * Defaults to 7500. An answer to any of the checks sent in that time is
   * accepted, so it is also the largest RTT a pair can have.
   */
  timeoutMs?: number;
}

/** The timing of the checks of one pair. */
export interface ConnectivityCheckTiming {
  /** Undefined: the check is sent once (ICE-TCP). */
  intervalMs?: number;
  timeoutMs: number;
}

function boundedMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(value, CONNECTIVITY_CHECK_MAX_TIMEOUT_MS)
    : fallback;
}

/**
 * The timing of the connectivity checks of a pair, shared by the live and
 * the provisional checklist. A UDP pair is checked at a fixed interval, as
 * libwebrtc and pion/ice do, not with the exponential backoff of RFC 8445
 * §14.3: a path that opens late or loses a burst is found within one
 * interval. `load` (the Waiting and In-Progress pairs of the checklist)
 * stretches the interval, so the rate of the whole checklist keeps the
 * bound that the RFC's `Ta × load` term is for. TCP sends once: the
 * connection retransmits by itself.
 */
export function connectivityCheckTiming({
  transport,
  load,
  config,
}: {
  /** Candidate transport, e.g. `"udp"` or `"tcp"` (case-insensitive). */
  transport: string;
  load: number;
  config?: ConnectivityCheckTimingOptions;
}): ConnectivityCheckTiming {
  if (transport.toLowerCase() === "tcp") {
    return { timeoutMs: TCP_CHECK_RESPONSE_TIMEOUT_MS };
  }
  return {
    intervalMs: Math.max(
      boundedMs(config?.intervalMs, CONNECTIVITY_CHECK_INTERVAL_MS),
      CONNECTIVITY_CHECK_TA_MS * load,
    ),
    timeoutMs: boundedMs(config?.timeoutMs, CONNECTIVITY_CHECK_TIMEOUT_MS),
  };
}

/**
 * TTL (ms) of the SPED Binding Response replay cache: the longest time any
 * configuration repeats one request (a nomination), plus a margin. It does
 * not depend on the receiver's own timing, because the peer that repeats the
 * request has its own.
 */
export const CONNECTIVITY_CHECK_REPLAY_CACHE_TTL_MS =
  CONNECTIVITY_CHECK_MAX_TIMEOUT_MS + CONNECTIVITY_CHECK_REPLAY_CACHE_MARGIN_MS;
