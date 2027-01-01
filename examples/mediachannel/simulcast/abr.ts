import { Event } from "rx.mini";
import { WebSocketServer } from "ws";
import {
  type LightweightBandwidthEstimator,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  useAbsSendTime,
  useFIR,
  useNACK,
  usePLI,
  useREMB,
  useSdesRTPStreamId,
  useTransportWideCC,
  useTWCC,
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
          rtcpFeedback: [useFIR(), useNACK(), usePLI(), useREMB(), useTWCC()],
        }),
      ],
    },
    headerExtensions: {
      video: [useAbsSendTime(), useSdesRTPStreamId(), useTransportWideCC()],
    },
  });
  const sender = new RTCPeerConnection({
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: "video/VP8",
          clockRate: 90000,
          rtcpFeedback: [useFIR(), useNACK(), usePLI(), useREMB(), useTWCC()],
        }),
      ],
    },
    headerExtensions: { video: [useAbsSendTime(), useTransportWideCC()] },
  });
  const receiverTransceiver = receiver.addTransceiver("video", {
    direction: "recvonly",
    simulcast: [
      { rid: "high", direction: "recv" },
      { rid: "low", direction: "recv" },
    ],
  });

  const senderTransceiver = sender.addTransceiver("video", {
    direction: "sendonly",
  });
  let state = "high";

  receiverTransceiver.onTrack.subscribe(async (track) => {
    if (track.rid === state) {
      senderTransceiver.sender.replaceTrack(track);
    }
    const [rtp] = await track.onReceiveRtp.asPromise();
    setInterval(() => {
      receiverTransceiver.receiver.sendRtcpPLI(rtp.header.ssrc);
    }, 1000);
  });
  // Default BWE is lightweight cumulative (LightweightBandwidthEstimator).
  // Connection-wide GCC: new RTCPeerConnection({ bandwidthEstimator: "gcc" })
  //   or disable with bandwidthEstimator: false.
  // Per-sender: senderTransceiver.sender.setBandwidthEstimator(new GccBandwidthEstimator()).
  // Choose layers from rtpSender.onAvailableBitrate (survives estimator swap); unit is bps, change-only.
  const rtpSender = senderTransceiver.sender;
  rtpSender.onAvailableBitrate.subscribe((bitrate) => console.log({ bitrate }));
  // onCongestionScore / onCongestion are lightweight-only (not on BandwidthEstimator).
  const lightweightBwe = rtpSender.senderBWE as LightweightBandwidthEstimator;
  lightweightBwe.onCongestionScore.subscribe((score) => {
    console.log({ score });
    if (score >= 5) {
      if (state != "low") {
        console.log("low");
        state = "low";
        senderTransceiver.sender.replaceTrack(
          receiverTransceiver.receiver.trackByRID["low"],
        );
      }
    } else {
      if (state != "high") {
        console.log("high");
        state = "high";
        senderTransceiver.sender.replaceTrack(
          receiverTransceiver.receiver.trackByRID["high"],
        );
      }
    }
  });
  lightweightBwe.onCongestion.subscribe((congestion) =>
    console.log({ congestion }),
  );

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
