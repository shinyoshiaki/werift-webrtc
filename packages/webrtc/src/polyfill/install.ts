import { RTCDataChannel, RTCErrorEvent } from "../dataChannel";
import {
  MediaStream,
  MediaStreamTrack,
  RTCRtpReceiver,
  RTCRtpSender,
  RTCRtpTransceiver,
} from "../media";
import { OverconstrainedError } from "../overconstrainedError";
import {
  RTCDataChannelEvent,
  type RTCPeerConnectionConfig,
  RTCPeerConnectionIceErrorEvent,
  RTCTrackEvent,
} from "../peerConnection";
import { RTCSessionDescription } from "../sdp";
import { RTCDtlsTransport, RTCError } from "../transport/dtls";
import { RTCIceCandidate, RTCIceTransport } from "../transport/ice";
import * as browserIdentity from "./browserIdentity";
import {
  type ExistingMediaDevicesMode,
  shouldInstallMediaDevices,
} from "./existingMediaDevices";
import { MediaDevices } from "./mediaDevices";
import type { BoundMediaRegister, MediaRegister } from "./mediaRegister";
import { createPolyfillRTCPeerConnection } from "./peerConnectionConfig";
import { createEmptyRegister } from "./registers/empty";
import {
  POLYFILL_GLOBAL_CONSTRUCTORS,
  type PolyfillTargetOptions,
  PolyfillTargets,
  resolvePolyfillTargets,
} from "./targets";
import { WindowEventsPolyfill } from "./windowEvents";

export interface InstallPolyfillOptions {
  mediaRegister: MediaRegister[];
  /**
   * Default configuration for every RTCPeerConnection created by this install.
   * The polyfill defaults to `compatibility: "standard"`: every
   * compatibility option behaves as the W3C specification and browsers do
   * (`dataChannelBinaryType: "arraybuffer"`, per-connection certificates,
   * JSEP transceiver pairing, …). An option given here wins over it, and a
   * configuration passed to the constructor wins over both; to go back to
   * werift's own behavior give the compatibility options one by one (for
   * example `transceiverPairing: "byKind"`) or `compatibility` with another
   * value.
   */
  peerConnectionConfig?: RTCPeerConnectionConfig;
  existingMediaDevices?: ExistingMediaDevicesMode;
  target?: object;
  /** navigator.userAgent に設定する値。指定時は既存値より優先する */
  userAgent?: string;
  /**
   * Turns off single targets (see {@link PolyfillTargets}): `false` neither
   * installs the target nor touches it on uninstall. Omitted targets are
   * installed. An unknown target, a non-boolean value or
   * `userAgent: false` together with the `userAgent` option is a
   * `TypeError` and installs nothing.
   */
  polyfills?: PolyfillTargetOptions;
}

