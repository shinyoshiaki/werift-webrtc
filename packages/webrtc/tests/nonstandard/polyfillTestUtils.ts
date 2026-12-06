import { spawnSync } from "child_process";
import { createSocket } from "dgram";
import path from "path";
import { PassThrough } from "stream";

import { OverconstrainedError } from "../../src/errors";
import { RtpPacket, Vp8RtpPayload } from "../../src/imports/rtp";
import { MediaStreamTrack } from "../../src/media/track";
import {
  createCallbackRegister,
  type InstallPolyfillOptions,
  installPolyfill,
  type MediaRegister,
  type PolyfillTarget,
  PolyfillTargets,
} from "../../src/polyfill";
import type { UdpSocketFactory } from "../../src/polyfill/sourceIo";
import { connectPeerConnections } from "../utils";

const TYPESCRIPT_COMPILE_TIMEOUT_MS = 120_000;
export const TYPESCRIPT_COMPILE_TEST_TIMEOUT_MS =
  TYPESCRIPT_COMPILE_TIMEOUT_MS + 5_000;

export function compilePolyfillFixture(fixtureName: string) {
  const project = path.join(__dirname, fixtureName);
  const tsc = require.resolve("typescript/bin/tsc");
  const result = spawnSync(
    process.execPath,
    [tsc, "-p", project, "--pretty", "false"],
    {
      encoding: "utf8",
      timeout: TYPESCRIPT_COMPILE_TIMEOUT_MS,
    },
  );

  if (result.error) {
    const reason =
      (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
        ? `TypeScript compiler timed out after ${TYPESCRIPT_COMPILE_TIMEOUT_MS}ms`
        : `TypeScript compiler failed to start: ${result.error.message}`;
    throw new Error(reason, { cause: result.error });
  }

  return result;
}

export function installTestPolyfill(
  mediaRegister: MediaRegister[],
  options: Omit<InstallPolyfillOptions, "mediaRegister"> = {},
) {
  return installPolyfill({ mediaRegister, ...options });
}

export function createVideoCallbackRegister(
  overrides: Partial<Parameters<typeof createCallbackRegister>[0]> = {},
): MediaRegister {
  return createCallbackRegister({
    mimeType: "video/VP8",
    kinds: ["video"],
    async createTracks() {
      return [new MediaStreamTrack({ kind: "video" })];
    },
    ...overrides,
  });
}

export function createH264CallbackRegister(
  overrides: Partial<Parameters<typeof createCallbackRegister>[0]> = {},
): MediaRegister {
  return createCallbackRegister({
    mimeType: "video/H264",
    kinds: ["video"],
    async createTracks() {
      return [new MediaStreamTrack({ kind: "video" })];
    },
    ...overrides,
  });
}

export async function arrangePolyfillVideoTrack(register: MediaRegister) {
  const uninstall = installTestPolyfill([register]);
  const stream = await navigator.mediaDevices.getUserMedia({ video: true });
  return {
    uninstall,
    stream,
    track: stream.getVideoTracks()[0] as MediaStreamTrack,
  };
}

export function expectDomException(error: unknown, name: string) {
  expect(error).toBeInstanceOf(DOMException);
  expect((error as DOMException).name).toBe(name);
}

export function expectOverconstrainedError(error: unknown, constraint: string) {
  expect(error).toBeInstanceOf(OverconstrainedError);
  expect(error).toBeInstanceOf(DOMException);
  expect((error as OverconstrainedError).constraint).toBe(constraint);
}

export async function waitUntil(predicate: () => boolean, timeoutMs = 1_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started >= timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export function createHangingWebStream() {
  return new ReadableStream<Uint8Array>({
    pull() {
      // never enqueue or close; lock is held until cancel()
    },
  });
}

export function createHangingNodeStream() {
  return new PassThrough();
}

export async function withUdpSocketCounter<T>(
  run: (sockets: {
    created: number;
    open: () => number;
    createSocket: UdpSocketFactory;
  }) => Promise<T>,
): Promise<T> {
  const sockets: Array<{ closed: boolean }> = [];
  const createCountedSocket: UdpSocketFactory = () => {
    const socket = createSocket("udp4");
    const rec = { closed: false };
    socket.once("close", () => {
      rec.closed = true;
    });
    sockets.push(rec);
    return socket;
  };
  return run({
    get created() {
      return sockets.length;
    },
    open() {
      return sockets.filter((socket) => !socket.closed).length;
    },
    createSocket: createCountedSocket,
  });
}

/** Decode serialized RTP packets (from {@link waitForRtp}) as VP8 payloads. */
export function parseVp8Rtp(serialized: Buffer[]) {
  return serialized.map((buf) => {
    const rtp = RtpPacket.deSerialize(buf);
    return {
      firstByte: rtp.payload[0],
      vp8: Vp8RtpPayload.deSerialize(rtp.payload),
    };
  });
}

export async function waitForRtp(
  track: MediaStreamTrack,
  count = 1,
  timeoutMs = 3_000,
) {
  const packets: Buffer[] = [];
  return new Promise<Buffer[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      unSubscribe();
      reject(new Error(`Timed out waiting for ${count} RTP packets`));
    }, timeoutMs);
    const { unSubscribe } = track.onReceiveRtp.subscribe((rtp) => {
      packets.push(rtp.serialize());
      if (packets.length >= count) {
        clearTimeout(timer);
        unSubscribe();
        resolve(packets);
      }
    });
  });
}

