import type { IceConnection } from "../../../ice/src";
import {
  type BandwidthEstimator,
  GccBandwidthEstimator,
  LightweightBandwidthEstimator,
  MediaStreamTrack,
  type RetransmissionBudgetOptions,
  type RetransmissionHistoryOptions,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  type RTCRtpSender,
  RtpHeader,
  RtpPacket,
  useAbsSendTime,
  useNACK,
  usePLI,
  useREMB,
  useTransportWideCC,
  useTWCC,
} from "../../src";
import type { BottleneckLink, BottleneckLoss } from "./bottleneckLink";
import { createRtpRecorder, type RtpRecord } from "./rtpRecorder";

export type TwccPeerPair = {
  /** Sender-side RTP counts by stream (media SSRC vs RTX padding). */
  wire: { media: number; mediaPadding: number; rtxPadding: number };
  senderPc: RTCPeerConnection;
  receiverPc: RTCPeerConnection;
  track: MediaStreamTrack;
  sender: RTCRtpSender;
  gcc: GccBandwidthEstimator;
  link: BottleneckLink;
  bitrateSamples: number[];
  /** 送信側が書いた media と再送 (padding を除く)。 */
  records: RtpRecord[];
  close: () => Promise<void>;
};

export type RetransmissionOptions = {
  retransmissionHistory?: RetransmissionHistoryOptions;
  retransmissionBudget?: RetransmissionBudgetOptions;
};

function videoCodecWithTwcc() {
  return new RTCRtpCodecParameters({
    mimeType: "video/VP8",
    clockRate: 90000,
    rtcpFeedback: [useNACK(), usePLI(), useREMB(), useTWCC()],
  });
}

function peerConfig(options: RetransmissionOptions = {}) {
  return {
    ...options,
    iceServers: [] as { urls: string }[],
    iceUseIpv4: true,
    iceUseIpv6: false,
    codecs: {
      // RTX carries GCC probe / loss padding (media seq stays untouched).
      video: [
        videoCodecWithTwcc(),
        new RTCRtpCodecParameters({ mimeType: "video/rtx", clockRate: 90000 }),
      ],
    },
    headerExtensions: {
      video: [useTransportWideCC(), useAbsSendTime()],
    },
  };
}

function iceConnectionOf(pc: RTCPeerConnection): IceConnection {
  const iceTransports = pc.iceTransports;
  if (iceTransports.length > 0) {
    return iceTransports[0].connection;
  }
  const transceiver = pc.getTransceivers()[0];
  const ice = transceiver?.dtlsTransport?.iceTransport?.connection;
  if (!ice) {
    throw new Error("ICE connection not available on peer");
  }
  return ice;
}

type PeerPairOptions = {
  capacityBps?: number;
  baseDelayMs?: number;
  maxQueueBytes?: number;
  startBitrateBps?: number;
  loss?: BottleneckLoss;
} & RetransmissionOptions;

/**
 * TWCC + GCC を有効にした sendonly / recvonly peer 対を接続し、
 * 両者の ICE send を仮想ボトルネックに通す。
 */
export async function createGccTwccPeerPair(
  opts?: PeerPairOptions,
): Promise<TwccPeerPair> {
  const gcc = new GccBandwidthEstimator(opts?.startBitrateBps ?? 600_000);
  return { ...(await createTwccPeerPair(gcc, opts)), gcc };
}

