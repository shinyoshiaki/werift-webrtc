import { createWebRtcDomException } from "../errors";
import { EventTarget } from "../helper";
import {
  MediaStream,
  type MediaStreamTrack,
  setTrackMediaSettings,
} from "../media/track";
import { OverconstrainedError } from "../overconstrainedError";
import type {
  BoundMediaRegister,
  MediaStreamConstraints,
  MediaTrackConstraints,
} from "./mediaRegister";
import { mimeTypeForKind, normalizeTrackConstraints } from "./mediaRegister";
import {
  assertRequestedMediaTypes,
  type MediaKind,
  type PolyfillTrackConstraints,
  polyfillSupportedConstraints,
  selectRegisterForKind,
} from "./selectSettings";

export class MediaDevices extends EventTarget {
  private readonly registers: BoundMediaRegister[];

  ondevicechange: ((this: MediaDevices, ev: Event) => unknown) | null = null;
  private readonly activeStops = new Map<MediaStreamTrack, () => void>();
  private readonly failedRegisters = new Set<BoundMediaRegister>();
  private readonly disposeAbort = new AbortController();
  private disposed = false;

  constructor(registers: BoundMediaRegister[]) {
    super();
    this.registers = registers;
  }

  getSupportedConstraints() {
    return { ...polyfillSupportedConstraints };
  }

  async enumerateDevices(): Promise<MediaDeviceInfoLike[]> {
    this.throwIfDisposed();
    await this.prepareRegisters();
    this.throwIfDisposed();
    const devices: MediaDeviceInfoLike[] = [];
    for (const register of this.registers) {
      for (const kind of register.kinds) {
        devices.push({
          deviceId: register.deviceId,
          groupId: register.groupId ?? "",
          kind: kind === "audio" ? "audioinput" : "videoinput",
          label: register.label ?? "",
          toJSON() {
            return {
              deviceId: this.deviceId,
              groupId: this.groupId,
              kind: this.kind,
              label: this.label,
            };
          },
        });
      }
    }
    return devices;
  }

  getUserMedia = async (
    constraints: MediaStreamConstraints = {},
  ): Promise<MediaStream> => {
    this.throwIfDisposed();
    assertRequestedMediaTypes(constraints);
    await this.prepareRegisters();
    this.throwIfDisposed();
    const tracks: MediaStreamTrack[] = [];
    try {
      if (constraints.audio) {
        tracks.push(
          ...(await this.createKindTracks("audio", constraints.audio)),
        );
      }
      this.throwIfDisposed();
      if (constraints.video) {
        tracks.push(
          ...(await this.createKindTracks("video", constraints.video)),
        );
      }
      this.throwIfDisposed();
      for (const track of tracks) {
        this.watchTrack(track);
      }
      return new MediaStream(tracks);
    } catch (error) {
      for (const track of tracks) {
        track.stop();
      }
      if (this.disposed) {
        throw abortedException();
      }
      throw error;
    }
  };

  getDisplayMedia = this.getUserMedia;

  cleanup() {
    this.disposed = true;
    this.disposeAbort.abort();
    // 一つの停止（onended など）が投げても、残りの track と register の停止は完了させる。
    const errors: unknown[] = [];
    const stops = [...this.activeStops.values()];
    this.activeStops.clear();
    for (const stop of stops) {
      try {
        stop();
      } catch (error) {
        errors.push(error);
      }
    }
    for (const register of this.registers) {
      try {
        register.stop?.();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw errors[0];
    }
  }

  private async prepareRegisters() {
    this.throwIfDisposed();
    await Promise.all(
      this.registers.map(async (register) => {
        try {
          this.throwIfDisposed();
          await register.prepare?.();
          this.throwIfDisposed();
          // tests/nonstandard/polyfillMp4WebmReplaceSource.test.ts "a register whose prepare failed is selectable again after replaceSource fixes it"
          this.failedRegisters.delete(register);
        } catch (error) {
          if (this.disposed || isAbortError(error)) {
            throw abortedException();
          }
          this.failedRegisters.add(register);
        }
      }),
    );
  }

  private async createKindTracks(
    kind: MediaKind,
    constraints: boolean | MediaTrackConstraints,
  ) {
    this.throwIfDisposed();
    const available = this.registers.filter(
      (register) => !this.failedRegisters.has(register),
    );
    try {
      const selected = selectRegisterForKind(
        kind,
        constraints as boolean | PolyfillTrackConstraints,
        available.map((register) => ({
          deviceId: register.deviceId,
          groupId: register.groupId,
          kinds: register.kinds,
          mimeType: mimeTypeForKind(register, kind),
        })),
      );
      const register = this.registers.find(
        (candidate) => candidate.deviceId === selected.deviceId,
      );
      if (!register) {
        throw new Error(`Selected ${kind} register was not found`);
      }
      const normalized = normalizeTrackConstraints(constraints);
      const tracks = await register.createTracks({
        kind,
        deviceId: register.deviceId,
        constraints: normalized,
        signal: this.disposeAbort.signal,
      });
      if (this.disposed) {
        for (const track of tracks) {
          track.stop();
        }
        throw abortedException();
      }
      // getSettings / getConstraints が選択に使った値を返すよう track に記録する。
      for (const track of tracks) {
        setTrackMediaSettings(
          track,
          {
            deviceId: register.deviceId,
            groupId: register.groupId ?? "",
            mimeType: selected.mimeType,
          },
          normalized,
        );
      }
      return tracks;
    } catch (error) {
      if (this.disposed || isAbortError(error)) {
        throw abortedException();
      }
      if (this.shouldSurfacePrepareFailure(kind, available)) {
        if (
          error instanceof DOMException &&
          error.name === "NotReadableError"
        ) {
          throw error;
        }
        throw createWebRtcDomException(
          "NotReadableError",
          error instanceof Error
            ? error.message
            : "Failed to read media source",
        );
      }
      throw mapGetUserMediaError(error);
    }
  }

  private shouldSurfacePrepareFailure(
    kind: MediaKind,
    available: BoundMediaRegister[],
  ) {
    const availableForKind = available.some((register) =>
      register.kinds.includes(kind),
    );
    if (availableForKind) {
      return false;
    }
    return this.registers.some(
      (register) =>
        this.failedRegisters.has(register) && register.kinds.includes(kind),
    );
  }

  private watchTrack(track: MediaStreamTrack) {
    // Test: tests/nonstandard/polyfillCleanup.test.ts "a track the application stops is no longer held for cleanup"
    track.onStopping.subscribe(() => {
      this.activeStops.delete(track);
    });
    this.activeStops.set(track, () => track.stop());
  }

  private throwIfDisposed() {
    if (this.disposed) {
      throw abortedException();
    }
  }
}

export interface MediaDeviceInfoLike {
  deviceId: string;
  groupId: string;
  kind: "audioinput" | "videoinput" | "audiooutput";
  label: string;
  toJSON(): {
    deviceId: string;
    groupId: string;
    kind: string;
    label: string;
  };
}

function abortedException() {
  return createWebRtcDomException("AbortError", "The operation was aborted");
}

function isAbortError(error: unknown) {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function mapGetUserMediaError(error: unknown): never {
  if (error instanceof OverconstrainedError || error instanceof TypeError) {
    throw error;
  }
  if (error instanceof DOMException) {
    throw error;
  }
  throw createWebRtcDomException(
    "AbortError",
    error instanceof Error ? error.message : "The operation was aborted",
  );
}
