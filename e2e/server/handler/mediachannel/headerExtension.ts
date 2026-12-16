import type { ChildProcess } from "child_process";
import type { Socket } from "dgram";
import type { AcceptFn } from "protoo-server";
import {
  MediaStreamTrack,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
  RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
  type RTCRtpTransceiver,
  RTP_EXTENSION_URI,
  RtcpTransportLayerFeedback,
  RtpPacket,
  TransportWideCC,
  useOPUS,
} from "../../";
import { DtlsKeysContext } from "../../fixture";
import { spawnGstreamerPipeline, stopGstreamerProcess } from "../../gstreamer";
import { closeUdpSource, openUdpSource } from "../../udpSource";

/**
 * react-x11-components PR #1472 (Google Meet over werift): the RTP header
 * extension IDs and RTX payload types werift offers / answers to the browser.
 */

const ext = (uri: string, id?: number) =>
  new RTCRtpHeaderExtensionParameters(id === undefined ? { uri } : { uri, id });

const feedback = [
  { type: "ccm", parameter: "fir" },
  { type: "nack" },
  { type: "nack", parameter: "pli" },
  { type: "goog-remb" },
];
const videoCodec = (mimeType: string, payloadType?: number) =>
  new RTCRtpCodecParameters({
    mimeType,
    clockRate: 90000,
    rtcpFeedback: feedback,
    ...(payloadType === undefined ? {} : { payloadType }),
  });
const rtx = (payloadType?: number, apt?: number) =>
  new RTCRtpCodecParameters({
    mimeType: "video/rtx",
    clockRate: 90000,
    ...(payloadType === undefined ? {} : { payloadType }),
    ...(apt === undefined ? {} : { parameters: `apt=${apt}` }),
  });

/**
 * - `shared`: no ID for the URIs both kinds use (one ID per URI in BUNDLE),
 *   an explicit ID for video-orientation; RTX 97 / 99 with explicit PTs, as
 *   the downstream PR configures.
 * - `perKind`: abs-send-time with a different explicit ID per kind.
 * - `twoByte`: IDs above 14 (mid 15, transport-cc 100, abs-send-time 200),
 *   so werift sends the RFC 8285 two-byte header form.
 */
export type HeaderExtensionVariant = "shared" | "perKind" | "twoByte";

const offerConfigs: Record<HeaderExtensionVariant, RTCPeerConnectionConfig> = {
  shared: {
    codecs: {
      audio: [useOPUS()],
      video: [
        videoCodec("video/VP8", 96),
        rtx(97, 96),
        videoCodec("video/VP9", 98),
        rtx(99, 98),
      ],
    },
    headerExtensions: {
      audio: [
        ext(RTP_EXTENSION_URI.audioLevelIndication),
        ext(RTP_EXTENSION_URI.absSendTime),
        ext(RTP_EXTENSION_URI.transportWideCC),
        ext(RTP_EXTENSION_URI.sdesMid),
      ],
      video: [
        ext(RTP_EXTENSION_URI.absSendTime),
        ext(RTP_EXTENSION_URI.transportWideCC),
        ext(RTP_EXTENSION_URI.sdesMid),
        ext(RTP_EXTENSION_URI.videoOrientation, 13),
      ],
    },
  },
  perKind: {
    codecs: {
      audio: [useOPUS()],
      video: [videoCodec("video/VP8"), rtx()],
    },
    headerExtensions: {
      audio: [
        ext(RTP_EXTENSION_URI.absSendTime, 2),
        ext(RTP_EXTENSION_URI.sdesMid, 4),
      ],
      video: [
        ext(RTP_EXTENSION_URI.absSendTime, 9),
        ext(RTP_EXTENSION_URI.sdesMid, 4),
        ext(RTP_EXTENSION_URI.transportWideCC),
      ],
    },
  },
  twoByte: {
    codecs: {
      audio: [useOPUS()],
      video: [
        new RTCRtpCodecParameters({
          mimeType: "video/VP8",
          clockRate: 90000,
          rtcpFeedback: [...feedback, { type: "transport-cc" }],
        }),
        rtx(),
      ],
    },
    headerExtensions: {
      audio: [ext(RTP_EXTENSION_URI.sdesMid, 15)],
      video: [
        ext(RTP_EXTENSION_URI.sdesMid, 15),
        ext(RTP_EXTENSION_URI.transportWideCC, 100),
        ext(RTP_EXTENSION_URI.absSendTime, 200),
      ],
    },
  },
};

/** The answering werift: no IDs or PTs, abs-send-time on an ID the browser does not use. */
const answerConfig: RTCPeerConnectionConfig = {
  codecs: {
    audio: [useOPUS()],
    video: [videoCodec("video/VP8"), rtx()],
  },
  headerExtensions: {
    audio: [
      ext(RTP_EXTENSION_URI.sdesMid),
      ext(RTP_EXTENSION_URI.transportWideCC),
    ],
    video: [
      ext(RTP_EXTENSION_URI.absSendTime, 12),
      ext(RTP_EXTENSION_URI.sdesMid),
      ext(RTP_EXTENSION_URI.transportWideCC),
    ],
  },
};

