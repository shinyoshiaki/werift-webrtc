import type { AcceptFn } from "protoo-server";
import {
  createRtpRecorder,
  startFrameSource,
  summarizeRtp,
} from "../../../packages/webrtc/simulations/helpers/rtpRecorder";
import {
  GccBandwidthEstimator,
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  type RTCRtpSender,
  RtpHeader,
  RtpPacket,
  useAbsSendTime,
  useNACK,
  usePLI,
  useTransportWideCC,
  useTWCC,
} from "..";
import { DtlsKeysContext } from "../fixture";
import { VP8_KEYFRAME_PREFIX } from "./vp8Prefix";

type Session = {
  pc: RTCPeerConnection;
  sender: RTCRtpSender;
  track: MediaStreamTrack;
  estimator: GccBandwidthEstimator;
  recorder: ReturnType<typeof createRtpRecorder>;
  payload: any;
  close: () => Promise<void>;
};

/**
 * 再送予算の比較用ハンドラ (`e2e/simulations/` 専用、CI 対象外)。
 * werift (GCC、RTX あり) → Chrome の経路を werift 側の仮想ボトルネックで絞り、
 * Chrome の NACK への再送を記録する。`id` ごとに独立した接続を同時に持てる。
 */
export class sim_retransmission_budget_chrome {
  private readonly sessions = new Map<string, Session>();

  async exec(type: string, payload: any, accept: AcceptFn) {
    const id: string = payload.id;
    switch (type) {
      case "init": {
        await this.sessions.get(id)?.close();
        const session = await this.open(payload);
        this.sessions.set(id, session);
        accept(session.pc.localDescription);
        break;
      }
      case "answer": {
        const { pc } = this.sessions.get(id)!;
        await pc.setRemoteDescription(payload.answer);
        if (pc.connectionState !== "connected") {
          await pc.connectionStateChange.watch((s) => s === "connected");
        }
        accept({});
        break;
      }
      case "run": {
        accept(await this.run(this.sessions.get(id)!));
        break;
      }
      case "done": {
        await this.sessions.get(id)?.close();
        this.sessions.delete(id);
        accept({});
        break;
      }
    }
  }

  private async open(payload: any): Promise<Session> {
    const pc = new RTCPeerConnection({
      iceServers: [],
      iceUseIpv6: false,
      dtls: { keys: await DtlsKeysContext.get() },
      codecs: {
        video: [
          new RTCRtpCodecParameters({
            mimeType: "video/VP8",
            clockRate: 90000,
            rtcpFeedback: [useNACK(), usePLI(), useTWCC()],
          }),
          new RTCRtpCodecParameters({
            mimeType: "video/rtx",
            clockRate: 90000,
          }),
        ],
      },
      headerExtensions: { video: [useTransportWideCC(), useAbsSendTime()] },
      retransmissionHistory: payload.retransmissionHistory,
      retransmissionBudget: payload.retransmissionBudget,
    });
    const track = new MediaStreamTrack({ kind: "video" });
    const { sender } = pc.addTransceiver(track, { direction: "sendonly" });
    const estimator = new GccBandwidthEstimator(payload.capacityBps);
    sender.setBandwidthEstimator(estimator);
    await pc.setLocalDescription(await pc.createOffer());
    return {
      pc,
      sender,
      track,
      estimator,
      recorder: createRtpRecorder(VP8_KEYFRAME_PREFIX.length),
      payload,
      close: () => pc.close(),
    };
  }

  /** 推定に追従する送信元 (下限 120 kbps) を動かし、計測区間の指標を返す。 */
  private async run({ sender, track, estimator, recorder, payload }: Session) {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const link = recorder.createLink({
      capacityBps: payload.capacityBps,
      baseDelayMs: 40,
      maxQueueBytes: payload.maxQueueBytes,
      loss: { seed: payload.seed, randomRate: payload.lossRate },
    });
    link.install(sender.dtlsTransport.iceTransport.connection, "a2b");
    recorder.attach(sender);
    const source = startFrameSource(
      track,
      () => {
        const estimate = estimator.availableBitrate || payload.capacityBps;
        return Math.min(payload.sendBps, Math.max(120_000, estimate));
      },
      {
        prefix: VP8_KEYFRAME_PREFIX,
        createPacket: ({ payload: body, ...header }) =>
          new RtpPacket(
            new RtpHeader({ ...header, payloadType: sender.codec.payloadType }),
            body,
          ),
      },
    );
    try {
      await sleep(payload.warmupMs);
      const fromMs = performance.now();
      const firstIndex = source.writtenAtMs.length;
      await sleep(payload.measureMs);
      const toMs = performance.now();
      source.stop();
      await sleep(1500);
      return {
        ...summarizeRtp(recorder.records, source, {
          fromMs,
          toMs,
          firstIndex,
          deadlineMs: 500,
        }),
        overflow: link.stats("a2b").dropped,
        budget: sender.getRetransmissionBudgetStats(),
        history: sender.getRetransmissionHistoryStats(),
      };
    } finally {
      source.stop();
      link.close();
    }
  }
}
