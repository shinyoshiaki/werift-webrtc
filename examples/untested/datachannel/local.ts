import {
  type RTCDataChannel,
  RTCPeerConnection,
} from "../../../packages/webrtc/src";

(async () => {
  const pcOffer = new RTCPeerConnection({});
  const pcAnswer = new RTCPeerConnection({});

  const dc = pcOffer.createDataChannel("chat");

  dc.stateChanged.subscribe((state) => {
    if (state === "open") {
      console.log("offer send", Buffer.from("hello"));
      dc.send(Buffer.from("hello"));
      console.log("offer sent");
    }
  });
  dc.onMessage.subscribe((v) => console.log("offer", v.toString()));

  pcAnswer.onDataChannel.subscribe((channel) => {
    channel.onMessage.subscribe((v) => console.log("answer", v.toString()));
    console.log("answer send", Buffer.from("hi"));
    channel.send(Buffer.from("hi"));
    console.log("answer sent");
  });

  const offer = await pcOffer.createOffer()!;
  await pcOffer.setLocalDescription(offer);
  await pcAnswer.setRemoteDescription(pcOffer.localDescription!);

  const answer = await pcAnswer.createAnswer()!;
  await pcAnswer.setLocalDescription(answer);
  await pcOffer.setRemoteDescription(pcAnswer.localDescription!);

  await assertIceConnected(pcOffer, pcAnswer);
  await assertDataChannelOpen(dc);
})();

async function assertIceConnected(
  pc1: RTCPeerConnection,
  pc2: RTCPeerConnection,
) {
  const isConnected = (state: string) =>
    state === "connected" || state === "completed";
  const wait = (pc: RTCPeerConnection) =>
    new Promise<void>((r) => {
      if (isConnected(pc.iceConnectionState)) return r();
      pc.iceConnectionStateChange.subscribe((v) => {
        if (isConnected(v)) {
          r();
        }
      });
    });

  await Promise.all([wait(pc1), wait(pc2)]);
}

async function assertDataChannelOpen(dc: RTCDataChannel) {
  if (dc.readyState === "open") return;
  return new Promise<void>((r) => {
    dc.stateChanged.subscribe((v) => {
      if (v === "open") {
        r();
      }
    });
  });
}
