/** `setTimeout` runs a longer delay after 1 ms instead. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * `IceOptions.turnTcpFallbackDelayMs` when it is usable; undefined (the TCP
 * fallback waits for the UDP failure) when unset, negative, not finite or
 * longer than a timer can wait.
 */
export function normalizeTurnTcpFallbackDelay(delayMs: number | undefined) {
  return delayMs !== undefined &&
    Number.isFinite(delayMs) &&
    delayMs >= 0 &&
    delayMs <= MAX_TIMER_DELAY_MS
    ? delayMs
    : undefined;
}

export type TurnRaceResult<T> =
  /** The first attempt that succeeded. */
  | { type: "allocated"; allocation: T }
  /** Every attempt failed; `tcp` is absent when TCP was never tried. */
  | { type: "failed"; udp: unknown; tcp?: { error: unknown } }
  /** `signal` aborted first. */
  | { type: "cancelled" };

/**
 * Allocate on one TURN server over UDP and, `tcpDelayMs` later (at once when
 * UDP fails earlier), also over TCP. The first success is the result; the
 * other attempt is aborted, and released if it succeeded all the same.
 *
 * - TCP is attempted at most once, and never with `tcpDelayMs` undefined.
 * - A failed attempt waits for the other one still running.
 * - Aborting `signal` settles the race and aborts both attempts at once.
 * - The result does not wait for an aborted attempt to end (a DNS lookup
 *   cannot be interrupted); its late failure is ignored.
 *
 * @see tests/pbt/turnTcpFallback/turnTcpFallbackProperty.test.ts
 */
export function raceTurnTcpFallback<T>({
  attempt,
  release,
  tcpDelayMs,
  signal,
}: {
  attempt: (transport: "udp" | "tcp", signal: AbortSignal) => Promise<T>;
  /** Close an allocation that is not the result. */
  release: (allocation: T) => void;
  tcpDelayMs: number | undefined;
  signal: AbortSignal;
}): Promise<TurnRaceResult<T>> {
  if (signal.aborted) return Promise.resolve({ type: "cancelled" });

  return new Promise((resolve) => {
    const running = new Map<"udp" | "tcp", AbortController>();
    const errors = new Map<"udp" | "tcp", unknown>();
    let settled = false;
    let tcpStarted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    // Synchronous: no other outcome can come between the decision and the
    // cancellation of what lost.
    const settle = (result: TurnRaceResult<T>) => {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      for (const controller of running.values()) controller.abort();
      running.clear();
      resolve(result);
    };
    const cancel = () => settle({ type: "cancelled" });

    const start = (transport: "udp" | "tcp") => {
      const controller = new AbortController();
      running.set(transport, controller);
      attempt(transport, controller.signal).then(
        (allocation) => {
          if (settled) {
            release(allocation);
            return;
          }
          running.delete(transport);
          settle({ type: "allocated", allocation });
        },
        (error) => {
          if (settled) return;
          running.delete(transport);
          errors.set(transport, error);
          startTcp();
          if (running.size > 0) return;
          settle({
            type: "failed",
            udp: errors.get("udp"),
            ...(errors.has("tcp") ? { tcp: { error: errors.get("tcp") } } : {}),
          });
        },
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