/** 推定器を選べる版。`records` に media / 再送の送信時刻と結末を残す。 */
export async function createTwccPeerPair(
  estimator: BandwidthEstimator = new LightweightBandwidthEstimator(),
  opts?: PeerPairOptions,
): Promise<Omit<TwccPeerPair, "gcc">> {
  const recorder = createRtpRecorder();
  const link = recorder.createLink({
    capacityBps: opts?.capacityBps ?? 250_000,
    baseDelayMs: opts?.baseDelayMs ?? 40,
    maxQueueBytes: opts?.maxQueueBytes ?? 32_000,
    loss: opts?.loss,
  });

  const senderPc = new RTCPeerConnection(
    peerConfig({
      retransmissionHistory: opts?.retransmissionHistory,
      retransmissionBudget: opts?.retransmissionBudget,
    }),
  );
  const receiverPc = new RTCPeerConnection(peerConfig());

  const track = new MediaStreamTrack({ kind: "video" });
  const senderTransceiver = senderPc.addTransceiver(track, {
    direction: "sendonly",
  });
  receiverPc.addTransceiver("video", { direction: "recvonly" });

  const sender = senderTransceiver.sender;
  sender.setBandwidthEstimator(estimator);

  const bitrateSamples: number[] = [];
  sender.onAvailableBitrate.subscribe((bps) => {
    bitrateSamples.push(bps);
  });

  await senderPc.setLocalDescription(await senderPc.createOffer());
  await receiverPc.setRemoteDescription(senderPc.localDescription!);
  await receiverPc.setLocalDescription(await receiverPc.createAnswer());
  await senderPc.setRemoteDescription(receiverPc.localDescription!);

  // ICE/DTLS 接続待ち
  await Promise.all([
    senderPc.connectionStateChange.watch((s) => s === "connected"),
    receiverPc.connectionStateChange.watch((s) => s === "connected"),
  ]);

  // ボトルネックを双方の ICE 送信に取り付け（メディア a→b、TWCC feedback b→a）
  const senderIce = iceConnectionOf(senderPc);
  const receiverIce = iceConnectionOf(receiverPc);
  link.install(senderIce, "a2b");
  link.install(receiverIce, "b2a");

  // RTP の SSRC 別カウント（GCC padding は RTX SSRC にだけ出る）
  const wire = { media: 0, mediaPadding: 0, rtxPadding: 0 };
  const dtls = sender.dtlsTransport;
  const sendRtpWithMeta = dtls.sendRtpWithMeta.bind(dtls);
  dtls.sendRtpWithMeta = (payload, header) => {
    if (header.ssrc === sender.ssrc) {
      if (header.padding) wire.mediaPadding++;
      else wire.media++;
    } else if (header.ssrc === sender.rtxSsrc && header.padding) {
      wire.rtxPadding++;
    }
    return sendRtpWithMeta(payload, header);
  };
  recorder.attach(sender);

  return {
    senderPc,
    receiverPc,
    track,
    sender,
    link,
    bitrateSamples,
    wire,
    records: recorder.records,
    close: async () => {
      link.close();
      await Promise.all([senderPc.close(), receiverPc.close()]);
    },
  };
}

/**
 * 指定ビットレートで合成 RTP を送信するループ。
 * `getTargetBps` が毎ティック呼ばれ、動的にレートを変えられる。
 */
export function startMediaSource(
  track: MediaStreamTrack,
  getTargetBps: () => number,
  opts?: { payloadBytes?: number; clockRate?: number },
): { stop: () => void; stats: () => { packets: number; bytes: number } } {
  const payloadBytes = opts?.payloadBytes ?? 900;
  const clockRate = opts?.clockRate ?? 90000;
  let seq = 0;
  let timestamp = 0;
  let packets = 0;
  let bytes = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = () => {
    if (stopped) return;
    const targetBps = Math.max(0, getTargetBps());
    // 1 パケットあたりの目標間隔
    const bits = payloadBytes * 8;
    const intervalMs =
      targetBps <= 0 ? 100 : Math.max(5, Math.round((bits * 1000) / targetBps));

    const rtp = new RtpPacket(
      new RtpHeader({
        sequenceNumber: seq & 0xffff,
        timestamp: timestamp >>> 0,
        payloadType: 96,
        marker: false,
        extension: true,
        extensions: [],
        payloadOffset: 12,
      }),
      Buffer.alloc(payloadBytes, 0x5a),
    );
    track.writeRtp(rtp);
    seq++;
    // 約 30fps 相当のタイムスタンプ進行（レートとは独立）
    timestamp = (timestamp + Math.round(clockRate / 30)) >>> 0;
    packets++;
    bytes += payloadBytes + 12;

    timer = setTimeout(tick, intervalMs);
  };

  timer = setTimeout(tick, 10);

  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    stats: () => ({ packets, bytes }),
  };
}

export async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}
