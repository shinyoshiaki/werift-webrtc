import { setTimeout } from "timers/promises";
import { vi } from "vitest";
import {
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  type RTCRtpTransceiver,
  RtpHeader,
  RtpPacket,
  useH264,
  useVP8,
} from "../../../src";
import { setTrackSourceCodecs } from "../../../src/media/track";
import { transceiverOfSender } from "../../fixture";

/**
 * Shared Arrange for the tests of the codecs a remote answer negotiates
 * (`resolveAnswerCodecs`): send codecs may include a codec the answer added,
 * receive codecs stay within the offer.
 */

export const VP8_PT = 96;
export const VP8_RTX_PT = 97;
export const H264_PT = 98;
export const H264_RTX_PT = 99;
/** The payload type the WPT munging uses for the codec it adds. */
export const ADDED_PT = 63;
export const ADDED_RTX_PT = 62;

export const H264_FMTP =
  "profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1";
export const H264_BASELINE_FMTP =
  "profile-level-id=42e01f;packetization-mode=1";
export const H264_HIGH_FMTP = "profile-level-id=640c1f;packetization-mode=1";
/** The H264 (and its RTX) an answer adds in front, as WPT does. */
export const ADDED_H264_CODECS = [
  { payloadType: ADDED_PT, rtpmap: "H264/90000", fmtp: H264_FMTP },
  { payloadType: ADDED_RTX_PT, rtpmap: "rtx/90000", fmtp: `apt=${ADDED_PT}` },
];
/** W3C `RTCRtpCodec` preference selecting only VP8. */
export const VP8_ONLY_PREFERENCES = [
  { mimeType: "video/VP8", clockRate: 90000 },
];

export function vp8() {
  return useVP8({ payloadType: VP8_PT });
}

export function h264(parameters = H264_FMTP, payloadType = H264_PT) {
  return useH264({ payloadType, parameters });
}

export function rtx(payloadType: number, apt: number) {
  return new RTCRtpCodecParameters({
    mimeType: "video/rtx",
    clockRate: 90000,
    payloadType,
    parameters: `apt=${apt}`,
  });
}

/** Video codec lists of a peer: `[VP8, H264]` unless overridden. */
export function videoCodecs(codecs: RTCRtpCodecParameters[] = [vp8(), h264()]) {
  return { codecs: { audio: [], video: codecs } };
}

export type Peer = {
  pc: RTCPeerConnection;
  track: MediaStreamTrack;
  transceiver: RTCRtpTransceiver;
};

/**
 * A peer with one video track added by `addTrack()` (so an answerer pairs it
 * with the offer's m-line). `source` fixes the codecs the track can be sent
 * as; omitted, the track does not limit them.
 */
export function videoPeer(
  codecs?: RTCRtpCodecParameters[],
  source?: RTCRtpCodecParameters[],
): Peer {
  const pc = new RTCPeerConnection(videoCodecs(codecs));
  const track = new MediaStreamTrack({ kind: "video" });
  if (source) setTrackSourceCodecs(track, source);
  const transceiver = transceiverOfSender(pc, pc.addTrack(track));
  return { pc, track, transceiver };
}

/**
 * A peer with one video track added by `addTransceiver()` in `direction`
 * (the codecs the offer lists follow the codecs' `direction`). The track
 * does not limit the codecs.
 */
export function videoTransceiverPeer(
  codecs: RTCRtpCodecParameters[],
  direction: "sendonly" | "sendrecv",
): Peer {
  const pc = new RTCPeerConnection(videoCodecs(codecs));
  const track = new MediaStreamTrack({ kind: "video" });
  const transceiver = pc.addTransceiver(track, { direction });
  return { pc, track, transceiver };
}

/** A codec line set to add to an m-section of an SDP. */
export type AddedCodec = {
  payloadType: number;
  rtpmap: string;
  fmtp?: string;
};

/**
 * Adds codecs to the `mLineIndex`-th m-section: their payload types at the
 * front (`"first"`) or the end of the `m=` line, their `a=rtpmap` / `a=fmtp`
 * lines before the section's first `a=rtpmap`.
 */
export function addCodecs(
  sdp: string,
  mLineIndex: number,
  codecs: AddedCodec[],
  position: "first" | "last" = "first",
) {
  const lines = sdp.split("\r\n");
  let section = -1;
  let inserted = false;
  const out: string[] = [];
  for (const line of lines) {
    if (line.startsWith("m=")) {
      section++;
      inserted = false;
      if (section === mLineIndex) {
        const [head, ...payloadTypes] = line.split(" ").reduce(
          (acc, part, index) => {
            if (index < 3) acc[0] = acc[0] ? `${acc[0]} ${part}` : part;
            else acc.push(part);
            return acc;
          },
          [""] as string[],
        );
        const added = codecs.map((codec) => String(codec.payloadType));
        const ordered =
          position === "first"
            ? [...added, ...payloadTypes]
            : [...payloadTypes, ...added];
        out.push([head, ...ordered].join(" "));
        continue;
      }
    }
    if (section === mLineIndex && !inserted && line.startsWith("a=rtpmap:")) {
      inserted = true;
      for (const codec of codecs) {
        out.push(`a=rtpmap:${codec.payloadType} ${codec.rtpmap}`);
        if (codec.fmtp) out.push(`a=fmtp:${codec.payloadType} ${codec.fmtp}`);
      }
    }
    out.push(line);
  }
  return out.join("\r\n");
}

