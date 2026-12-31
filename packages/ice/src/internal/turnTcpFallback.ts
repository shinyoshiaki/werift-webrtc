/** `setTimeout` runs a longer delay after 1 ms instead. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** `IceOptions.turnTcpFallbackDelayMs` when it is unset. */
export const DEFAULT_TURN_TCP_FALLBACK_DELAY_MS = 500;

/**
 * The delay of the TCP fallback, or undefined when it waits for the UDP
 * failure: `turnTcpFallbackDelayMs` is `false`, or it is unset with
 * `nomination: "regular"`, which could not leave a TCP relay selected before
 * a slower UDP one. A negative or non-finite value, or one longer than a
 * timer can wait, counts as unset.
 */
export function resolveTurnTcpFallbackDelay({
  turnTcpFallbackDelayMs: delayMs,
  nomination,
}: {
  turnTcpFallbackDelayMs?: number | false;
  nomination?: string;
}) {
  if (delayMs === false) return undefined;
  if (
    delayMs !== undefined &&
    Number.isFinite(delayMs) &&
    delayMs >= 0 &&
    delayMs <= MAX_TIMER_DELAY_MS
  ) {
    return delayMs;
  }
  return nomination === "regular"
    ? undefined
    : DEFAULT_TURN_TCP_FALLBACK_DELAY_MS;
}

export type TurnRaceResult<T> =
  /**
   * The first attempt that succeeded. `udp` is present when that was TCP and
   * the UDP attempt goes on (`continueUdp`): it gives the UDP allocation, or
   * undefined when UDP failed or `signal` aborted, and never rejects.
   */
  | { type: "allocated"; allocation: T; udp?: Promise<T | undefined> }
  /** Every attempt failed; `tcp` is absent when TCP was never tried. */
  | { type: "failed"; udp: unknown; tcp?: { error: unknown } }
  /** `signal` aborted first. */
  | { type: "cancelled" };

/**
 * Allocate on one TURN server over UDP and, `tcpDelayMs` later (at once when
 * UDP fails earlier), also over TCP. The first success is the result.
 *
 * - UDP first: TCP is aborted, and released if it succeeded all the same.
 * - TCP first: with `continueUdp` the UDP attempt goes on, and its success is
 *   a second allocation beside the TCP one; otherwise UDP is aborted (and
 *   released) likewise.
 * - TCP is attempted at most once, and never with `tcpDelayMs` undefined.
 * - A failed attempt waits for the other one still running.
 * - Aborting `signal` settles the race and aborts every running attempt at
 *   once, also a UDP attempt that goes on after TCP.
 * - The result does not wait for an aborted attempt to end (a DNS lookup
 *   cannot be interrupted); its late failure is ignored.
 *
 * @see tests/pbt/turnTcpFallback/turnTcpFallbackProperty.test.ts
 */
export function raceTurnTcpFallback<T>({
  attempt,
  release,
  tcpDelayMs,
  continueUdp,
  signal,
}: {
  attempt: (transport: "udp" | "tcp", signal: AbortSignal) => Promise<T>;
  /** Close an allocation that is not part of the result. */
  release: (allocation: T) => void;
  tcpDelayMs: number | undefined;
  /** Keep the UDP attempt running after TCP succeeded. */
  continueUdp: boolean;
  signal: AbortSignal;
}): Promise<TurnRaceResult<T>> {
  if (signal.aborted) return Promise.resolve({ type: "cancelled" });

  return new Promise((resolve) => {
    const running = new Map<"udp" | "tcp", AbortController>();
    const errors = new Map<"udp" | "tcp", unknown>();
    let ended = false;
    let tcpStarted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Set once TCP is the result and UDP goes on. */
    let resolveUdp: ((allocation: T | undefined) => void) | undefined;

    // Synchronous: no other outcome can come between the decision and the
    // cancellation of what is not used.
    const end = () => {
      ended = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      for (const controller of running.values()) controller.abort();
      running.clear();
    };
    const settle = (result: TurnRaceResult<T>) => {
      end();
      resolve(result);
    };
    const settleUdp = (allocation: T | undefined) => {
      end();
      resolveUdp?.(allocation);
    };
    const cancel = () =>
      resolveUdp ? settleUdp(undefined) : settle({ type: "cancelled" });

    const succeeded = (transport: "udp" | "tcp", allocation: T) => {
      if (ended) {
        release(allocation);
        return;
      }
      running.delete(transport);
      if (resolveUdp) {
        settleUdp(allocation);
      } else if (transport === "tcp" && continueUdp && running.has("udp")) {
        const udp = new Promise<T | undefined>((resolveLater) => {
          resolveUdp = resolveLater;
        });
        resolve({ type: "allocated", allocation, udp });
      } else {
        settle({ type: "allocated", allocation });
      }
    };
    const failed = (transport: "udp" | "tcp", error: unknown) => {
      if (ended) return;
      running.delete(transport);
      if (resolveUdp) {
        settleUdp(undefined);
        return;
      }
      errors.set(transport, error);
      startTcp();
      if (running.size > 0) return;
      settle({
        type: "failed",
        udp: errors.get("udp"),
        ...(errors.has("tcp") ? { tcp: { error: errors.get("tcp") } } : {}),
      });
    };
    const start = (transport: "udp" | "tcp") => {
      const controller = new AbortController();
      running.set(transport, controller);
      attempt(transport, controller.signal).then(
        (allocation) => succeeded(transport, allocation),
        (error) => failed(transport, error),
      );
    };
    const startTcp = () => {
      if (tcpStarted || tcpDelayMs === undefined) return;
      tcpStarted = true;
      clearTimeout(timer);
      start("tcp");
    };

    signal.addEventListener("abort", cancel, { once: true });
    start("udp");
    if (tcpDelayMs === 0) startTcp();
    else if (tcpDelayMs !== undefined) timer = setTimeout(startTcp, tcpDelayMs);
  });
}
