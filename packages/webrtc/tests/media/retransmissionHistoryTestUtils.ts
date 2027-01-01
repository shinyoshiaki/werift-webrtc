import { setTimeout } from "node:timers/promises";
import {
  GenericNack,
  MediaStreamTrack,
  type RetransmissionBudgetOptions,
  type RetransmissionHistoryOptions,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  type RTCRtpSender,
  RtcpTransportLayerFeedback,
  RtpHeader,
  RtpPacket,
  type RtpReceivePacketType,
  unwrapRtx,
  useVP8,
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
    retransmissionBudget?: RetransmissionBudgetOptions;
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
    retransmissionBudget: options.retransmissionBudget,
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
 * Negotiations a sender goes through after the first one (the codec
 * renegotiations of the retransmission history property): some keep what
 * the sent payload types mean (RTX changes only), the others change the send
 * codec, the primary codec or RED.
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
      },
      { name: "RTX PT だけ変更", codecs: [vp8(), rtxOf(99, 96)] },
      { name: "RTX を外す", codecs: [vp8()] },
      { name: "RTX を足す", codecs: [vp8(), rtxOf(97, 96)] },
      {
        name: "H.264 に切替",
        codecs: [
          videoCodec("video/H264", 98, "packetization-mode=1"),
          ...(rtx ? [rtxOf(99, 98)] : []),
        ],
      },
      {
        name: "同じ PT 96 が H.264 に",
        codecs: [
          videoCodec("video/H264", 96, "packetization-mode=1"),
          ...(rtx ? [rtxOf(97, 96)] : []),
        ],
      },
      {
        name: "VP8 の PT を 100 に",
        codecs: [vp8(100), ...(rtx ? [rtxOf(101, 100)] : [])],
      },
      {
        name: "RED のまま主 codec (PT 96) が H.264 に",
        codecs: [
          videoCodec("video/red", 98, "96/96"),
          videoCodec("video/H264", 96, "packetization-mode=1"),
          ...(rtx ? [rtxOf(97, 96)] : []),
        ],
      },
      {
        name: "RED を足す",
        codecs: [
          videoCodec("video/red", 98, "96/96"),
          vp8(),
          ...(rtx ? [rtxOf(97, 96)] : []),
        ],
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

/**
 * Arrange (PeerConnection level): pc1 relays VP8 video (PT 96, RTX 97, NACK)
 * to pc2 over real ICE / DTLS / SRTP, with `retransmissionHistory` and
 * `retransmissionBudget` set on pc1's `PeerConfig`. pc2's receiver sends its own Generic NACKs. Each media
 * packet carries its index in the first two payload bytes (1200 B packets,
 * as 1080p60 video). Two seams model the path, nothing else is mocked:
 * - `lose(indices)`: those media packets leave pc1 but never reach pc2.
 * - `holdNacks()` / `releaseNacks()`: NACKs reaching pc1 wait (a long RTT)
 *   until released, then arrive in order.
 */
export async function connectVideoRelay(
  retransmissionHistory?: RetransmissionHistoryOptions,
  retransmissionBudget?: RetransmissionBudgetOptions,
) {
  const codecs = {
    video: [
      useVP8(),
      new RTCRtpCodecParameters({ mimeType: "video/rtx", clockRate: 90000 }),
    ],
  };
  const pc1 = new RTCPeerConnection({
    codecs,
    retransmissionHistory,
    retransmissionBudget,
  });
  const pc2 = new RTCPeerConnection({ codecs });
  const source = new MediaStreamTrack({ kind: "video" });
  const { sender } = pc1.addTransceiver(source, { direction: "sendonly" });
  const received = new Map<number, RtpReceivePacketType | undefined>();
  pc2.ontrack = ({ track }) =>
    track.onReceiveRtp.subscribe((rtp, _ext, info) => {
      const index = rtp.payload.readUInt16BE(0);
      // 先に届いた種別 (media / retransmission) を残す
      if (!received.has(index)) received.set(index, info?.type);
    });

  await pc1.setLocalDescription(await pc1.createOffer());
  await pc2.setRemoteDescription(pc1.localDescription!);
  await pc2.setLocalDescription(await pc2.createAnswer());
  await pc1.setRemoteDescription(pc2.localDescription!);
  await new Promise<void>((resolve) =>
    sender.onReady.subscribe(() => resolve()),
  );

  // 経路上の損失: pc1 は書き込んだつもりだが pc2 には届かない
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
  // 長い RTT: pc1 に届いた NACK を、解放するまで止めておく
  let holding = false;
  const held: Parameters<RTCRtpSender["handleRtcpPacket"]>[] = [];
  const handle = sender.handleRtcpPacket.bind(sender);
  sender.handleRtcpPacket = (...args) => {
    const [packet] = args;
    if (
      packet instanceof RtcpTransportLayerFeedback &&
      packet.feedback instanceof GenericNack
    ) {
      if (holding) {
        held.push(args);
        return;
      }
    }
    return handle(...args);
  };

  let next = 0;
  return {
    pc1,
    pc2,
    sender,
    received,
    /** NACKs waiting on the path (see `holdNacks`). */
    heldNacks: () => held.length,
    lose: (indices: number[]) => indices.forEach((i) => lost.add(i)),
    holdNacks: () => {
      holding = true;
    },
    releaseNacks: () => {
      holding = false;
      for (const args of held.splice(0)) handle(...args);
    },
    /** Send the next `count` media packets at a high rate. */
    send: async (count: number) => {
      for (let i = 0; i < count; i++, next++) {
        const payload = Buffer.alloc(1188);
        payload.writeUInt16BE(next, 0);
        source.writeRtp(
          new RtpPacket(
            new RtpHeader({
              sequenceNumber: next & 0xffff,
              timestamp: Math.floor(next / 10) * 1500,
              payloadType: 96,
              marker: next % 10 === 9,
            }),
            payload,
          ),
        );
        // 1080p60 相当の短い間隔で送り、UDP の受信バッファを溢れさせない
        if (next % 10 === 9) await setTimeout(1);
      }
    },
    close: () => Promise.all([pc1.close(), pc2.close()]),
  };
}
