import { setMaxListeners } from "node:events";

const WINDOW_EVENT_METHODS = [
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
] as const;

/**
 * The window events one `installPolyfill()` adds: `addEventListener` /
 * `removeEventListener` / `dispatchEvent` of an `EventTarget` owned by this
 * install, on a `window` that has no `addEventListener`. Browser code registers
 * `beforeunload` there. Node.js has no page
 * unload, so nothing dispatches `beforeunload` on its own: the application
 * calls `window.dispatchEvent(new Event("beforeunload"))` when it exits.
 *
 * `uninstall()` restores the window's own properties and drops the
 * `EventTarget` with its listeners.
 */
export class WindowEventsPolyfill {
  private readonly window: object;
  private readonly previous = new Map<string, PropertyDescriptor | undefined>();
  private installed = false;

  constructor(window: object) {
    this.window = window;
  }

  /** Installs unless the window already has `addEventListener`. */
  install() {
    const current = (this.window as { addEventListener?: unknown })
      .addEventListener;
    if (typeof current === "function") {
      return;
    }
    const events = new EventTarget();
    // A browser window has no listener limit; browser code that adds a
    // `beforeunload` listener per session must not trigger Node.js's
    // MaxListenersExceededWarning.
    setMaxListeners(0, events);
    for (const key of WINDOW_EVENT_METHODS) {
      this.previous.set(key, Object.getOwnPropertyDescriptor(this.window, key));
    }
    this.installed = true;
    for (const key of WINDOW_EVENT_METHODS) {
      // Allowed monkey-patch (root AGENTS.md): the polyfill installs the
      // window event methods browser code expects on the global `window`.
      Object.defineProperty(this.window, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: events[key].bind(events),
      });
    }
  }

  uninstall() {
    if (!this.installed) return;
    this.installed = false;
    for (const key of WINDOW_EVENT_METHODS) {
      const descriptor = this.previous.get(key);
      if (descriptor) {
        // Allowed monkey-patch (root AGENTS.md): the polyfill restores a global.
        Object.defineProperty(this.window, key, descriptor);
      } else {
        delete (this.window as Record<string, unknown>)[key];
      }
    }
    this.previous.clear();
  }
}
