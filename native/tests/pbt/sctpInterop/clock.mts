import { nextTick } from "process";
import { vi } from "vitest";

const realSetImmediate = globalThis.setImmediate;

/** Lets every microtask and `nextTick` callback queued so far run. */
const microtasks = () =>
  new Promise<void>((resolve) => realSetImmediate(() => nextTick(resolve)));

class VirtualTimeout {
  readonly clock: VirtualClock;
  readonly callback: () => void;
  readonly delay: number;
  at = 0;
  order = 0;

  constructor(clock: VirtualClock, callback: () => void, delay: number) {
    this.clock = clock;
    this.callback = callback;
    this.delay = delay;
    this.refresh();
  }
  refresh() {
    this.at = this.clock.now + this.delay;
    this.order = this.clock.nextOrder++;
    this.clock.timers.add(this);
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}

/**
 * The timers, immediates, `Date.now()` and `performance.now()` of one run, in
 * the order of Node's event loop: one timer at a time with its microtasks,
 * then the immediates of that turn, all at the same virtual millisecond.
 * (Vitest's fake timers run an immediate set by a timer 1 ms late.)
 */
export class VirtualClock {
  now = 0;
  nextOrder = 0;
  readonly timers = new Set<VirtualTimeout>();
  private immediates = new Set<{ callback: () => void }>();

  install(start: number) {
    vi.stubGlobal("setTimeout", (callback: () => void, delay = 0) => {
      const whole = Math.trunc(Number(delay));
      return new VirtualTimeout(this, callback, whole >= 1 ? whole : 1);
    });
    vi.stubGlobal("clearTimeout", (timer?: VirtualTimeout) => {
      if (timer) this.timers.delete(timer);
    });
    vi.stubGlobal("setImmediate", (callback: () => void) => {
      const immediate = { callback };
      this.immediates.add(immediate);
      return immediate;
    });
    vi.stubGlobal("clearImmediate", (immediate: { callback: () => void }) => {
      this.immediates.delete(immediate);
    });
    vi.spyOn(Date, "now").mockImplementation(() => start + this.now);
    vi.spyOn(performance, "now").mockImplementation(() => 1_000 + this.now);
  }

  uninstall() {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }

  /** The rest of an event-loop turn: microtasks, then the immediates. */
  async endTurn() {
    await microtasks();
    while (this.immediates.size > 0) {
      const turn = this.immediates;
      this.immediates = new Set();
      for (const immediate of turn) {
        // clearImmediate() of one in this batch.
        if (!turn.has(immediate)) continue;
        immediate.callback();
        await microtasks();
      }
    }
  }

  private earliest(): VirtualTimeout | undefined {
    let first: VirtualTimeout | undefined;
    for (const timer of this.timers) {
      if (
        !first ||
        timer.at < first.at ||
        (timer.at === first.at && timer.order < first.order)
      ) {
        first = timer;
      }
    }
    return first;
  }

  /** When the next timer is due. */
  get nextTimerAt(): number {
    return this.earliest()?.at ?? Number.POSITIVE_INFINITY;
  }

  /** It is `at` now; runs the timer due first, if it is due by then. */
  async runTimerAt(at: number) {
    if (at < this.now) throw new Error("the clock must not go back");
    this.now = at;
    const timer = this.earliest();
    if (!timer || timer.at > at) return;
    this.timers.delete(timer);
    timer.callback();
    await this.endTurn();
  }
}
