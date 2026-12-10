import { WebSocketServer } from "ws";
import { RTCPeerConnection } from "../../../packages/webrtc/src";

const server = new WebSocketServer({ port: 8888 });
console.log("start");

server.on("connection", async (socket) => {
  // See "Trickle ICE" in packages/webrtc/README.md.
  const pc = new RTCPeerConnection({ iceGatheringCompletion: "standard" });
  pc.onIceCandidate.subscribe((candidate) => {
    if (candidate) {
      socket.send(JSON.stringify(candidate));
    }
  });

  const transceiver = pc.addTransceiver("video");
  transceiver.onTrack.subscribe((track) =>
    transceiver.sender.replaceTrack(track),
  );

  await pc.setLocalDescription(await pc.createOffer());
  const sdp = JSON.stringify(pc.localDescription);
  socket.send(sdp);

  socket.on("message", (data: any) => {
    const msg = JSON.parse(data);
    if (msg.candidate) {
      pc.addIceCandidate(msg);
    } else {
      pc.setRemoteDescription(msg);
    }
  });
});
