// Remote media player sample: werift plays a recorded file to the browser and
// the browser controls it (seek / play / pause) over a DataChannel.
//
//   node --import ../../../tools/node-ts/register.mjs server.ts [file.webm|file.mp4]
//   open index.html (http://localhost:<any static server>/index.html)
//
// See README.md.
import { WebSocketServer } from "ws";
import {
  createRemoteMediaPlayer,
  type RemoteMediaPlayer,
} from "../../../packages/webrtc/src/nonstandard";
import { installPolyfill } from "../../../packages/webrtc/src/polyfill";

// Once per process. getUserMedia is not used, so no register is needed.
const uninstall = installPolyfill({ mediaRegister: [] });

const mediaPath =
  process.argv[2] ??
  process.env.WERIFT_EXAMPLE_MEDIA_PATH ??
  "~/Downloads/test.webm";
const loop = process.env.WERIFT_EXAMPLE_LOOP === "1";
const port = 8890;

const server = new WebSocketServer({ port });
console.log("start", { port, mediaPath, loop });

type ControlMessage = { type?: unknown; position?: unknown };

server.on("connection", async (socket) => {
  // Subscribe before the first await: a browser that leaves while the file is
  // opening must still release what is created afterwards.
  let socketClosed = false;
  let cleanup: (() => void) | undefined;
  socket.on("close", () => {
    socketClosed = true;
    cleanup?.();
  });

  // One player per connection: position, state and seeks are not shared.
  let player: RemoteMediaPlayer;
  try {
    player = await createRemoteMediaPlayer({ path: mediaPath, loop });
  } catch (error) {
    console.error("cannot open media", error);
    socket.close();
    return;
  }
  if (socketClosed) {
    player.stop();
    return;
  }
  console.log("opened", {
    duration: player.duration,
    audio: player.audio?.codec?.mimeType,
    video: player.video?.codec?.mimeType,
  });
  const pc = new RTCPeerConnection();

  // The player's MediaStream: a=msid groups audio and video in the browser.
  // Its tracks have the file's codecs, so the offer only carries those.
  const stream = player.mediaStream;
  for (const track of stream.getTracks()) {
    pc.addTransceiver(track, { direction: "sendonly", streams: [stream] });
  }

  const control = pc.createDataChannel("control");
  const send = (message: object) => {
    if (control.readyState === "open") {
      control.send(JSON.stringify(message));
    }
  };
  const sendPosition = () =>
    send({
      type: "position",
      position: player.currentTime,
      state: player.state,
    });

  // A startup error of play() is reported both by onError and by the play()
  // rejection (the same Error object): forward each error once.
  const reported = new WeakSet<object>();
  const reportError = (error: unknown) => {
    if (typeof error === "object" && error !== null) {
      if (reported.has(error)) {
        return;
      }
      reported.add(error);
    }
    send({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  };

  // Start once the connection is up and the control plane is open.
  let connected = false;
  let opened = false;
  const startIfReady = () => {
    if (!connected || !opened) {
      return;
    }
    send({
      type: "metadata",
      duration: player.duration,
      hasAudio: player.audio != undefined,
      hasVideo: player.video != undefined,
    });
    if (player.state === "idle") {
      player.play().catch((error) => {
        // pause() right after the start rejects play() with AbortError: not an error.
        if ((error as Error)?.name !== "AbortError") {
          reportError(error);
        }
      });
    } else {
      sendPosition();
    }
  };

  control.onopen = () => {
    opened = true;
    startIfReady();
  };
  control.onmessage = async (event) => {
    let message: ControlMessage;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      send({ type: "error", message: "invalid JSON" });
      return;
    }
    try {
      switch (message.type) {
        case "seek":
          if (
            typeof message.position !== "number" ||
            !Number.isFinite(message.position)
          ) {
            send({ type: "error", message: "invalid position" });
            return;
          }
          // seeked is sent from onSeeked.
          await player.seek(message.position);
          break;
        case "play":
          await player.play();
          break;
        case "pause":
          player.pause();
          break;
        default:
          send({ type: "error", message: "unknown type" });
      }
    } catch (error) {
      // A seek superseded by a newer one rejects with AbortError: not an error.
      if ((error as Error)?.name !== "AbortError") {
        reportError(error);
      }
    }
  };

  player.onSeeked.subscribe(({ requested, actual }) => {
    console.log("seeked", { requested, actual });
    send({ type: "seeked", requested, actual });
  });
  player.onStateChange.subscribe((state) => {
    console.log("state", state);
    sendPosition();
  });
  player.onEnded.subscribe(() => send({ type: "ended" }));
  player.onError.subscribe(reportError);
  const ticker = setInterval(sendPosition, 250);

  // The peer connection does not stop the player: stop it explicitly.
  let disposed = false;
  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    clearInterval(ticker);
    player.stop();
    pc.close();
    console.log("disposed");
  };
  pc.onconnectionstatechange = () => {
    console.log("connection state", pc.connectionState);
    if (pc.connectionState === "connected") {
      connected = true;
      startIfReady();
    }
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      dispose();
    }
  };
  cleanup = dispose;

  // Signaling: werift offers, the browser answers (non-trickle).
  try {
    await pc.setLocalDescription(await pc.createOffer());
  } catch (error) {
    // The browser may leave while the offer is created (dispose closed pc).
    if (!disposed) {
      console.error("createOffer", error);
      dispose();
    }
    return;
  }
  if (disposed) {
    return;
  }
  socket.send(JSON.stringify(pc.localDescription));
  socket.on("message", (data) => {
    pc.setRemoteDescription(JSON.parse(data.toString())).catch((error) => {
      console.error("setRemoteDescription", error);
      dispose();
    });
  });
});

process.on("SIGINT", () => {
  server.close();
  uninstall();
  process.exit(0);
});
