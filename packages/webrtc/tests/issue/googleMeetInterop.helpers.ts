import {
  type Extension,
  type ExtensionProfile,
  type Extensions,
  MediaStreamTrack,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
  RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
  type RTCRtpTransceiver,
  RTP_EXTENSION_URI,
  type RtpHeader,
  RtpHeader as RtpHeaderClass,
  RtpPacket,
  type RtpReceiveInfo,
  useOPUS,
  useVP8,
  useVP9,
} from "../../src";
import { waitUntil } from "../utils";
import { meetShapedOffer } from "./googleMeetInterop.fixture";

/** Shared Arrange of tests/issue/googleMeetInterop.test.ts (react-x11-components PR #1472). */

export const URI = {
  ...RTP_EXTENSION_URI,
  toffset: "urn:ietf:params:rtp-hdrext:toffset",
} as const;

/** A header extension, with `id` only when given. */
export const ext = (uri: string, id?: number) =>
  new RTCRtpHeaderExtensionParameters(id === undefined ? { uri } : { uri, id });

export const vp8 = (payloadType?: number) =>
  useVP8(payloadType === undefined ? {} : { payloadType });
export const vp9 = (payloadType?: number) =>
  useVP9(payloadType === undefined ? {} : { payloadType });
/** `video/rtx`; without `payloadType` werift numbers it and sets `apt` itself. */
export const rtx = (payloadType?: number, apt?: number) =>
  new RTCRtpCodecParameters({
    mimeType: "video/rtx",
    clockRate: 90000,
    ...(payloadType === undefined ? {} : { payloadType }),
    ...(apt === undefined ? {} : { parameters: `apt=${apt}` }),
  });

/** The m-line sections of `sdp`, session part dropped. */
const mediaSections = (sdp: string) => sdp.split(/\r\n(?=m=)/).slice(1);

/** `{ uri: id }` of the `a=extmap` lines, per m-line. */
export function extmapIds(sdp: string): Record<string, number>[] {
  return mediaSections(sdp).map((section) =>
    Object.fromEntries(
      [...section.matchAll(/^a=extmap:(\d+)(?:\/\w+)? (\S+)/gm)].map(
        ([, id, uri]) => [uri, Number(id)],
      ),
    ),
  );
}

/** `{ rtx PT: apt }` per m-line. */
export function rtxApts(sdp: string): Record<number, number>[] {
  return mediaSections(sdp).map((section) =>
    Object.fromEntries(
      [...section.matchAll(/^a=rtpmap:(\d+) rtx\/90000/gim)].map(([, pt]) => [
        Number(pt),
        Number(new RegExp(`^a=fmtp:${pt} apt=(\\d+)`, "m").exec(section)?.[1]),
      ]),
    ),
  );
}

/** The `a=ssrc-group:FID` pairs and the SSRCs that have `a=ssrc` lines, per m-line. */
export function ssrcLayout(sdp: string) {
  return mediaSections(sdp).map((section) => ({
    fid: [...section.matchAll(/^a=ssrc-group:FID (\d+) (\d+)/gm)].map(
      ([, media, repair]) => [Number(media), Number(repair)],
    ),
    ssrcs: new Set(
      [...section.matchAll(/^a=ssrc:(\d+) /gm)].map(([, ssrc]) => Number(ssrc)),
    ),
  }));
}

/** werift configured with what the Meet-shaped offer offers, without explicit IDs or PTs. */
export function meetAnswererConfig(): RTCPeerConnectionConfig {
  return {
    codecs: {
      audio: [useOPUS()],
      video: [vp8(), rtx(), vp9(), rtx()],
    },
    headerExtensions: {
      audio: [
        ext(URI.audioLevelIndication),
        ext(URI.absSendTime),
        ext(URI.transportWideCC),
        ext(URI.sdesMid),
      ],
      video: [
        ext(URI.absSendTime),
        ext(URI.transportWideCC),
        ext(URI.sdesMid),
        ext(URI.videoOrientation),
      ],
    },
  };
}

export type Received = {
  kind: string;
  header: RtpHeader;
  extensions?: Extensions;
  info?: RtpReceiveInfo;
};

