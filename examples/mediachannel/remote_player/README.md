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

Supported files: MP4 / WebM with H.264, VP8, VP9, AV1 and Opus. The browser
has to accept the file's codecs (VP8 / Opus files work everywhere).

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
