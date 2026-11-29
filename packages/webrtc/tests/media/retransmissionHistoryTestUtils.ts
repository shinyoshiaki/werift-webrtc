import {
  GenericNack,
  type RetransmissionHistoryOptions,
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