/**
 * Arrange: werift answers the Meet-shaped offer (no transport is connected).
 * `inject` hands a decrypted RTP packet to the BUNDLE transport as if it
 * arrived from the browser; `received` collects what the tracks deliver.
 */
export async function answerMeetShapedOffer(
  config: RTCPeerConnectionConfig = meetAnswererConfig(),
) {
  const pc = new RTCPeerConnection(config);
  const received: Received[] = [];
  pc.ontrack = ({ track }) =>
    track.onReceiveRtp.subscribe((rtp, extensions, info) =>
      received.push({ kind: track.kind, header: rtp.header, extensions, info }),
    );
  await pc.setRemoteDescription({ type: "offer", sdp: meetShapedOffer });
  await pc.setLocalDescription(await pc.createAnswer());
  const dtls = pc.getTransceivers()[0].receiver.dtlsTransport;
  const inject = (props: {
    ssrc: number;
    payloadType: number;
    sequenceNumber: number;
    extensions?: { id: number; payload: Buffer }[];
    payload?: Buffer;
  }) =>
    dtls.onRtp.execute(
      new RtpPacket(
        new RtpHeaderClass({
          ssrc: props.ssrc,
          payloadType: props.payloadType,
          sequenceNumber: props.sequenceNumber,
          timestamp: 3000,
          extension: !!props.extensions?.length,
          extensions: props.extensions ?? [],
        }),
        props.payload ?? Buffer.from("payload"),
      ),
    );
  return { pc, answer: pc.localDescription!.sdp, received, inject };
}

/**
 * Arrange: pc1 sends one audio and one video track to pc2 over real ICE /
 * DTLS / SRTP. `exchange()` sends on both tracks; `received` collects what
 * pc2's tracks deliver (with the parsed extensions), `wire` the RTP headers
 * that reach pc2's transport.
 */
export async function connectAudioVideo(
  pc1Config: RTCPeerConnectionConfig,
  pc2Config: RTCPeerConnectionConfig,
  transformOffer?: (sdp: string) => string,
) {
  const pc1 = new RTCPeerConnection(pc1Config);
  const pc2 = new RTCPeerConnection(pc2Config);
  const sources = {
    audio: new MediaStreamTrack({ kind: "audio" }),
    video: new MediaStreamTrack({ kind: "video" }),
  };
  const transceivers = {
    audio: pc1.addTransceiver(sources.audio, { direction: "sendonly" }),
    video: pc1.addTransceiver(sources.video, { direction: "sendonly" }),
  };
  const received: Received[] = [];
  pc2.ontrack = ({ track }) =>
    track.onReceiveRtp.subscribe((rtp, extensions, info) =>
      received.push({ kind: track.kind, header: rtp.header, extensions, info }),
    );

  await negotiateMedia(pc1, pc2, transformOffer);
  await Promise.all(Object.values(transceivers).map(senderReady));
  /** RTP headers as they reach pc2's transport (extension profile as sent). */
  const wire: RtpHeader[] = [];
  pc2
    .getTransceivers()[0]
    .receiver.dtlsTransport.onRtp.subscribe((rtp) => wire.push(rtp.header));

  let seq = 0;
  const send = (kind: "audio" | "video") =>
    sources[kind].writeRtp(
      new RtpPacket(
        new RtpHeaderClass({ sequenceNumber: seq++, timestamp: seq * 960 }),
        Buffer.from(`${kind}-${seq}`),
      ),
    );
  /** Send on both tracks until pc2 received a packet of each kind after `from`. */
  const exchange = async () => {
    const from = received.length;
    const has = (kind: string) =>
      received.slice(from).some((r) => r.kind === kind);
    await waitUntil(() => {
      if (!has("audio")) send("audio");
      if (!has("video")) send("video");
      return has("audio") && has("video");
    }, "pc2 did not receive audio and video");
    return received.slice(from);
  };
  /**
   * Send one forwarded RTP packet (the given extension profile and elements)
   * on the video sender and return its header as it reached pc2's transport.
   */
  const sendForwardedVideo = async (
    sequenceNumber: number,
    extensionProfile: ExtensionProfile,
    extensions: Extension[],
  ) => {
    const before = wire.length;
    await transceivers.video.sender.sendRtp(
      new RtpPacket(
        new RtpHeaderClass({
          sequenceNumber,
          timestamp: sequenceNumber * 960,
          payloadType: 96,
          extension: true,
          extensionProfile,
          extensions,
        }),
        Buffer.from("forwarded"),
      ),
    );
    await waitUntil(
      () => wire.length > before,
      "the forwarded packet did not reach the peer",
    );
    return wire.at(-1)!;
  };
  return {
    pc1,
    pc2,
    transceivers,
    received,
    wire,
    exchange,
    sendForwardedVideo,
  };
}

