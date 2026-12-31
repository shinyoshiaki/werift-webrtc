/**
 * `node:timers/promises` on the global `setTimeout`, which fake timers
 * replace (the module itself is not faked): the pacing of the checks then
 * runs in virtual time too. Use it in the test file:
 *
 *   vi.mock("node:timers/promises", () => import("./virtualTimersPromises"));
 */
const sleep = <T>(
  ms?: number,
  value?: T,
  { signal }: { signal?: AbortSignal } = {},
) =>
  new Promise<T>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve(value as T);
    }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });

export { sleep as setTimeout };