export async function receivesRtpWithin(
  track: MediaStreamTrack,
  timeoutMs = 100,
) {
  return new Promise<boolean>((resolve) => {
    const { unSubscribe } = track.onReceiveRtp.subscribe(() => {
      clearTimeout(timer);
      unSubscribe();
      resolve(true);
    });
    const timer = setTimeout(() => {
      unSubscribe();
      resolve(false);
    }, timeoutMs);
  });
}

/**
 * Shared Arrange for the acceptance test: install the polyfill and connect two
 * polyfilled (global) `RTCPeerConnection`s on loopback without public STUN.
 * `produce` imitates what `mediasoup-client`'s `produce({ track })` does with
 * the DOM-typed track: it watches `"ended"` and sends the track with
 * `addTransceiver(track, { direction: "sendonly" })`. Call `close` in `finally`.
 */
export async function arrangePolyfilledProducer() {
  const uninstall = installTestPolyfill([]);
  // connectPeerConnections exchanges complete descriptions without trickling,
  // so the polyfill default "standard" is overridden with "blocking".
  const config = {
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceGatheringCompletion: "blocking",
  };
  const sender = new globalThis.RTCPeerConnection(config as any);
  const receiver = new globalThis.RTCPeerConnection(config as any);
  const remoteTrack = new Promise<MediaStreamTrack>((resolve) => {
    receiver.ontrack = (event: any) => resolve(event.track);
  });
  const ended: string[] = [];
  const produce = async (track: any) => {
    const onEnded = () => ended.push(track.readyState);
    track.addEventListener("ended", onEnded);
    sender.addTransceiver(track, { direction: "sendonly" });
    await connectPeerConnections(sender as any, receiver as any);
    return { closeProducer: () => track.removeEventListener("ended", onEnded) };
  };
  const close = async () => {
    await Promise.all([sender.close(), receiver.close()]);
    uninstall();
  };
  return { produce, remoteTrack, ended, close };
}

/** Shared Arrange: every target `installPolyfill({ polyfills })` can turn off. */
export const ALL_POLYFILL_TARGETS = Object.values(PolyfillTargets);

/**
 * Shared Arrange: a sandbox `target` with an existing `navigator` object, so
 * a test can see what the install did to each target.
 */
export function createPolyfillSandbox(): Record<string, any> {
  return { navigator: {} };
}

/** Reads where `name` lives on a sandbox `target` (see PolyfillTargets). */
export function readPolyfillTarget(
  target: Record<string, any>,
  name: PolyfillTarget,
): unknown {
  switch (name) {
    case "mediaDevices":
    case "userAgent":
      return Object.getOwnPropertyDescriptor(target.navigator ?? {}, name)
        ?.value;
    case "window":
      return Object.getOwnPropertyDescriptor(target, "window")?.value;
    case "windowEvents":
      return Object.getOwnPropertyDescriptor(target, "addEventListener")?.value;
    default:
      return Object.getOwnPropertyDescriptor(target, name)?.value;
  }
}

/** Writes an application value where `name` lives on a sandbox `target`. */
export function writePolyfillTarget(
  target: Record<string, any>,
  name: PolyfillTarget,
  value: unknown,
) {
  switch (name) {
    case "mediaDevices":
    case "userAgent":
      target.navigator[name] = value;
      return;
    case "window":
      target.window = value;
      return;
    case "windowEvents":
      target.addEventListener = value;
      return;
    default:
      target[name] = value;
  }
}

/** The compatibility options `compatibility: "standard"` sets. */
export const COMPATIBILITY_OPTIONS = [
  "certificateScope",
  "mLineReuse",
  "transceiverPairing",
  "keyFrameRequestRouting",
  "dtlsHandshakeValidation",
  "dataChannelBinaryType",
  "iceGatheringCompletion",
] as const;