export async function negotiateMedia(
  offerer: RTCPeerConnection,
  answerer: RTCPeerConnection,
  transformOffer: (sdp: string) => string = (sdp) => sdp,
) {
  await offerer.setLocalDescription(await offerer.createOffer());
  const offered = offerer.localDescription!;
  await answerer.setRemoteDescription({
    type: "offer",
    sdp: transformOffer(offered.sdp),
  });
  await answerer.setLocalDescription(await answerer.createAnswer());
  await offerer.setRemoteDescription(answerer.localDescription!);
}

const senderReady = (transceiver: RTCRtpTransceiver) =>
  new Promise<void>((resolve) => {
    if (transceiver.sender.dtlsTransport?.state === "connected") resolve();
    transceiver.sender.onReady.subscribe(() => resolve());
  });

/**
 * Arrange (RTX): pc1 sends VP8 video to pc2 with RTX, over real ICE / DTLS /
 * SRTP. `lose(index)` makes the media packet with that index (first two
 * payload bytes) leave pc1 but never reach pc2, so pc2's receiver NACKs it.
 * `wire` collects the RTP headers that reach pc2's transport (before RTX is
 * unwrapped); `delivered` what pc2's track delivers.
 */
export async function connectRtxVideo(
  pc1Config: RTCPeerConnectionConfig,
  pc2Config: RTCPeerConnectionConfig,
) {
  const pc1 = new RTCPeerConnection(pc1Config);
  const pc2 = new RTCPeerConnection(pc2Config);
  const source = new MediaStreamTrack({ kind: "video" });
  const transceiver = pc1.addTransceiver(source, { direction: "sendonly" });
  const delivered: {
    index: number;
    header: RtpHeader;
    info?: RtpReceiveInfo;
  }[] = [];
  pc2.ontrack = ({ track }) =>
    track.onReceiveRtp.subscribe((rtp, _extensions, info) =>
      delivered.push({
        index: rtp.payload.readUInt16BE(0),
        header: rtp.header,
        info,
      }),
    );

  await negotiateMedia(pc1, pc2);
  await senderReady(transceiver);
  const offer = pc1.localDescription!.sdp;
  const answer = pc2.localDescription!.sdp;

  const wire: RtpHeader[] = [];
  pc2
    .getTransceivers()[0]
    .receiver.dtlsTransport.onRtp.subscribe((rtp) => wire.push(rtp.header));

  // 経路上の損失: pc1 は送ったつもりだが pc2 には届かない (テスト用の差し替え)
  const { sender } = transceiver;
  const lost = new Set<number>();
  const dtls = sender.dtlsTransport;
  const write = dtls.sendRtpWithMeta.bind(dtls);
  dtls.sendRtpWithMeta = async (payload: Buffer, header: RtpHeader) => {
    if (header.ssrc === sender.ssrc && lost.delete(payload.readUInt16BE(0))) {
      return {
        size: payload.length + header.serializeSize,
        sendingAtMs: performance.now(),
      };
    }
    return write(payload, header);
  };

  let next = 0;
  const send = (count: number) => {
    for (let i = 0; i < count; i++, next++) {
      const payload = Buffer.alloc(100);
      payload.writeUInt16BE(next, 0);
      source.writeRtp(
        new RtpPacket(
          new RtpHeaderClass({
            sequenceNumber: next,
            timestamp: next * 3000,
            marker: true,
          }),
          payload,
        ),
      );
    }
  };
  return {
    pc1,
    pc2,
    sender,
    offer,
    answer,
    wire,
    delivered,
    lose: (index: number) => lost.add(index),
    send,
  };
}