/** Removes the payload types `payloadTypes` (format and attribute lines) from every m-section. */
export function removePayloadTypes(sdp: string, payloadTypes: number[]) {
  const removed = new Set(payloadTypes.map(String));
  return sdp
    .split("\r\n")
    .flatMap((line) => {
      if (line.startsWith("m=")) {
        const parts = line.split(" ");
        return [
          [
            ...parts.slice(0, 3),
            ...parts.slice(3).filter((pt) => !removed.has(pt)),
          ].join(" "),
        ];
      }
      const attribute = /^a=(rtpmap|fmtp|rtcp-fb):(\d+) /.exec(line);
      return attribute && removed.has(attribute[2]) ? [] : [line];
    })
    .join("\r\n");
}

/** Renames every `name` codec (WPT: `sdp.replaceAll("VP8", "no-such-codec")`). */
export function renameCodec(sdp: string, name: string) {
  return sdp.replaceAll(name, "no-such-codec");
}

/**
 * pc1 offers, pc2 applies the offer as `mungeOffer` rewrote it and answers,
 * and pc1 applies pc2's answer as `mungeAnswer` rewrote it. Each peer applies
 * the descriptions werift created itself unchanged.
 */
export async function negotiate(
  pc1: RTCPeerConnection,
  pc2: RTCPeerConnection,
  options: {
    mungeOffer?: (sdp: string) => string;
    mungeAnswer?: (sdp: string) => string;
    answerType?: "answer" | "pranswer";
  } = {},
) {
  const { mungeOffer = (s) => s, mungeAnswer = (s) => s } = options;
  await pc1.setLocalDescription(await pc1.createOffer());
  await pc2.setRemoteDescription({
    type: "offer",
    sdp: mungeOffer(pc1.localDescription!.sdp),
  });
  const answer = await pc2.createAnswer();
  await pc2.setLocalDescription({
    type: options.answerType ?? "answer",
    sdp: answer.sdp,
  });
  return {
    answer: mungeAnswer(pc2.localDescription!.sdp),
    apply: () =>
      pc1.setRemoteDescription({
        type: options.answerType ?? "answer",
        sdp: mungeAnswer(pc2.localDescription!.sdp),
      }),
  };
}

export function mimeTypes(codecs: readonly { mimeType: string }[]) {
  return codecs.map((codec) => codec.mimeType.toLowerCase());
}

/** The payload types the receiver decodes (committed and staged). */
export function receivePayloadTypes(transceiver: RTCRtpTransceiver) {
  const tables = transceiver.receiver.snapshotReceiveTables();
  return [
    ...new Set([
      ...Object.keys(tables.codecs).map(Number),
      ...Object.keys(tables.stagedCodecs).map(Number),
    ]),
  ].sort((a, b) => a - b);
}

/** Records the payload type of every RTP packet the transceiver's transport sends. */
export function captureSentPayloadTypes(transceiver: RTCRtpTransceiver) {
  const payloadTypes: number[] = [];
  const dtls = transceiver.dtlsTransport;
  const original = dtls.sendRtpWithMeta.bind(dtls);
  vi.spyOn(dtls, "sendRtpWithMeta").mockImplementation(
    async (payload, header) => {
      payloadTypes.push(header.payloadType);
      return original(payload, header);
    },
  );
  return payloadTypes;
}

/** Writes an RTP packet to `track` every 20 ms; returns the stop function. */
export function keepWriting(track: MediaStreamTrack) {
  const timer = setInterval(() => {
    track.writeRtp(new RtpPacket(new RtpHeader(), Buffer.from("rtp")));
  }, 20);
  return () => clearInterval(timer);
}

export async function waitConnected(...pcs: RTCPeerConnection[]) {
  await Promise.all(
    pcs.map((pc) =>
      pc.connectionState === "connected"
        ? undefined
        : new Promise<void>((resolve) =>
            pc.connectionStateChange
              .watch((state) => state === "connected")
              .then(() => resolve()),
          ),
    ),
  );
}

/** Waits until `predicate` holds, polling every 20 ms (at most `ms`). */
export async function waitUntil(predicate: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await setTimeout(20);
  }
}

/** The `codec` stat an `outbound-rtp` names by `codecId`. */
export async function outboundCodec(pc: RTCPeerConnection) {
  const stats = await pc.getStats();
  const outbound = [...stats.values()].find(
    (stat) => stat.type === "outbound-rtp",
  ) as { codecId?: string } | undefined;
  return outbound?.codecId
    ? (stats.get(outbound.codecId) as unknown as {
        mimeType: string;
        payloadType: number;
      })
    : undefined;
}

export function closeAll(...pcs: RTCPeerConnection[]) {
  return Promise.all(pcs.map((pc) => pc.close()));
}

/** Adds `a=rtcp-fb:<payloadType> <type>` lines after the codec's `a=rtpmap`. */
export function addFeedback(sdp: string, payloadType: number, types: string[]) {
  return sdp
    .split("\r\n")
    .flatMap((line) =>
      line.startsWith(`a=rtpmap:${payloadType} `)
        ? [line, ...types.map((t) => `a=rtcp-fb:${payloadType} ${t}`)]
        : [line],
    )
    .join("\r\n");
}