/** What werift negotiated, per transceiver. */
const negotiated = (pc: RTCPeerConnection) =>
  pc.getTransceivers().map((t: RTCRtpTransceiver) => ({
    kind: t.kind,
    mid: t.mid,
    headerExtensions: t.headerExtensions.map(({ id, uri }) => ({ id, uri })),
    codecs: t.codecs.map(({ payloadType, mimeType, parameters }) => ({
      payloadType,
      mimeType,
      parameters,
    })),
  }));

/** VP8 from GStreamer to `track` (the same source as the rtx tests). */
async function startVp8(track: MediaStreamTrack, previous?: Socket) {
  const { udp, port } = await openUdpSource(previous);
  udp.on("message", (data) => track.writeRtp(RtpPacket.deSerialize(data)));
  const process = spawnGstreamerPipeline([
    "videotestsrc",
    "video/x-raw,width=640,height=480,format=I420",
    "vp8enc error-resilient=partitions keyframe-max-dist=10 auto-alt-ref=true cpu-used=5 deadline=1",
    "rtpvp8pay",
    `udpsink host=127.0.0.1 port=${port}`,
  ]);
  return { udp, process };
}

/** werift offers audio + video; the browser answers. */
export class mediachannel_header_extension_offer {
  pc!: RTCPeerConnection;
  process?: ChildProcess;
  udp?: Socket;
  /** transport-cc feedback the browser sent: it read the transport-cc extension. */
  twccFeedback = 0;

  async exec(type: string, payload: any, accept: AcceptFn) {
    switch (type) {
      case "init":
        {
          await this.release();
          const variant: HeaderExtensionVariant = payload?.variant ?? "shared";
          this.pc = new RTCPeerConnection({
            iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
            dtls: { keys: await DtlsKeysContext.get() },
            ...offerConfigs[variant],
          });
          this.twccFeedback = 0;
          this.pc.addTransceiver("audio", { direction: "sendonly" });
          const track = new MediaStreamTrack({ kind: "video" });
          this.pc.addTransceiver(track, { direction: "sendonly" });
          for (const { sender } of this.pc.getTransceivers()) {
            sender.onRtcp.subscribe((rtcp) => {
              if (
                rtcp.type === RtcpTransportLayerFeedback.type &&
                (rtcp as RtcpTransportLayerFeedback).feedback.count ===
                  TransportWideCC.count
              ) {
                this.twccFeedback++;
              }
            });
          }
          await this.pc.setLocalDescription(await this.pc.createOffer());
          accept(this.pc.localDescription);

          const source = await startVp8(track, this.udp);
          this.udp = source.udp;
          this.process = source.process;
        }
        break;
      case "candidate":
        {
          await this.pc.addIceCandidate(payload);
          accept({});
        }
        break;
      case "answer":
        {
          await this.pc.setRemoteDescription(payload);
          accept({ negotiated: negotiated(this.pc) });
        }
        break;
      case "stats":
        {
          accept({ twccFeedback: this.twccFeedback });
        }
        break;
      case "done":
        {
          await this.release();
          accept({});
        }
        break;
    }
  }

  private async release() {
    closeUdpSource(this.udp);
    this.udp = undefined;
    await stopGstreamerProcess(this.process);
    this.process = undefined;
    await this.pc?.close();
  }
}

/** The browser offers audio + video; werift answers and sends VP8. */
export class mediachannel_header_extension_answer {
  pc!: RTCPeerConnection;
  process?: ChildProcess;
  udp?: Socket;

  async exec(type: string, payload: any, accept: AcceptFn) {
    switch (type) {
      case "init":
        {
          await this.release();
          this.pc = new RTCPeerConnection({
            iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
            dtls: { keys: await DtlsKeysContext.get() },
            ...answerConfig,
          });
          accept({});
        }
        break;
      case "offer":
        {
          const track = new MediaStreamTrack({ kind: "video" });
          this.pc.addTrack(track);
          await this.pc.setRemoteDescription(payload);
          await this.pc.setLocalDescription(await this.pc.createAnswer());
          accept({
            answer: this.pc.localDescription,
            negotiated: negotiated(this.pc),
          });

          const source = await startVp8(track, this.udp);
          this.udp = source.udp;
          this.process = source.process;
        }
        break;
      case "candidate":
        {
          await this.pc.addIceCandidate(payload);
          accept({});
        }
        break;
      case "done":
        {
          await this.release();
          accept({});
        }
        break;
    }
  }

  private async release() {
    closeUdpSource(this.udp);
    this.udp = undefined;
    await stopGstreamerProcess(this.process);
    this.process = undefined;
    await this.pc?.close();
  }
}