export function installPolyfill(options: InstallPolyfillOptions): () => void {
  if (options == null || typeof options !== "object") {
    throw new TypeError("installPolyfill requires an options object");
  }
  if (!("mediaRegister" in options) || options.mediaRegister == undefined) {
    throw new TypeError("mediaRegister is required");
  }
  if (!Array.isArray(options.mediaRegister)) {
    throw new TypeError("mediaRegister must be an array");
  }
  if (
    "peerConnectionConfig" in options &&
    options.peerConnectionConfig !== undefined &&
    (options.peerConnectionConfig === null ||
      typeof options.peerConnectionConfig !== "object" ||
      Array.isArray(options.peerConnectionConfig))
  ) {
    throw new TypeError("peerConnectionConfig must be an object");
  }

  const explicitUserAgent = browserIdentity.assertUserAgentOption(
    options.userAgent,
  );
  const enabled = resolvePolyfillTargets(options.polyfills);
  if (!enabled(PolyfillTargets.userAgent) && explicitUserAgent !== undefined) {
    throw new TypeError(
      "userAgent cannot be given while polyfills.userAgent is false",
    );
  }

  const target = (options.target ?? globalThis) as Record<string, unknown>;
  const mediaAction = enabled(PolyfillTargets.mediaDevices)
    ? shouldInstallMediaDevices(
        getExistingMediaDevices(target),
        options.existingMediaDevices ?? "overwrite",
      )
    : "skip";
  const registers =
    options.mediaRegister.length === 0
      ? [createEmptyRegister()]
      : options.mediaRegister;
  const boundRegisters = bindRegisters(registers);
  const constructors = POLYFILL_GLOBAL_CONSTRUCTORS.filter(enabled);
  const previous = snapshot(target, constructors);
  const installWindow = enabled(PolyfillTargets.window);
  if (installWindow) {
    previous.window = descriptorOf(target, "window");
  }
  const previousNavigator = snapshotNavigator(target);
  const installUserAgent = enabled(PolyfillTargets.userAgent);

  const mediaDevices = new MediaDevices(boundRegisters);
  let windowEvents: WindowEventsPolyfill | undefined;
  const values: Record<(typeof constructors)[number], unknown> = {
    RTCPeerConnection: createPolyfillRTCPeerConnection(
      options.peerConnectionConfig,
    ),
    RTCSessionDescription,
    RTCIceCandidate,
    RTCDataChannel,
    MediaStream,
    MediaStreamTrack,
    RTCRtpSender,
    RTCRtpReceiver,
    RTCRtpTransceiver,
    RTCIceTransport,
    RTCDtlsTransport,
    RTCTrackEvent,
    RTCDataChannelEvent,
    RTCPeerConnectionIceErrorEvent,
    OverconstrainedError,
    RTCError,
    RTCErrorEvent,
  };
  const uninstall = () => {
    windowEvents?.uninstall();
    restore(target, previous);
    restoreNavigator(target, previousNavigator, {
      mediaDevices: enabled(PolyfillTargets.mediaDevices),
      userAgent: installUserAgent,
    });
    mediaDevices.cleanup();
  };
  try {
    for (const key of constructors) {
      assign(target, key, values[key]);
    }

    if (mediaAction === "install" || installUserAgent) {
      const navigatorObject = ensureNavigator(target);
      if (mediaAction === "install") {
        assign(navigatorObject, "mediaDevices", mediaDevices);
      }
      if (installUserAgent) {
        browserIdentity.installUserAgent(navigatorObject, explicitUserAgent);
      }
    }

    if (installWindow && target.window == null) {
      assign(target, "window", target);
    }

    if (enabled(PolyfillTargets.windowEvents)) {
      // Without `window` (polyfills.window: false and none present) the
      // events go to the target, which is what `window` would have been.
      const windowValue = target.window;
      windowEvents = new WindowEventsPolyfill(
        windowValue != null && typeof windowValue === "object"
          ? windowValue
          : target,
      );
      windowEvents.install();
    }
  } catch (error) {
    uninstall();
    throw error;
  }

  return uninstall;
}

function bindRegisters(registers: MediaRegister[]): BoundMediaRegister[] {
  const used = new Set<string>();
  for (const register of registers) {
    const explicitId = explicitDeviceId(register.deviceId);
    if (explicitId == undefined) {
      continue;
    }
    if (used.has(explicitId)) {
      throw new Error(`Duplicate mediaRegister deviceId: ${explicitId}`);
    }
    used.add(explicitId);
  }

  let sequence = 0;
  return registers.map((register) => {
    const deviceId =
      explicitDeviceId(register.deviceId) ??
      nextGeneratedDeviceId(used, () => ++sequence);
    return {
      get mimeType() {
        return register.mimeType;
      },
      get mimeTypeByKind() {
        return register.mimeTypeByKind;
      },
      get kinds() {
        return register.kinds;
      },
      deviceId,
      groupId: register.groupId,
      label: register.label,
      prepare: register.prepare?.bind(register),
      createTracks: (request) => register.createTracks(request),
      stop: register.stop?.bind(register),
    };
  });
}

function explicitDeviceId(deviceId: string | undefined) {
  if (deviceId == undefined || deviceId === "") {
    return undefined;
  }
  return deviceId;
}

function nextGeneratedDeviceId(used: Set<string>, nextSequence: () => number) {
  let deviceId: string;
  do {
    deviceId = `werift-device-${nextSequence()}`;
  } while (used.has(deviceId));
  used.add(deviceId);
  return deviceId;
}

