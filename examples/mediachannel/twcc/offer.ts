import { Event } from "rx.mini";
import { WebSocketServer } from "ws";
import {
  type LightweightBandwidthEstimator,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  useAbsSendTime,
  useTransportWideCC,
} from "../../../packages/webrtc/src";

const server = new WebSocketServer({ port: 8888 });
console.log("start");

server.on("connection", async (socket) => {
  const onMessage = new Event<[any]>();
  socket.on("message", (data: any) => {
    onMessage.execute(data);
  });

  const receiver = new RTCPeerConnection({
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: "video/VP8",
          clockRate: 90000,
          rtcpFeedback: [
            { type: "ccm", parameter: "fir" },
            { type: "nack" },
            { type: "nack", parameter: "pli" },
            { type: "goog-remb" },
            { type: "transport-cc" },
          ],
        }),
      ],
    },
    headerExtensions: { video: [useAbsSendTime(), useTransportWideCC()] },
  });
  const sender = new RTCPeerConnection({
    // Default BWE is "lightweight". Use "gcc", false/"none" to disable, or a factory.
    // bandwidthEstimator: "gcc",
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: "video/VP8",
          clockRate: 90000,
          rtcpFeedback: [
            { type: "ccm", parameter: "fir" },
            { type: "nack" },
            { type: "nack", parameter: "pli" },
            { type: "goog-remb" },
            { type: "transport-cc" },
          ],
        }),
      ],
    },
    headerExtensions: { video: [useAbsSendTime(), useTransportWideCC()] },
  });
  const receiverTransceiver = receiver.addTransceiver("video", {
    direction: "recvonly",
  });
  const senderTransceiver = sender.addTransceiver("video", {
    direction: "sendonly",
  });
  // Set an encoder from rtpSender.onTargetBitrate; onAvailableBitrate is the estimate itself
  // (both bps, change-only; survive an estimator swap).
  // onCongestion is LightweightBandwidthEstimator-only (the default BWE).
  // Connection-wide GCC: new RTCPeerConnection({ bandwidthEstimator: "gcc" }).
  // Per-sender: rtpSender.setBandwidthEstimator(new GccBandwidthEstimator()).
  const rtpSender = senderTransceiver.sender;
  rtpSender.onAvailableBitrate.subscribe((bps) =>
    console.log("availableBitrate", bps),
  );
  rtpSender.onTargetBitrate.subscribe((bps) =>
    console.log("targetBitrate", bps),
  );
  const lightweightBwe = rtpSender.senderBWE as LightweightBandwidthEstimator;
  lightweightBwe.onCongestion.subscribe((b) => console.log("congestion", b));

  receiverTransceiver.onTrack.subscribe(async (track) => {
    track.onReceiveRtp.once((rtp) => {
      receiverTransceiver.receiver.sendRtcpPLI(rtp.header.ssrc);
      setInterval(() => {
        receiverTransceiver.receiver.sendRtcpPLI(rtp.header.ssrc);
      }, 1000);
    });
    senderTransceiver.sender.replaceTrack(track);
  });

  {
    await receiver.setLocalDescription(await receiver.createOffer());
    socket.send(JSON.stringify(receiver.localDescription));
    const [data] = await onMessage.asPromise();
    receiver.setRemoteDescription(JSON.parse(data));
  }

  {
    await sender.setLocalDescription(await sender.createOffer());
    socket.send(JSON.stringify(sender.localDescription));
    const [data] = await onMessage.asPromise();
    sender.setRemoteDescription(JSON.parse(data));
  }
});
