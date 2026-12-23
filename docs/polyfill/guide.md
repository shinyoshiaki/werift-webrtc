# Polyfill usage guide

[Back to the polyfill overview](./README.md)

## Installation and lifecycle

### `installPolyfill()`

```ts
import { installPolyfill } from "werift/polyfill";

const uninstall = installPolyfill({
  mediaRegister: [],
});

// Use RTCPeerConnection, MediaStream, and navigator.mediaDevices here.

uninstall();
```

`installPolyfill()` returns a cleanup function. The installer validates the
options before changing the target and rolls back all changes if installation
fails.

| Option | Required | Description |
| --- | --- | --- |
| `mediaRegister` | yes | An array of media registers. An empty array uses the built-in plain empty-track register. |
| `peerConnectionConfig` | no | Defaults applied to every polyfill-created `RTCPeerConnection`, over the polyfill's own default `compatibility: "standard"` (see [Browser behavior by default](#browser-behavior-by-default-compatibility-standard)). Explicit constructor values win; `codecs` and `headerExtensions` are replaced per media kind. |
| `target` | no | Object receiving the globals. Defaults to `globalThis`. |
| `existingMediaDevices` | no | How an existing `navigator.mediaDevices` is handled. Defaults to `"overwrite"`. |
| `userAgent` | no | A non-empty string to install as `navigator.userAgent`. |
| `polyfills` | no | Turns single install targets off: `{ <target>: false }`. Omitted targets (or `true`) are installed. See [Turning single targets off](#turning-single-targets-off-polyfills). |

The supported `existingMediaDevices` modes are:

| Mode | Behavior |
| --- | --- |
| `"overwrite"` | Replace an existing `mediaDevices` object that has `getUserMedia()`. |
| `"throw"` | Throw instead of replacing it. The target remains unchanged. |
| `"noop"` | Keep the existing object and skip installing werift's `mediaDevices`. |

If an existing value does not provide `getUserMedia()`, the polyfill installs
its `mediaDevices` implementation regardless of the selected mode.

### Installation target

Use `target` to keep the polyfill in a sandbox rather than modifying the
process global object:

```ts
import { installPolyfill } from "werift/polyfill";

const sandbox: Record<string, unknown> = { navigator: {} };

const uninstall = installPolyfill({
  target: sandbox,
  mediaRegister: [],
});

const PeerConnection = sandbox.RTCPeerConnection;
// Pass sandbox.RTCPeerConnection to code that runs in this sandbox.

uninstall();
```

When the target has no `window`, the installer points `window` at the target.
This is useful for browser-oriented libraries that check for a window-like
global, but it does not provide a DOM.

### Window events (`beforeunload`)

When `window` has no `addEventListener`, the installer adds
`addEventListener`, `removeEventListener` and `dispatchEvent` to it, backed by
an `EventTarget` owned by this install (a `window` that already has
`addEventListener`, such as a browser-like sandbox, is left alone). Browser
libraries register window events there, for example to leave a session on
`beforeunload`. Like a browser window, it has no listener limit (no
`MaxListenersExceededWarning`).

Node.js has no page unload, so nothing dispatches `beforeunload` by itself:
the polyfill does not hook `SIGINT` / `SIGTERM` / `beforeExit`, which would
change how the process exits. Dispatch it yourself when the application shuts
down:

```ts
process.once("SIGINT", () => {
  window.dispatchEvent(new Event("beforeunload"));
  // ...then exit once the library finished its cleanup
});
```

`uninstall()` removes the methods (restoring any previous descriptors) and
drops the `EventTarget` with its listeners. `on*` properties such as
`onbeforeunload` are not installed.

### Turning single targets off (`polyfills`)

Every target the installer writes can be turned off one by one, for example
when the environment already has its own implementation or only part of the
polyfill is wanted:

```ts
import { installPolyfill, PolyfillTargets } from "werift/polyfill";

installPolyfill({
  mediaRegister: [],
  polyfills: {
    windowEvents: false,
    [PolyfillTargets.MediaStream]: false,
  },
});
```

| Target | What it installs |
| --- | --- |
| `RTCPeerConnection`, `RTCSessionDescription`, `RTCIceCandidate`, `RTCDataChannel`, `MediaStream`, `MediaStreamTrack`, `RTCRtpSender`, `RTCRtpReceiver`, `RTCRtpTransceiver`, `RTCIceTransport`, `RTCDtlsTransport`, `RTCTrackEvent`, `RTCPeerConnectionIceErrorEvent`, `OverconstrainedError`, `RTCError`, `RTCErrorEvent` | The global constructor of that name |
| `mediaDevices` | `navigator.mediaDevices` (skipped whatever `existingMediaDevices` says) |
| `userAgent` | `navigator.userAgent` |
| `window` | `window = target` when the target has none |
| `windowEvents` | `addEventListener` / `removeEventListener` / `dispatchEvent` on `window` (on the target itself when `window` is off and missing) |

- A target set to `false` is neither installed nor touched by `uninstall()`,
  so a value the application sets later stays.
- `navigator` is created only when `mediaDevices` or `userAgent` is installed.
- The option is validated before anything changes: a non-object, an unknown
  target, a non-boolean value, or `userAgent: false` together with the
  `userAgent` option throws `TypeError` and installs nothing.
- `PolyfillTargets` (an `as const` object) and the `PolyfillTarget` /
  `PolyfillTargetOptions` types are exported from `werift/polyfill` and
  `werift/polyfill/dom`.

### Cleanup and restoration

The returned function restores the previous property descriptors for the
installed globals, `navigator`, `navigator.mediaDevices`,
`navigator.userAgent`, `window` and the window event methods (targets turned
off with `polyfills` are not touched). It also stops active tracks, closes
register-owned input, and aborts in-flight register work.

Keep the cleanup function for the whole lifetime of the media scope:

```ts
const uninstall = installPolyfill({
  mediaRegister: [/* registers */],
});

try {
  await runPeerConnection();
} finally {
  uninstall();
}
```

Built-in registers release their source when their acquired tracks are stopped.
Custom registers should bind equivalent source cleanup to the tracks they
return. The final `uninstall()` is still required to remove globals and stop
any remaining register sessions.

### User-Agent compatibility

On Node.js, when the current value is missing, blank, or matches
`Node.js/<major>`, installation supplies a Chromium 111-compatible
`navigator.userAgent`. An existing non-Node value is preserved.

Pass `userAgent` only when an explicit value is needed. It replaces even an
existing browser or sandbox value, and the previous descriptor is restored by
`uninstall()`.

This value is a compatibility hint for browser-oriented libraries that select
an implementation from the User-Agent. It does not turn werift into Chromium
and does not provide browser media capture.

### Codec capabilities, fixed-codec sources, and preferences

The `use*` helpers (`useH264()`, `useVP8()`, `useOPUS()`, ...) accept an options
object. `direction` defaults to `"all"` (both send and receive);
`"sendonly"` and `"recvonly"` limit the codec to transceivers that can send or
receive. The transceiver's own direction still applies.

```ts
import { useH264, useVP8 } from "werift";

const codecs = {
  video: [useVP8(), useH264({ direction: "recvonly" })],
};
```

`use*` only declares negotiation and RTP packetization support. The core
`PeerConnection` does not encode or decode raw media: sending a declared codec
requires an encoder or a built-in Player source (`createRemoteMediaPlayer` in
`werift/nonstandard`, or `createMp4WebmRegister` here), and receiving it
requires a decoder or a built-in Recorder sink (`MediaRecorder` in
`werift/nonstandard`). The built-in Player/Recorder cover H264, VP8, VP9,
AV1/AV1X and Opus (Recorder WebM: VP8, VP9, H264, AV1/AV1X and Opus; Ogg:
Opus only); other codecs such as PCMU, PCMA and G722 need your own
encoder/decoder or media pipeline.

Effective sending codecs are the intersection of PeerConnection capabilities,
the fixed codec of an encoded source, and preferences set with
`RTCRtpTransceiver.setCodecPreferences()`. Passing `[]` clears preferences.
Changing preferences invalidates the transceiver's resolved codecs, so the
next `createOffer()` or `createAnswer()` re-resolves them.
Fixed encoded sources do not add codecs to the PeerConnection: incompatible
`addTrack()` or `addTransceiver()` calls throw `NotSupportedError`. H264
`packetization-mode` and the profile of `profile-level-id` must match when both
are specified; the level may differ (RFC 6184, as libwebrtc pairs H264), so a
Constrained Baseline file at level 1.3 (`42c00d`) negotiates with a browser's
`42e01f`. A file played above the answer's level is still sent and logged
(`DEBUG=werift:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts`).
Empty/raw tracks have no source constraint.

Install defaults cover libraries such as mediasoup-client, whose capability
probe and transports construct their own PeerConnections:

```ts
import { useH264, useOPUS } from "werift";

installPolyfill({
  mediaRegister,
  peerConnectionConfig: {
    codecs: { audio: [useOPUS()], video: [useH264()] },
  },
});
```

Constructor values override install defaults. Codec and header-extension
arrays use kind-level replacement, so an explicit video array does not append
to the install array and does not replace the audio array.

### Browser behavior by default (`compatibility: "standard"`)

Code written for browsers expects browser behavior, so every
`RTCPeerConnection` the polyfill creates defaults to
`compatibility: "standard"`: every compatibility option behaves as the W3C
specification and browsers do.

| Option | Polyfill default | werift's own default (`werift`) |
| --- | --- | --- |
| `certificateScope` | `"standard"`: a DTLS certificate per connection | `"standard"` (up to v0.29.3: `"process"`, one shared certificate) |
| `mLineReuse` | `"standard"` | `"standard"` (`"aggressive"` reuses accepted `inactive` m-lines) |
| `transceiverPairing` | `"standard"`: JSEP 5.10 | `"byKind"` |
| `keyFrameRequestRouting` | `"standard"` | `"fallback"` |
| `dtlsHandshakeValidation` | `"standard"`: RFC-strict | `"lenient"` |
| `dataChannelBinaryType` | `"standard"`: `"arraybuffer"` | `"nodebuffer"` |
| `iceGatheringCompletion` | `"standard"`: `setLocalDescription()` resolves before any candidate, every candidate trickles (W3C) | `"blocking"`: it resolves with every candidate in the description |

The order of precedence is the core one: the polyfill default <
`installPolyfill({ peerConnectionConfig })` < the constructor configuration,
and an option given one by one wins over `compatibility` (see the
"Compatibility options" section of the package README). To go back to
werift's own behavior, give the options one by one; `compatibility:
undefined` does not undo the default, because `undefined` values are ignored
when the configurations are merged. The polyfill defaults up to v0.29.2 were:

```ts
installPolyfill({
  mediaRegister,
  peerConnectionConfig: {
    certificateScope: "process",
    transceiverPairing: "byKind",
    keyFrameRequestRouting: "fallback",
    dtlsHandshakeValidation: "lenient",
    dataChannelBinaryType: "arraybuffer", // "nodebuffer" is the core default
    iceGatheringCompletion: "blocking", // up to v0.29.3
  },
});
```

`iceGatheringCompletion` became a compatibility option in v0.29.4; until
then polyfill connections waited for ICE gathering too. An application that
sends `localDescription` right after `setLocalDescription()` without
trickling the candidates (`icecandidate`) keeps working with
`peerConnectionConfig: { iceGatheringCompletion: "blocking" }`, or waits
until the description is complete before sending it (every BUNDLE tag and
every m-line outside a BUNDLE group carries `a=end-of-candidates`; see
"Trickle ICE" in `packages/webrtc/README.md`). Waiting for the
end-of-candidates `null` alone does not settle on a renegotiation that starts
no gathering, and `iceGatheringState` `"complete"` is not enough: a
renegotiated offer that adds a new BUNDLE owner transport gathers it outside
the aggregate state.

`iceServers` (werift's default Google STUN server), `iceUseDefaultStunServer`
and `bundlePolicy` are not compatibility options and keep werift's defaults.

## Media registers and input formats

`mediaRegister` is the bridge between `getUserMedia()` and an application
media source. Each register advertises one or both media kinds and creates
werift `MediaStreamTrack` objects when that source is selected.

### Register model

A custom register implements the following shape:

```ts
import type { MediaStreamTrack } from "werift";

interface MediaRegister {
  readonly mimeType: string;
  readonly mimeTypeByKind?: Partial<
    Readonly<Record<"audio" | "video", string>>
  >;
  readonly kinds: readonly ("audio" | "video")[];
  readonly deviceId?: string;
  readonly groupId?: string;
  readonly label?: string;
  createTracks(request: {
    kind: "audio" | "video";
    deviceId: string;
    constraints: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<MediaStreamTrack[]>;
  prepare?(): Promise<void>;
  stop?(): void;
}
```

`prepare()` is used for asynchronous source setup before enumeration or media
acquisition. `stop()` is called when the owning polyfill is uninstalled.
Register-owned I/O should observe `request.signal` so uninstall can cancel it.

The `deviceId`, `groupId`, and `label` fields are exposed through
`enumerateDevices()`. If `deviceId` is omitted, the installer assigns an ID
in the form `werift-device-N`. Explicit duplicate IDs are rejected.

### Built-in register factories

| Factory | Source | Notes |
| --- | --- | --- |
| `createEmptyRegister()` | Plain empty audio/video tracks | Identical to the empty-array default: no generated RTP and no track codec; PeerConnection defaults drive codec negotiation. Selection placeholders are `audio/opus` for audio and `video/VP8` for video; they are not copied onto the track. |
| `createMp4WebmRegister()` | MP4/WebM file, bytes, or stream | Creates fixed-codec tracks that constrain PC capabilities. Supports `loop`, per-kind codec hints, and `replaceSource()` to switch files under live tracks (same codec). |
| `createRtpRtcpRegister()` | RTP/RTCP over UDP or a Node/Web stream | Delivers RTP and muxed RTCP to a fixed-codec track. `mimeType` is required. |
| `createEncodedBinaryRegister()` | Encoded access units over UDP or a Node/Web stream | Packetizes encoded media; its codec constrains the PC. |
| `createCallbackRegister()` | Application-defined source | Passes selection inputs to `createTracks()`; its advertised codec constrains returned tracks. |
| `createDummyRegister()` | Generated test media | Convenient fixed-codec audio/video source for tests and smoke examples. |

`mediaRegister` itself remains required. Use `mediaRegister: []` for the
implicit empty register, or `[createEmptyRegister()]` to document that intent
or select it by `deviceId` alongside other registers. Unlike
`createDummyRegister()`, empty tracks do not generate RTP and leave `codec`
unset so PeerConnection defaults determine negotiation.

All factories accept the common `deviceId`, `groupId`, and `label` options.

VP8 RTP generated by werift (`createMp4WebmRegister()`,
`createEncodedBinaryRegister()`, and `createDummyRegister()`) uses the same
payload descriptor as a single-layer browser sender: `X=1, I=1, M=1` with a
15-bit PictureID that advances once per frame (`L/T/K` are not set). SFUs that
require the extended descriptor to detect keyframes, such as mediasoup ≤ 3.19.2,
forward it without being upgraded. `createRtpRtcpRegister()` forwards RTP as
received and does not rewrite descriptors.

### MP4/WebM playback

Choose exactly one input form:

```ts
import {
  createMp4WebmRegister,
  installPolyfill,
} from "werift/polyfill";

const uninstall = installPolyfill({
  mediaRegister: [
    createMp4WebmRegister({
      path: "./media/clip.webm",
      loop: true,
      deviceId: "clip",
      codecs: {
        audio: "audio/opus",
        video: "video/VP8",
      },
    }),
  ],
});

const stream = await navigator.mediaDevices.getUserMedia({
  audio: { deviceId: { exact: "clip" } },
  video: { deviceId: { exact: "clip" } },
});

// Stop the source and remove the installed globals when the peer is finished.
uninstall();
```

`path` accepts a filesystem path, `binary` accepts a `Buffer`,
`ArrayBuffer`, or `ArrayBufferView`, and `stream` accepts a Node
`Readable` or a Web `ReadableStream<Uint8Array>`. The factory itself is
synchronous; file or stream setup is deferred until preparation or the first
media request.

None of them keeps the whole file in memory:

- `path` is read in the ranges playback needs (a 1 MiB cache per open file),
  at every start and loop alike.
- `binary` is played from the given bytes; an `ArrayBuffer` is shared, not
  copied, so do not change it while it plays.
- `stream` can be read only once, but the register opens its source again
  (loop, `getUserMedia` after `stop()`, `replaceSource()`), so it is written
  chunk by chunk to a temporary file under `os.tmpdir()` (`TMPDIR`) and read
  from there. The file is unlinked as soon as it is opened and takes disk
  space until `replaceSource()` replaces the source or `register.dispose()`
  closes it; playback starts once the stream has ended. If the temporary file cannot be created or written (for
  example `ENOSPC`), the request rejects with `NotReadableError`: pass `path`
  or `binary` instead.

When `codecs` is omitted, the container metadata is used. A codec hint can be
a MIME string, an RTP codec option object, or an `RTCRtpCodecParameters`
instance. An explicit hint must agree with the inspected kind's codec or the
request fails with `OverconstrainedError`.

#### Replacing the source

The factory returns an `Mp4WebmRegister`, a `MediaRegister` with
`replaceSource(source, { signal })`. It switches the file a register plays
without `replaceTrack` or renegotiation (playlists, switching recordings):

```ts
import { createMp4WebmRegister, installPolyfill } from "werift/polyfill";

const clip = createMp4WebmRegister({ path: "./media/first.webm" });
installPolyfill({ mediaRegister: [clip] });
const stream = await navigator.mediaDevices.getUserMedia({ video: true });
pc.addTrack(stream.getVideoTracks()[0], stream);

// Later: the same track continues with the next file from its beginning.
await clip.replaceSource({ path: "./media/second.webm" });
```

- **No live track** (before the first `getUserMedia`, after `prepare` only, or
  after every acquired track stopped): the promise resolves at once and
  nothing is opened. The next `prepare` / `getUserMedia` opens the new source,
  and `kinds` / `mimeType` follow it. A register whose `prepare` failed is
  selectable again once a later `prepare` succeeds.
- **Live tracks**: the new source is opened and checked before anything
  changes. Then the running playback ends and the new source starts from its
  beginning under the same tracks: RTP sequence numbers / timestamps and the
  VP8 PictureID continue, and the first video frame is the new source's first
  key frame. `loop` applies to the new source, and a source that already ended
  (`loop: false`) starts playing again.
- **The codec cannot change.** The new source needs every live kind
  (`NotFoundError` otherwise) with the same codec as the live track: MIME type,
  clock rate, Opus channels, H.264 `packetization-mode` / the profile of
  `profile-level-id` (the level may differ), and the `codecs` hint (`OverconstrainedError`, constraint `mimeType`). Kinds
  only the new file has are ignored. Kinds without a live track at the switch
  are no longer served: they leave `kinds`, and `getUserMedia` for them
  rejects with `NotFoundError`, whatever their codec in the new file among the
  supported ones (H.264, VP8, VP9, AV1, Opus). To change the codec, create
  another register / track and use `RTCRtpSender.replaceTrack`.
- Unreadable or unsupported files reject with `NotReadableError`. This includes
  a file with a track of an unsupported codec (for example AAC) in a kind the
  register has, even when that kind is not live, as when the register opens
  the file first. A newer call,
  `signal` or `register.stop()` cancels a pending call with `AbortError`
  (whatever the abort reason). On every rejection the current source keeps
  playing.
- **`register.stop()` is not terminal.** The polyfill's uninstall calls it: it
  stops the acquired tracks and cancels pending `getUserMedia` /
  `replaceSource` calls (`AbortError`). The same register can be installed
  again; the next `getUserMedia` opens the current source again (a `stream`
  source from its temporary file, if it had been written to the end), and a `replaceSource` after
  `stop()` switches lazily because no track is live.
- **`register.dispose()` ends the register.** It stops it and closes the
  temporary file of a `stream` source at once (instead of at garbage
  collection, which Node.js warns about). Call it after uninstall when the
  register is no longer needed; `prepare`, `getUserMedia` through it and
  `replaceSource` then reject with `InvalidStateError`.
- **Cancellation ends at the switch.** The new file is opened first; then the
  checks and the switch run in one synchronous step. An abort before that
  step rejects and leaves the current source playing; once the switch happened
  the call resolves, even if `signal` aborts afterwards.

There is no end-of-media event yet; a playlist schedules the next
`replaceSource()` itself. For a seekable, remotely controlled file source
per connection, use `createRemoteMediaPlayer` from `werift/nonstandard`
instead (see `examples/mediachannel/remote_player`).

### RTP/RTCP input

Use a UDP socket when a process such as GStreamer or FFmpeg writes RTP to a
port:

```ts
import {
  createRtpRtcpRegister,
  installPolyfill,
} from "werift/polyfill";

const uninstall = installPolyfill({
  mediaRegister: [
    createRtpRtcpRegister({
      mimeType: "video/VP8",
      udp: { address: "127.0.0.1", port: 5004 },
      payloadType: 96,
    }),
  ],
});

const stream = await navigator.mediaDevices.getUserMedia({ video: true });
// Stop the source and remove the installed globals when the peer is finished.
uninstall();
```

The source can instead be a Node `Readable` or a Web
`ReadableStream<Uint8Array>`. Stream input uses a 4-byte unsigned big-endian
length prefix for each RTP or RTCP record. UDP treats one datagram as one
record. RTP/RTCP mux is supported; RTCP packets are delivered through the
track's RTCP path.

`clockRate`, `channels`, `payloadType`, `parameters`, and
`rtcpFeedback` can be supplied when the advertised codec needs an explicit
value. If `clockRate` is omitted, Opus uses 48 kHz, other audio uses 8 kHz,
and video uses 90 kHz.

### Encoded binary input

Encoded input uses the same UDP/stream source forms, but each record is an
encoded access unit rather than an RTP packet:

```ts
import {
  createEncodedBinaryRegister,
  installPolyfill,
} from "werift/polyfill";

const register = createEncodedBinaryRegister({
  mimeType: "audio/opus",
  stream: encodedAccessUnitStream,
  clockRate: 48_000,
});
```

The register packetizes each access unit and derives RTP timestamps from the
arrival interval and codec clock rate. Input framing is still a 4-byte length
prefix for streams and one access unit per UDP datagram.

### Custom callback sources

Use `createCallbackRegister()` when the application already owns capture,
decoding, or packet production:

```ts
import {
  createCallbackRegister,
  installPolyfill,
} from "werift/polyfill";

const register = createCallbackRegister({
  mimeType: "video/VP8",
  kinds: ["video"],
  deviceId: "camera-1",
  async createTracks({ kind, constraints, signal }) {
    return createTracksFromApplicationSource({
      kind,
      constraints,
      signal,
    });
  },
});

installPolyfill({ mediaRegister: [register] });
```

`createCallbackRegister()` fills a missing track codec from `mimeType`. The
callback remains responsible for applying source-specific settings such as
resolution, frame rate, or facing mode and for rejecting settings it cannot
provide.

## Constraints and device selection

The polyfill exposes `navigator.mediaDevices.getUserMedia()` and
`enumerateDevices()` over the registered sources. It follows the familiar
audio/video constraint shape while using register metadata to choose a source.

### Request shape

```ts
const stream = await navigator.mediaDevices.getUserMedia({
  audio: {
    deviceId: { exact: "microphone-1" },
    groupId: { ideal: "room-a" },
    mimeType: { ideal: "audio/opus" },
  },
  video: {
    width: 1280,
    height: 720,
    frameRate: { ideal: 30 },
    facingMode: "user",
  },
});
```

At least one of `audio` or `video` must be truthy. `true` is normalized to
an empty constraint object. `getDisplayMedia()` is currently an alias for the
same register-backed operation; it does not provide OS display capture.

### Selection constraints

The following fields are used to select a register:

| Field | Supported values |
| --- | --- |
| `deviceId` | A string, list, `{ exact }`, or `{ ideal }` |
| `groupId` | A string, list, `{ exact }`, or `{ ideal }` |
| `mimeType` | A string, list, `{ exact }`, or `{ ideal }` |

Basic `exact` values filter candidates. Basic `ideal` values influence the
fitness distance, while `advanced` entries narrow the candidates only when an
entry still leaves at least one match. If multiple candidates have the same
fitness distance, registration order wins. Dual-kind registers may advertise
`mimeTypeByKind`; selection then compares the placeholder for the requested
kind instead of the single `mimeType` string.

`getSupportedConstraints()` reports the three selection fields above. Other
constraint keys are not used by the built-in selector.

### Constraints passed to custom registers

The selected register receives a normalized request:

```ts
{
  kind: "video",
  deviceId: "camera-1",
  constraints: {
    width: 1280,
    height: 720,
    frameRate: 30,
    facingMode: "user",
  },
  signal,
}
```

`width`, `height`, `frameRate`, `facingMode`, and application-specific
keys are preserved for the register. The built-in registers do not resize,
re-encode, or otherwise apply those settings; a custom register must apply
them or throw `OverconstrainedError` when it cannot satisfy them.

The `signal` is aborted when the owning polyfill is uninstalled. Custom
registers should stop pending I/O and reject promptly when it is aborted.

### Enumerating devices

`enumerateDevices()` prepares the registers and returns one entry per
registered media kind. Each entry includes `deviceId`, `groupId`, `label`,
and `kind` (`audioinput` or `videoinput`).

Explicit IDs are stable for the lifetime of the register. Registers without an
ID receive generated IDs such as `werift-device-1`. Duplicate explicit IDs
are rejected during installation rather than producing ambiguous selection.

### Errors

| Error | Typical cause |
| --- | --- |
| `TypeError` | Neither media kind was requested, or installer options are invalid. |
| `NotFoundError` | No register provides the requested kind, or a file has no requested track. |
| `OverconstrainedError` | Required `deviceId`, `groupId`, `mimeType`, or source-specific setting cannot be met. |
| `NotReadableError` | A source cannot be opened, prepared, or read. |
| `AbortError` | Acquisition was cancelled by cleanup or an aborted source. |

If a register fails during preparation, it is excluded from selection for
subsequent requests during that installation. A source failure is surfaced as
`NotReadableError` when no usable register remains for the requested kind.

## TypeScript entrypoints and compatibility

### Choose the entrypoint for your `lib` configuration

| Project configuration | Import |
| --- | --- |
| Node.js TypeScript without DOM types, such as `lib: ["esnext"]` | `werift/polyfill` |
| TypeScript project that includes `lib.dom` | `werift/polyfill/dom` |

Both imports expose the same runtime functions. The difference is the global
type declaration used by TypeScript:

```ts
// tsconfig without lib.dom
import { installPolyfill } from "werift/polyfill";

const uninstall = installPolyfill({ mediaRegister: [] });
const pc = new RTCPeerConnection();
void navigator.mediaDevices.getUserMedia;
uninstall();
void pc;
```

```ts
// tsconfig with lib.dom; this block demonstrates type augmentation.
import { installPolyfill } from "werift/polyfill/dom";

const uninstall = installPolyfill({ mediaRegister: [] });
const track = undefined as MediaStreamTrack;
track.writeRtp;
track.writeRtcp;
track.onReceiveRtp;
track.onReceiveRtcp;
uninstall();
```

The `/dom` entrypoint keeps the standard DOM constructor types and augments
`MediaStreamTrack` with werift's packet-oriented methods and events. Neither
entrypoint installs globals merely by being imported; `installPolyfill()` is
still required.

Without `lib.dom`, `werift/polyfill` also declares the global
`MediaStreamTrack` and `MediaStream` types as werift's classes, so annotations
in the application and in a library's `.d.ts` (for example `mediasoup-client`)
keep their type instead of resolving to nothing.

### Passing werift tracks to DOM-typed libraries

werift's `MediaStreamTrack` and `MediaStream` are structurally compatible with
the DOM types: they have `contentHint`, `onended` / `onmute` / `onunmute`,
`getSettings()` / `getConstraints()` / `getCapabilities()` /
`applyConstraints()`, and `MediaStream` is an event target with `onaddtrack` /
`onremovetrack`. A werift track can therefore be passed to an API typed with the
DOM `MediaStreamTrack`, such as `mediasoup-client`'s `produce()`, without a
cast:

```ts
// tsconfig with lib.dom
import { installPolyfill, MediaStreamTrack } from "werift/polyfill/dom";

const uninstall = installPolyfill({ mediaRegister: [] });
// lib.dom's global MediaStreamTrack constructor takes no argument; the one of
// werift/polyfill/dom is werift's class typed as the DOM MediaStreamTrack.
const track = new MediaStreamTrack({ kind: "audio" });
const producer = await sendTransport.produce({
  track,
  appData: { type: "webcam" },
});
```

`import { MediaStreamTrack } from "werift"` works as well; its tracks are
assignable to the DOM type and keep werift's own type (`writeRtp`, `uuid`, …).
`werift/polyfill/dom` exports `MediaStream` the same way.

What werift implements of these members (the compatibility werift claims is
the type assignment and the members such libraries use; anything else follows
werift's own behavior):

- `getSettings()` of a `getUserMedia()` track reports the `deviceId`,
  `groupId` and `mimeType` its register was selected by; another track reports
  what its codec tells (`mimeType`, and `sampleRate` / `channelCount` for
  audio). After `stop()` it reports only `deviceId` / `groupId`, as the DOM
  does for an ended track. `getCapabilities()` reports only `deviceId` /
  `groupId`.
- `applyConstraints()` cannot reconfigure a source: it rejects with
  `OverconstrainedError` when a required (`exact`) `deviceId`, `groupId` or
  `mimeType` does not match the current settings, and otherwise stores the
  constraints that `getConstraints()` returns. A required (`exact` / `min` /
  `max`) constraint on any other name (for example `width`) also rejects with
  `OverconstrainedError`; an optional one (`ideal`) is kept as given. A
  rejected call keeps the previous constraints. `clone()` keeps
  `contentHint`, the settings and the constraints.
- Events follow the DOM `EventTarget`: `addEventListener` accepts a function
  or a `{ handleEvent }` object, ignores a duplicate, and honors `once`,
  `passive` and `signal`; an `on<type>` handler is a listener at the position
  where it was first set (setting `null` removes it), so `dispatchEvent` calls
  it, and a handler returning `false` cancels a cancelable event;
  `dispatchEvent` returns `false` only when a cancelable event was canceled.
  An exception thrown by a listener or handler is logged (`DEBUG=werift*`)
  and does not stop the other listeners, `dispatchEvent`, `stop()` or the
  polyfill's cleanup. `event.target` is not set.
- werift dispatches `"ended"` when `stop()` is called (once per track; the
  DOM does not fire it for `stop()`). It never dispatches `"mute"` /
  `"unmute"` / `"addtrack"` / `"removetrack"` itself, so those handlers run only
  for an event the application dispatches.

The reverse direction stays typed by werift: werift's own APIs
(`new MediaStream([...])`, `addTrack()`, `RTCRtpSender.replaceTrack()`) take
werift tracks, so a value typed as the DOM `MediaStreamTrack` (for example
`consumer.track` of `mediasoup-client`) needs to be narrowed with
`track instanceof MediaStreamTrack` (werift's class) first.

### Browser-shaped session descriptions

`RTCSessionDescription` accepts the browser-style initialization object, from
the polyfill global and from the core `werift` entrypoint alike:

```ts
const description = new RTCSessionDescription({
  type: "offer",
  sdp: offerSdp,
});
```

The polyfill installs the core class itself as the global, so descriptions
werift creates (`pc.localDescription`, `createOffer()`) are
`instanceof RTCSessionDescription`, as in a browser. The older
`new RTCSessionDescription(sdp, type)` form is still accepted for backward
compatibility.

### Data channel binary messages

Connections created through the polyfill use the W3C default
`binaryType === "arraybuffer"` (`compatibility: "standard"`), so binary
messages arrive as `ArrayBuffer` (set `channel.binaryType = "blob"` for
`Blob`). The core `werift` entrypoint keeps `"nodebuffer"` (Node.js `Buffer`);
choose per connection with `peerConnectionConfig: { dataChannelBinaryType }`
or the constructor configuration.

### Runtime scope

The polyfill does not add OS camera or microphone capture, browser codecs,
rendering, or a browser event loop. Supply media through one or more registers
and configure signaling separately. A Node User-Agent is filled in only to
help browser-oriented libraries choose a compatible code path.
