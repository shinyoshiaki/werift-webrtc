import {
  GenericNack,
  type RetransmissionHistoryOptions,
  RTCRtpCodecParameters,
  type RTCRtpSender,
  RtcpTransportLayerFeedback,
  RtpHeader,
  RtpPacket,
  unwrapRtx,
} from "../../src";
import {
  createConnectedRtpSender,
  createRtpPacket,
  createVideoCodec,
} from "../fixture";

/** A sent media packet of `bytes` (header 12 + payload) with a payload tag. */
export function historyPacket(seq: number, bytes = 1200, tag = seq & 0xff) {
  const payload = Buffer.alloc(Math.max(1, bytes - 12), 0);
  payload[0] = tag;
  return new RtpPacket(
    new RtpHeader({ sequenceNumber: seq, timestamp: seq * 1500 }),
    payload,
  );
}

/**
 * Connected sender (VP8-like video codec PT 96, optional RTX PT 97) with the
 * given history. Media input seq `i` goes out as wire seq `i` (first packet
 * keeps its number).
 */
export function arrangeHistorySender(
  options: {
    retransmissionHistory?: RetransmissionHistoryOptions;
    rtx?: boolean;
    twcc?: boolean;
    srtpLoopback?: boolean;
  } = {},
) {
  const setup = createConnectedRtpSender({
    kind: "video",
    codec: createVideoCodec(),
    rtx: options.rtx,
    twcc: options.twcc,
    srtpLoopback: options.srtpLoopback,
    retransmissionHistory: options.retransmissionHistory,
  });
  return setup;
}

/** Send media input seqs `from..from+count-1` (wrapping at 16 bits). */
export async function sendMediaRange(
  sender: RTCRtpSender,
  from: number,
  count: number,
  payloadBytes = 100,
) {
  for (let i = 0; i < count; i++) {
    const seq = (from + i) & 0xffff;
    const payload = Buffer.alloc(payloadBytes, seq & 0xff);
    await sender.sendRtp(createRtpPacket(seq, seq * 3000, payload));
  }
}

export function nack(sender: RTCRtpSender, lost: number[]) {
  sender.handleRtcpPacket(
    new RtcpTransportLayerFeedback({
      feedback: new GenericNack({
        lost,
        senderSsrc: 1,
        mediaSourceSsrc: sender.ssrc,
      }),
    }),
  );
}

/**
 * Original media seqs of the retransmissions among `dtls.sendRtp` calls:
 * RTX is unwrapped, a same-SSRC retransmission is reported by its own seq.
 */
export function retransmittedSeqs(
  sender: RTCRtpSender,
  calls: ReadonlyArray<ReadonlyArray<unknown>>,
) {
  return calls.map(([payload, header]) => {
    const h = header as RtpHeader;
    if (h.ssrc === sender.rtxSsrc) {
      return unwrapRtx(new RtpPacket(h, payload as Buffer), 96, sender.ssrc)
        .header.sequenceNumber;
    }
    return h.sequenceNumber;
  });
}

const videoCodec = (
  mimeType: string,
  payloadType: number,
  parameters?: string,
) =>
  new RTCRtpCodecParameters({
    mimeType,
    clockRate: 90000,
    payloadType,
    parameters,
  });

/**
 * Negotiations a sender goes through after the first one, for the codec
 * renegotiation matrix. `keeps` is whether the sent payload types still mean
 * the same codecs (send codec, primary codec and RED unchanged).
 */
export const renegotiationCases = (rtx: boolean) => {
  const vp8 = (pt = 96, parameters?: string) =>
    videoCodec("video/VP8", pt, parameters);
  const rtxOf = (pt: number, apt: number) =>
    videoCodec("video/rtx", pt, `apt=${apt}`);
  const base = [vp8(), ...(rtx ? [rtxOf(97, 96)] : [])];
  return {
    base,
    cases: [
      {
        name: "同じ codec",
        codecs: [vp8(), ...(rtx ? [rtxOf(97, 96)] : [])],
        keeps: true,
      },
      { name: "RTX PT だけ変更", codecs: [vp8(), rtxOf(99, 96)], keeps: true },
      { name: "RTX を外す", codecs: [vp8()], keeps: true },
      { name: "RTX を足す", codecs: [vp8(), rtxOf(97, 96)], keeps: true },
      {
        name: "H.264 に切替",
        codecs: [
          videoCodec("video/H264", 98, "packetization-mode=1"),
          ...(rtx ? [rtxOf(99, 98)] : []),
        ],
        keeps: false,
      },
      {
        name: "同じ PT 96 が H.264 に",
        codecs: [
          videoCodec("video/H264", 96, "packetization-mode=1"),
          ...(rtx ? [rtxOf(97, 96)] : []),
        ],
        keeps: false,
      },
      {
        name: "VP8 の PT を 100 に",
        codecs: [vp8(100), ...(rtx ? [rtxOf(101, 100)] : [])],
        keeps: false,
      },
      {
        name: "RED を足す",
        codecs: [
          videoCodec("video/red", 98, "96/96"),
          vp8(),
          ...(rtx ? [rtxOf(97, 96)] : []),
        ],
        keeps: false,
      },
    ],
  };
};

/**
 * The media a retransmission carries, decoded with the codecs negotiated now
 * (as a receiver would): `undefined` when its payload type is not negotiated.
 */
export function decodeRetransmission(
  sender: RTCRtpSender,
  codecs: RTCRtpCodecParameters[],
  resent: { header: RtpHeader; payload: Buffer },
) {
  const byPt = (pt: number) => codecs.find((c) => c.payloadType === pt);
  if (resent.header.ssrc === sender.rtxSsrc) {
    const rtxCodec = byPt(resent.header.payloadType);
    const apt = Number(/apt=(\d+)/.exec(rtxCodec?.parameters ?? "")?.[1]);
    const media = byPt(apt);
    if (!rtxCodec || !media) return undefined;
    const packet = unwrapRtx(
      new RtpPacket(resent.header, resent.payload),
      apt,
      sender.ssrc,
    );
    return {
      codec: media,
      seq: packet.header.sequenceNumber,
      payload: packet.payload,
    };
  }
  const media = byPt(resent.header.payloadType);
  if (!media) return undefined;
  return {
    codec: media,
    seq: resent.header.sequenceNumber,
    payload: resent.payload,
  };
}