function getExistingMediaDevices(target: Record<string, unknown>) {
  const navigatorValue = target.navigator;
  if (!navigatorValue || typeof navigatorValue !== "object") {
    return undefined;
  }
  return (navigatorValue as { mediaDevices?: unknown }).mediaDevices;
}

function ensureNavigator(target: Record<string, unknown>) {
  let navigatorValue = target.navigator;
  if (!navigatorValue || typeof navigatorValue !== "object") {
    navigatorValue = {};
    assign(target, "navigator", navigatorValue);
  }
  return navigatorValue as Record<string, unknown>;
}

type Snapshot = Partial<Record<string, PropertyDescriptor | undefined>>;

function snapshot(target: Record<string, unknown>, keys: readonly string[]) {
  const previous: Snapshot = {};
  for (const key of keys) {
    previous[key] = descriptorOf(target, key);
  }
  return previous;
}

function snapshotNavigator(target: Record<string, unknown>) {
  const navigatorValue = target.navigator;
  const navigatorObject =
    navigatorValue && typeof navigatorValue === "object"
      ? (navigatorValue as object)
      : undefined;
  return {
    hadOwnNavigator: hasOwn(target, "navigator"),
    navigatorDesc: descriptorOf(target, "navigator"),
    navigatorObject,
    hadOwnMediaDevices: navigatorObject
      ? hasOwn(navigatorObject, "mediaDevices")
      : false,
    mediaDevicesDesc: navigatorObject
      ? descriptorOf(navigatorObject, "mediaDevices")
      : undefined,
    hadOwnUserAgent: navigatorObject
      ? hasOwn(navigatorObject, "userAgent")
      : false,
    userAgentDesc: navigatorObject
      ? descriptorOf(navigatorObject, "userAgent")
      : undefined,
  };
}

/**
 * Restores what the install may have changed under `navigator`: only the
 * enabled targets (a disabled one keeps whatever the application set), and
 * `navigator` itself when one of them was enabled.
 */
function restoreNavigator(
  target: Record<string, unknown>,
  previous: ReturnType<typeof snapshotNavigator>,
  restoring: { mediaDevices: boolean; userAgent: boolean },
) {
  if (previous.navigatorObject) {
    if (restoring.userAgent) {
      restoreOwnProperty(
        previous.navigatorObject,
        "userAgent",
        previous.hadOwnUserAgent,
        previous.userAgentDesc,
      );
    }
    if (restoring.mediaDevices) {
      restoreOwnProperty(
        previous.navigatorObject,
        "mediaDevices",
        previous.hadOwnMediaDevices,
        previous.mediaDevicesDesc,
      );
    }
  }
  if (!restoring.mediaDevices && !restoring.userAgent) return;
  restoreOwnProperty(
    target,
    "navigator",
    previous.hadOwnNavigator,
    previous.navigatorDesc,
  );
}

function restoreOwnProperty(
  target: object,
  key: string,
  hadOwn: boolean,
  descriptor: PropertyDescriptor | undefined,
) {
  if (hadOwn) {
    if (descriptor) {
      // Allowed monkey-patch (root AGENTS.md): the polyfill restores a global.
      Object.defineProperty(target, key, descriptor);
    }
    return;
  }
  if (hasOwn(target, key)) {
    delete (target as Record<string, unknown>)[key];
  }
}

function hasOwn(target: object, key: string) {
  return Object.hasOwn(target, key);
}

function restore(target: Record<string, unknown>, previous: Snapshot) {
  for (const [key, descriptor] of Object.entries(previous)) {
    if (descriptor) {
      // Allowed monkey-patch (root AGENTS.md): the polyfill restores a global.
      Object.defineProperty(target, key, descriptor);
    } else {
      delete target[key];
    }
  }
}

function assign(target: Record<string, unknown>, key: string, value: unknown) {
  // Allowed monkey-patch (root AGENTS.md): the polyfill installs a process-wide global.
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}

function descriptorOf(target: object, key: string) {
  return Object.getOwnPropertyDescriptor(target, key);
}
