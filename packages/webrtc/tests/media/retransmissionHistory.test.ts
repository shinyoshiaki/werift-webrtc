import { setTimeout } from "timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  GccBandwidthEstimator,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
  type RTCRtpSender,
  RTP_EXTENSION_URI,
  type SentInfo,
} from "../../src";
import { mockMonotonicClock } from "../fixture";
import {
  arrangeHistorySender,
  nack,
  sendMediaRange,
} from "./retransmissionHistoryTestUtils";
import { prepareConnectedSender, settleGccProbe } from "./twccTestUtils";

describe("RTCRtpSender retransmissionHistory", () => {
  const started: RTCRtpSender[] = [];
  afterEach(() => {
    for (const sender of started.splice(0)) sender.stop();
    vi.restoreAllMocks();
  });
  const arrange = (options: Parameters<typeof arrangeHistorySender>[0]) => {
    const setup = arrangeHistorySender(options);
    started.push(setup.sender);
    return setup;
  };

  test("SRTP: 折り返し前の古い seq を長い履歴から非 RTX で再送しても復号できる", async () => {
    // Arrange: 65200..65535, 0..299 と送り、seq 65300 は経路上で失われる
    const { sender, srtp } = arrange({
      srtpLoopback: true,
      retransmissionHistory: { maxPackets: 1024 },
    });
    srtp!.loseNext(65300);
    await sendMediaRange(sender, 65200, 636);
    srtp!.received.length = 0;

    // Act: 536 パケット前 (折り返し前) の seq 65300 を NACK し、続けて新しい media を送る
    nack(sender, [65300]);
    await setTimeout(0);
    await sendMediaRange(sender, 300, 1);

    // Assert: 再送と後続はどちらも復号でき、ROC の推定は壊れない
    expect(srtp!.failures).toEqual([]);
    expect(srtp!.received.map((p) => p.header.sequenceNumber)).toEqual([
      65300, 300,
    ]);
  });

  test("minRetransmitIntervalMs: pacing で書き込みが遅れても、間隔は書き込み時刻から数え、保留中の再 NACK は重ねて送らない", async () => {
    // Arrange: 間隔 1000 ms。書き込みを手動で保留できる sender
    const clock = mockMonotonicClock(1000);
    const { sender, sendRtp } = arrange({
      rtx: true,
      retransmissionHistory: { maxPackets: 512, minRetransmitIntervalMs: 1000 },
    });
    await sendMediaRange(sender, 0, 10);
    sendRtp.mockClear();
    let release!: () => void;
    sendRtp.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(12))),
    );

    // Act: t=0 の NACK は書き込み待ち。その間の再 NACK、書き込み (t=900)、t=1001 の NACK
    nack(sender, [3]);
    await setTimeout(0);
    clock.advance(500);
    nack(sender, [3]);
    await setTimeout(0);
    clock.advance(400);
    release();
    await setTimeout(0);
    clock.advance(101);
    nack(sender, [3]);
    await setTimeout(0);

    // Assert: 保留中の再 NACK も、書き込みから 101 ms 後の NACK も送られない
    expect(sendRtp).toHaveBeenCalledTimes(1);
    expect(sender.getRetransmissionHistoryStats().suppressed).toBe(2);

    // Act: 書き込み (t=900) から 1000 ms 後
    clock.advance(899);
    nack(sender, [3]);
    await setTimeout(0);

    // Assert: 再送される
    expect(sendRtp).toHaveBeenCalledTimes(2);
    clock.restore();
  });

  test("codec 再交渉: pacing で待つ再送は捨てられ、待っていたメディアは新しい履歴に入らない", async () => {
    // Arrange: 速い pacing で 10 個送り、その後 pacing を絞る (1 個 約 200 ms)
    const gcc = new GccBandwidthEstimator(100_000);
    const { sender, sentPackets } = await prepareConnectedSender(gcc, {
      rtx: true,
      retransmissionHistory: { maxPackets: 64 },
    });
    started.push(sender);
    settleGccProbe(gcc, { pacingBps: 50_000_000 });
    await sendMediaRange(sender, 0, 10, 1000);
    settleGccProbe(gcc, { pacingBps: 40_000 });
    sentPackets.length = 0;
    const h264 = [
      new RTCRtpCodecParameters({
        mimeType: "video/H264",
        clockRate: 90000,
        payloadType: 98,
        parameters: "packetization-mode=1",
      }),
      new RTCRtpCodecParameters({
        mimeType: "video/rtx",
        clockRate: 90000,
        payloadType: 99,
        parameters: "apt=98",
      }),
    ];

    // Act: 再送とメディアを pacing で待たせている間に H.264 へ再交渉する
    nack(sender, [1, 2, 3, 4, 5]);
    void sendMediaRange(sender, 10, 3, 1000);
    await setTimeout(0);
    const sentBeforeSwitch = sentPackets.length;
    sender.prepareSend({
      codecs: h264,
      headerExtensions: [
        new RTCRtpHeaderExtensionParameters({
          id: 3,
          uri: RTP_EXTENSION_URI.transportWideCC,
        }),
      ],
      muxId: "0",
      rtcp: { cname: "test", mux: true },
    });
    await setTimeout(1500);

    // Assert: 再交渉後に旧 codec の再送 (RTX PT 99 で包んだ VP8) は送られない
    const resentAfter = sentPackets
      .slice(sentBeforeSwitch)
      .filter((p) => p.header.ssrc === sender.rtxSsrc);
    expect(resentAfter).toHaveLength(0);
    // Assert: 履歴に残るのは新しい codec (PT 98) で送ったパケットだけ
    for (let seq = 0; seq < 13; seq++) {
      const kept = sender.retransmissionHistory.peek(seq);
      if (kept) expect(kept.header.payloadType).toBe(98);
    }

    // Act: 再送なしでメディアだけを pacing で待たせ、待っている間に VP8 へ戻す
    sentPackets.length = 0;
    void sendMediaRange(sender, 100, 3, 1000);
    await setTimeout(0);
    sender.prepareSend({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "video/VP8",
          clockRate: 90000,
          payloadType: 96,
        }),
      ],
      headerExtensions: [
        new RTCRtpHeaderExtensionParameters({
          id: 3,
          uri: RTP_EXTENSION_URI.transportWideCC,
        }),
      ],
      muxId: "0",
      rtcp: { cname: "test", mux: true },
    });
    await setTimeout(1500);

    // Assert: 再交渉前に PT を決めて待っていたメディア (PT 98) は新しい履歴に入らず、
    // 残っているのは今の codec (PT 96) で送ったものだけ
    expect(sentPackets.some((p) => p.header.payloadType === 98)).toBe(true);
    for (const sent of sentPackets) {
      const kept = sender.retransmissionHistory.peek(
        sent.header.sequenceNumber,
      );
      if (kept) expect(kept.header.payloadType).toBe(96);
    }
  });

  test("GCC: キューで待つ再送はソース切替で捨てられ、切替後に旧ソースのパケットを送らない", async () => {
    // Arrange: 速い pacing で 10 個送り、その後 pacing を絞って再送を待たせる
    const gcc = new GccBandwidthEstimator(100_000);
    const { sender, sentPackets } = await prepareConnectedSender(gcc, {
      rtx: false,
      retransmissionHistory: { maxPackets: 64 },
    });
    started.push(sender);
    settleGccProbe(gcc, { pacingBps: 50_000_000 });
    await sendMediaRange(sender, 0, 10, 1000);
    settleGccProbe(gcc, { pacingBps: 8_000 });
    sentPackets.length = 0;

    // Act: 複数の seq を NACK し、キューまたは pacing 待ちの間にソースを切り替える
    nack(sender, [1, 2, 3, 4, 5]);
    await setTimeout(0);
    const sentBeforeSwitch = sentPackets.length;
    sender.replaceRTP({ sequenceNumber: 5000, timestamp: 0 });
    await setTimeout(1500);

    // Assert: 切替後に旧ソースの再送は 1 つも送られない
    expect(sentPackets.length).toBe(sentBeforeSwitch);
  });

  test("GCC: 再送は新しい TWCC seq と isRetransmission で送られ、履歴エントリは変わらない", async () => {
    // Arrange: GCC + TWCC + RTX なしの sender (再送は元 SSRC で同じ seq)
    const gcc = new GccBandwidthEstimator(100_000);
    const { sender, sentPackets } = await prepareConnectedSender(gcc, {
      rtx: false,
      retransmissionHistory: { maxPackets: 1024 },
    });
    started.push(sender);
    settleGccProbe(gcc, { pacingBps: 50_000_000 });
    await sendMediaRange(sender, 0, 300);
    const twccOf = (extensions: { id: number; payload: Buffer }[]) =>
      extensions.find((e) => e.id === 3)!.payload.readUInt16BE(0);
    const entry = sender.retransmissionHistory.peek(10)!;
    const entryTwcc = twccOf(entry.header.extensions);
    const sent: SentInfo[] = [];
    const rtpPacketSent = gcc.rtpPacketSent.bind(gcc);
    vi.spyOn(gcc, "rtpPacketSent").mockImplementation((info) => {
      sent.push(info);
      return rtpPacketSent(info);
    });
    sentPackets.length = 0;

    // Act: seq 10 を 2 回 NACK する (待機中の再送は重ねないので、書いた後にもう 1 回)
    nack(sender, [10]);
    await vi.waitFor(() => expect(sentPackets).toHaveLength(1));
    await setTimeout(0);
    nack(sender, [10]);
    await vi.waitFor(() => expect(sentPackets).toHaveLength(2));

    // Assert: 再送ごとに新しい TWCC seq が振られ、SentInfo は再送扱い
    const twccs = sentPackets.map((p) => twccOf(p.header.extensions));
    expect(new Set([entryTwcc, ...twccs]).size).toBe(3);
    expect(sent.map((s) => s.isRetransmission)).toEqual([true, true]);
    expect(sentPackets.map((p) => p.header.sequenceNumber)).toEqual([10, 10]);
    // Assert: 履歴エントリの header (TWCC 拡張) は送信時のまま
    expect(sender.retransmissionHistory.peek(10)).toBe(entry);
    expect(twccOf(entry.header.extensions)).toBe(entryTwcc);
  });

  test("minRetransmitIntervalMs: DTLS 書き込みに失敗した再送は抑制せず、次の NACK で再送する", async () => {
    // Arrange: 抑制間隔 10 s の sender。最初の再送の書き込みを失敗させる
    const { sender, sendRtp } = arrange({
      retransmissionHistory: {
        maxPackets: 512,
        minRetransmitIntervalMs: 10_000,
      },
    });
    await sendMediaRange(sender, 0, 5);
    sendRtp.mockClear();
    sendRtp.mockRejectedValueOnce(new Error("write failed"));
    sendRtp.mockResolvedValue(12);

    // Act: 失敗する NACK、続けて同じ seq の NACK、さらに成功後の NACK
    nack(sender, [2]);
    await setTimeout(10);
    nack(sender, [2]);
    await setTimeout(10);
    nack(sender, [2]);
    await setTimeout(10);

    // Assert: 失敗した分は再試行され、成功した再送の後だけ抑制される
    expect(sendRtp).toHaveBeenCalledTimes(2);
    expect(sender.getRetransmissionHistoryStats().suppressed).toBe(1);
  });

  test("minRetransmitIntervalMs: DTLS が size 0 (未書き込み) を返した再送は抑制せず、次の NACK で再送する", async () => {
    // Arrange: 実際の RTCDtlsTransport と同じく、reject せず 0 を返す書き込み
    const { sender, sendRtp } = arrange({
      retransmissionHistory: {
        maxPackets: 512,
        minRetransmitIntervalMs: 10_000,
      },
    });
    await sendMediaRange(sender, 0, 5);
    sendRtp.mockClear();
    sendRtp.mockResolvedValueOnce(0);
    sendRtp.mockResolvedValue(12);

    // Act
    nack(sender, [2]);
    await setTimeout(10);
    nack(sender, [2]);
    await setTimeout(10);
    nack(sender, [2]);
    await setTimeout(10);

    // Assert: 0 を返した分は再試行され、書き込めた再送の後だけ抑制される
    expect(sendRtp).toHaveBeenCalledTimes(2);
    expect(sender.getRetransmissionHistoryStats().suppressed).toBe(1);
  });

  test("再送の DTLS 書き込みが失敗しても未処理の reject を出さない", async () => {
    // Arrange: 送信後に DTLS 書き込みを失敗させる
    const { sender, sendRtp } = arrange({
      retransmissionHistory: { maxPackets: 512 },
    });
    await sendMediaRange(sender, 0, 5);
    sendRtp.mockClear();
    sendRtp.mockRejectedValue(new Error("write failed"));
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);

    try {
      // Act
      nack(sender, [1, 2]);
      await setTimeout(10);

      // Assert: reject は捕捉され、未処理として報告されない
      expect(sendRtp).toHaveBeenCalledTimes(2);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("PeerConfig.retransmissionHistory", () => {
  test("既定は {}、指定値は複製され、setConfiguration 後に作る sender から反映される", async () => {
    // Arrange: 履歴設定付きの PC を作り、元のオブジェクトを書き換える
    const options = { durationMs: 2000, maxPackets: 4096 };
    const pc = new RTCPeerConnection({ retransmissionHistory: options });
    options.maxPackets = 1;
    const defaultPc = new RTCPeerConnection();

    try {
      // Act: 設定変更の前後に transceiver を作る
      const before = pc.addTransceiver("video").sender;
      pc.setConfiguration({ retransmissionHistory: { maxPackets: 256 } });
      const after = pc.addTransceiver("video").sender;
      const byDefault = defaultPc.addTransceiver("video").sender;

      // Assert: 既定は 128 パケット
      expect(defaultPc.config.retransmissionHistory).toEqual({});
      expect(byDefault.retransmissionHistory.options.maxPackets).toBe(128);
      // Assert: 構築時の値は複製され、呼び出し側の変更は届かない
      expect(before.retransmissionHistory.options).toMatchObject({
        durationMs: 2000,
        maxPackets: 4096,
      });
      // Assert: setConfiguration は既存 sender を変えず、新しい sender に効く
      expect(after.retransmissionHistory.options).toMatchObject({
        durationMs: Infinity,
        maxPackets: 256,
      });
    } finally {
      await pc.close();
      await defaultPc.close();
    }
  });
});
