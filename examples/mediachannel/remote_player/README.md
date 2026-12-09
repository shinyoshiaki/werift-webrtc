# Remote media player (`createRemoteMediaPlayer`)

werift (Node.js) plays an MP4 / WebM file and sends it to the browser as
WebRTC audio / video. The browser controls playback over a DataChannel named
`"control"`: it shows the total duration and the current position, and has a
seek bar and a play / pause button. A seek restarts from the **key frame at or
before** the requested position, so the browser can decode right away; the
page shows both the requested and the actual position.
- `server.ts`: WebSocket signaling on port 8890, `installPolyfill` once per
  process (browser-style `RTCPeerConnection` / `onxxx` handlers), one
  `createRemoteMediaPlayer` per connection (each tab seeks independently),
  `player.mediaStream` passed to `addTransceiver`, and `player.stop()` when
  the connection or the WebSocket closes.
- `index.html`: plain JavaScript page (no build step).

Supported files: MP4 / WebM with H.264, VP8, VP9, AV1 and Opus. The server
offers the file's own codecs (`new RTCPeerConnection({ codecs })`; the default
video codec list is VP8 only). An H.264 file negotiates with the browser's
H.264 of the same profile at any level (a level 1.3 `42c00d` MP4 plays with
Chrome's `42e01f`). The browser has to accept the file's codecs (VP8 / Opus
files work everywhere).

## Run

```sh
cd examples/mediachannel/remote_player
node --import ../../../tools/node-ts/register.mjs server.ts ./recorded.webm
# or: WERIFT_EXAMPLE_MEDIA_PATH=./recorded.webm node --import ... server.ts
# default file: ~/Downloads/test.webm. WERIFT_EXAMPLE_LOOP=1 loops the file.
```

Open `index.html` in Chrome (for example `npx serve .` in this directory, or
the file directly) and press **start**.

## Play a file recorded by werift

The recording examples write files you can pass as they are:

```sh
cd examples/save_to_disk
node --import ../../tools/node-ts/register.mjs vp8.ts   # open answer.html, record, then Ctrl+C
# → ./vp8-<timestamp>.webm (MediaRecorder; mp4/*.ts write MP4)

cd ../mediachannel/remote_player
node --import ../../../tools/node-ts/register.mjs server.ts ../../save_to_disk/vp8-<timestamp>.webm
```

`MediaRecorder` with `path` writes Cues (the seek index) and Duration when the
recording stops, so seeking is fast. A recording that was interrupted (or a
`stream` output) has no Cues; it still plays and seeks, but each seek scans
the file.

## Play a file from cloud storage (range reads)

`source` plays a file the server does not have locally: the player asks for
the byte ranges it needs (the header, the index for a seek, the media it
sends) and keeps at most a 1 MiB cache, so a long recording plays and seeks
without being downloaded. `end` is exclusive: an HTTP `Range` header is
`bytes=${start}-${end - 1}` (GCS `createReadStream({ start, end: end - 1 })`,
S3 `GetObject` with the same `Range`). Returning the response body as a stream
keeps less in memory than a whole buffer. To try it, replace the `path` input
in `server.ts` with:

```ts
const url = "https://storage.example.com/recordings/recorded.webm";
const head = await fetch(url, { method: "HEAD" });
const player = await createRemoteMediaPlayer({
  source: {
    size: Number(head.headers.get("content-length")),
    read: async (start, end, { signal }) => {
      const response = await fetch(url, {
        headers: { Range: `bytes=${start}-${end - 1}` },
        signal, // aborted by player.stop()
      });
      if (response.status !== 206 || !response.body) {
        throw new Error(`range ${start}-${end - 1}: HTTP ${response.status}`);
      }
      return response.body;
    },
  },
});
```

A WebM needs Cues reachable from its SeekHead (as written by mediabunny, for
example) to seek by range reads; otherwise, as for a werift `MediaRecorder`
recording, the player reads the whole file once to find its duration.
`stream` input (for example a `fetch` body without `Range`) plays from the
start only: it cannot seek or loop.

## Control plane messages (JSON strings on the `"control"` DataChannel)

| Direction      | Message                                                                                                        | When                                            |
| -------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Node → Browser | `{ "type": "metadata", "duration": number, "hasAudio": boolean, "hasVideo": boolean }`                         | the channel opened and the connection is up     |
| Node → Browser | `{ "type": "position", "position": number, "state": "idle" \| "playing" \| "paused" \| "ended" \| "stopped" }` | every 250 ms and on every state change          |
| Node → Browser | `{ "type": "seeked", "requested": number, "actual": number }`                                                  | a seek finished (`actual` = key frame position) |
| Node → Browser | `{ "type": "ended" }` / `{ "type": "error", "message": string }`                                               | end of file (without loop) / errors             |
| Browser → Node | `{ "type": "seek", "position": number }`                                                                       | seek (seconds)                                  |
| Browser → Node | `{ "type": "play" }` / `{ "type": "pause" }`                                                                   | play / pause                                    |

Invalid messages (not JSON, a non-finite `position`, an unknown `type`) are
answered with `error`; the server keeps running. Resuming after `pause`
restarts from the key frame at or before the paused position, so a little
may be replayed.
