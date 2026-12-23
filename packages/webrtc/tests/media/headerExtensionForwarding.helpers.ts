import {
  type ExtensionProfile,
  type Extensions,
  type MediaStreamTrack,
  Red,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
  RTCRtpCodecParameters,
  RtpHeader,
  RtpPacket,
  type RtpReceiveInfo,
} from "../../src";

/** Shared Arrange of the header extension forwarding tests and their property. */

export type Extmap = { id: number; uri: string };
export type UpstreamLine = { kind: "audio" | "video"; extmap: Extmap[] };

/** `sdp` with its `a=extmap` lines replaced by `extmaps[i]` in the i-th m-line. */
export function withExtmaps(
  sdp: string,
  extmaps: readonly (readonly Extmap[])[],
): string {
  const [session, ...media] = sdp.split(/(?=^m=)/m);
  return [
    session,
    ...media.map((section, i) =>
      section
        .replace(/^a=extmap:.*\r\n/gm, "")
        .replace(/^a=mid:.*\r\n/m, (mid) =>
          [
            mid,
            ...extmaps[i]!.map(({ id, uri }) => `a=extmap:${id} ${uri}\r\n`),
          ].join(""),
        ),
    ),
  ].join("");
}

/** A packet of an RTP stream with `extensions` (one-byte unless given). */
export const packetWith = (
  sequenceNumber: number,
  extensions: { id: number; payload: Buffer }[],
  extensionProfile = 0xbede,
) =>
  new RtpPacket(
    new RtpHeader({
      sequenceNumber,
      timestamp: sequenceNumber * 960,
      extension: true,
      extensionProfile: extensionProfile as ExtensionProfile,
      extensions,
    }),
    Buffer.from("payload"),
  );

/** Audio RED with Opus, for `codecs` of `connectUpstream`. */
export const redAudioCodecs = () =>
  ["audio/red", "audio/opus"].map(
    (mimeType) =>
      new RTCRtpCodecParameters({ mimeType, clockRate: 48000, channels: 2 }),
  );

/**
 * RED payload (RFC 2198) of `blocks`, the primary last: 960 timestamp units
 * between blocks.
 */
export function redPayload(blockPT: number, blocks: readonly Buffer[]) {
  const red = new Red();
  red.blocks = blocks.map((block, i) => {
    const age = blocks.length - 1 - i;
    return { block, blockPT, ...(age > 0 && { timestampOffset: age * 960 }) };
  });
  return red.serialize();
}

/**
 * Arrange: `pc` receives one stream per line from a peer that gives every
 * m-line its own `a=extmap` list, with or without BUNDLE (no transport is
 * connected). `negotiate` offers again with changed lists; `inject` hands a
 * packet of the i-th m-line to that m-line's transport.
 */
export async function connectUpstream(
  lines: readonly UpstreamLine[],
  {
    bundle,
    uris,
    codecs,
  }: {
    bundle: boolean;
    uris: readonly string[];
    codecs?: RTCPeerConnectionConfig["codecs"];
  },
) {
  const configured = uris.map((uri) => ({ uri }));
  const headerExtensions = {
    audio: configured,
    video: configured,
  } as unknown as RTCPeerConnectionConfig["headerExtensions"];
  const peer = new RTCPeerConnection({
    iceServers: [],
    codecs,
    headerExtensions: {},
    bundlePolicy: bundle ? "max-bundle" : "disable",
  });
  const pc = new RTCPeerConnection({
    iceServers: [],
    codecs,
    headerExtensions,
  });
  const ssrcs = lines.map(
    ({ kind }) =>
      peer.addTransceiver(kind, { direction: "sendonly" }).sender.ssrc,
  );
  const received: {
    track: MediaStreamTrack;
    rtp: RtpPacket;
    extensions?: Extensions;
    info?: RtpReceiveInfo;
  }[] = [];
  pc.ontrack = ({ track }) =>
    track.onReceiveRtp.subscribe((rtp, extensions, info) =>
      received.push({ track, rtp, extensions, info }),
    );
  const negotiate = async (extmaps: readonly (readonly Extmap[])[]) => {
    await peer.setLocalDescription(await peer.createOffer());
    await pc.setRemoteDescription({
      type: "offer",
      sdp: withExtmaps(peer.localDescription!.sdp, extmaps),
    });
    await pc.setLocalDescription(await pc.createAnswer());
    await peer.setRemoteDescription(pc.localDescription!);
  };
  await negotiate(lines.map(({ extmap }) => extmap));
  const receiverOf = (line: number) => pc.getTransceivers()[line]!.receiver;
  return {
    pc,
    peer,
    received,
    negotiate,
    trackOf: (line: number) =>
      receiverOf(line).tracks[0] ?? receiverOf(line).track,
    /** Hand `packet` to the transport of the m-line, on the line's SSRC. */
    inject: (line: number, packet: RtpPacket) => {
      packet.header.ssrc = ssrcs[line]!;
      packet.header.payloadType =
        pc.getTransceivers()[line]!.codecs[0]!.payloadType;
      receiverOf(line).dtlsTransport.onRtp.execute(packet);
    },
    close: () => Promise.all([pc.close(), peer.close()]),
  };
}
