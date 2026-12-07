// npm 配布物の型宣言だけで型検査する利用側コード (tsc --noEmit 専用、実行しない)。
// Homebridge Config UI X のカメラブリッジが呼ぶ API と同じ形で使い、
// 公開エントリの root import・リテラルの動的 import・`werift/nonstandard` を確認する。
// `werift/polyfill` は DOM と同名のグローバルを宣言するため DOM なしの lib で使う前提で、
// 依存の mediabunny が参照する @types/dom-webcodecs が DOM を要するのでここでは対象外
// (packages/webrtc/tests/nonstandard/polyfillNodeCompile が別途検査する)。
import type { Buffer } from "node:buffer";
import type {
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpTransceiver,
  SrtcpSession,
  SrtpSession,
} from "werift";
import type * as nonstandard from "werift/nonstandard";

type Werift = typeof import("werift");

let werift: Promise<Werift> | undefined;
function loadWerift(): Promise<Werift> {
  // hoist-imports-allow: the literal lazy import whose declarations this fixture checks
  werift ??= import("werift");
  return werift;
}

export async function answer(offerSdp: string): Promise<string | undefined> {
  const lib = await loadWerift();
  const { RTCPeerConnection, RTCRtpCodecParameters, MediaStreamTrack } = lib;
  const pc: RTCPeerConnection = new RTCPeerConnection({
    iceServers: [],
    iceUseIpv6: false,
    iceUseLinkLocalAddress: false,
    bundlePolicy: "max-bundle",
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: "video/H264",
          clockRate: 90000,
          rtcpFeedback: [
            { type: "nack" },
            { type: "nack", parameter: "pli" },
            { type: "ccm", parameter: "fir" },
            { type: "goog-remb" },
          ],
          parameters:
            "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
        }),
      ],
      audio: [
        new RTCRtpCodecParameters({
          mimeType: "audio/opus",
          clockRate: 48000,
          channels: 2,
        }),
      ],
    },
  });
  const track: MediaStreamTrack = new MediaStreamTrack({ kind: "video" });
  pc.connectionStateChange.subscribe((state: string) => state);

  await pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
  const transceivers: RTCRtpTransceiver[] = pc.getTransceivers();
  const video = transceivers.find((t) => t.kind === "video");
  if (!video) return undefined;
  video.setDirection("sendonly");
  await video.sender.replaceTrack(track);
  video.sender.onPictureLossIndication.subscribe(() => undefined);
  video.sender.onFullIntraRequest.subscribe(() => undefined);
  const payloadType: number | undefined =
    video.codecs.find((c) => c.mimeType.toLowerCase() === "video/h264")
      ?.payloadType ?? video.sender.codec?.payloadType;

  await pc.setLocalDescription(await pc.createAnswer());
  const sdp: string | undefined = pc.localDescription?.sdp;
  await pc.close();
  return payloadType === undefined ? undefined : sdp;
}

export async function media(
  keys: {
    localMasterKey: Buffer;
    localMasterSalt: Buffer;
    remoteMasterKey: Buffer;
    remoteMasterSalt: Buffer;
  },
  msg: Buffer,
  track: MediaStreamTrack,
): Promise<Buffer[]> {
  const {
    SrtpSession,
    SrtcpSession,
    RtpPacket,
    isRtcp,
    RtcpPayloadSpecificFeedback,
    PictureLossIndication,
    FullIntraRequest,
    RtcpRrPacket,
    RtcpReceiverInfo,
  } = await loadWerift();
  const srtp: SrtpSession = new SrtpSession({ keys, profile: 1 });
  const srtcp: SrtcpSession = new SrtcpSession({ keys, profile: 1 });
  if (!isRtcp(msg)) track.writeRtp(RtpPacket.deSerialize(srtp.decrypt(msg)));

  const pli = new RtcpPayloadSpecificFeedback({
    feedback: new PictureLossIndication({ senderSsrc: 1, mediaSsrc: 2 }),
  });
  const fir = new RtcpPayloadSpecificFeedback({
    feedback: new FullIntraRequest({
      senderSsrc: 1,
      mediaSsrc: 2,
      fir: [{ ssrc: 2, sequenceNumber: 0 }],
    }),
  });
  const rr = new RtcpRrPacket({
    ssrc: 1,
    reports: [
      new RtcpReceiverInfo({
        ssrc: 2,
        fractionLost: 0,
        packetsLost: 0,
        highestSequence: 0,
        jitter: 0,
        lsr: 0,
        dlsr: 0,
      }),
    ],
  });
  return [pli, fir, rr].map((packet) => srtcp.encrypt(packet.serialize()));
}

export type Subpaths = [
  typeof import("werift/nonstandard"),
  typeof nonstandard,
];
