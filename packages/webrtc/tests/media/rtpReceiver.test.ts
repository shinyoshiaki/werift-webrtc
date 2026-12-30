import { setTimeout } from "timers/promises";

import { describe, expect, test, vi } from "vitest";
import { Red, wrapRtx } from "../../../rtp/src";
import {
  appendRfc3550Padding,
  codecParametersToString,
  defaultPeerConfig,
  kProbePaddingPacketBytes,
  MediaStreamTrack,
  RTCRtpCodecParameters,
  RTCRtpCodingParameters,
  RTCStatsReport,
  RTP_EXTENSION_URI,
  type RtcpPacket,
  RtcpPacketConverter,
  type RtcpRrPacket,
  RtcpSenderInfo,
  RtcpSrPacket,
  RtpHeader,
  RtpPacket,
  RtpReceivePacketType,
  useTWCC,
} from "../../src";
import { RTCRtpReceiver } from "../../src/media/rtpReceiver";
import { createDtlsTransport } from "../fixture";
import {
  collectDeliveredRtp,
  collectReceivedRtp,
  createMediaRtpPacket,
  createPaddingOnlyRtpPacket,
  createRtxRtpPacket,
  createSimulcastMediaPacket,
  createSimulcastRtxFor,
  createSimulcastRtxReceiver,
  createVideoReceiver,
  defaultVideoSsrc,
  getReceiverNack,
  invalidRedPayloadNames,
  invalidRedPayloads,
  receiveMediaOrPadding,
  retransmissionsOf,
} from "./rtpReceiverTestUtils";

const omitProbePaddingConfig = {
  ...defaultPeerConfig,
  filterProbePaddingOnReceiveRtp: true,
};

const deliverProbePaddingConfig = {
  ...defaultPeerConfig,
  filterProbePaddingOnReceiveRtp: false,
};

describe("packages/webrtc/src/media/rtpReceiver.ts", () => {
  test("abort runRtcp", async () =>
    new Promise<void>(async (done) => {
      const dtls = createDtlsTransport();
      const receiver = new RTCRtpReceiver(defaultPeerConfig, "audio", 1234);
      receiver.setDtlsTransport(dtls);

      vi.spyOn(dtls, "sendRtcp");

      Promise.any([
        setTimeout(200).then(() => false),
        receiver.runRtcp().then(() => true),
      ]).then((res) => {
        expect(res).toBeTruthy();
        done();
      });

      await setTimeout(10);
      receiver.stop();
    }));

  test("累積損失が 24 bit を超えても Receiver Report を送り続ける", async () => {
    // Arrange: 番号が毎回 32767 進み、累積損失が 2^23 - 1 を超える。送信ループの待ちは最短にする
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const { receiver, dtls } = createVideoReceiver();
    const sent: Buffer[] = [];
    vi.spyOn(dtls, "sendRtcp").mockImplementation(async (packets) => {
      sent.push(...packets.map((packet) => packet.serialize()));
      return 0;
    });
    for (let i = 0; i < 600; i++) {
      receiver.handleRtpBySsrc(
        createMediaRtpPacket({ sequenceNumber: (i * 32767) & 0xffff }),
        {},
      );
    }

    // Act: 受信開始で動き出した送信ループの最初の報告を待つ
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), 3000);
    receiver.stop();
    random.mockRestore();

    // Assert: 損失は上限で止まり、最大番号には一周した回数が入る
    const [report] = RtcpPacketConverter.deSerialize(sent[0]!) as [
      RtcpRrPacket,
    ];
    expect(report.reports).toHaveLength(1);
    expect(report.reports[0]).toMatchObject({
      packetsLost: 0x7fffff,
      highestSequence: 599 * 32767,
      fractionLost: 255,
    });
  });

  test("32 本以上の SSRC は 31 個ずつ別の datagram の Receiver Report で送る", async () => {
    // Arrange: 70 本の SSRC から 1 個ずつ受信する。送信ループの待ちは最短にする
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const { receiver, dtls } = createVideoReceiver();
    const sent: Buffer[] = [];
    vi.spyOn(dtls, "sendRtcp").mockImplementation(async (packets) => {
      sent.push(Buffer.concat(packets.map((packet) => packet.serialize())));
      return 0;
    });
    const ssrcs = Array.from({ length: 70 }, (_, i) => i + 1);
    for (const ssrc of ssrcs) {
      receiver.handleRtpBySsrc(createMediaRtpPacket({ ssrc }), {});
    }

    // Act: 送信ループの最初の報告を待つ
    await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(3), 3000);
    receiver.stop();
    random.mockRestore();

    // Assert: どの datagram も読み戻せ、すべての SSRC を 1 回ずつ報告する
    const reports = sent
      .slice(0, 3)
      .map((data) => RtcpPacketConverter.deSerialize(data) as RtcpRrPacket[]);
    expect(reports.map((r) => r.map((rr) => rr.reports.length))).toEqual([
      [31],
      [31],
      [8],
    ]);
    expect(
      reports.flatMap((r) => r.flatMap((rr) => rr.reports.map((b) => b.ssrc))),
    ).toEqual(ssrcs);
  });

  test("Receiver Report を分けて送る間に鍵が入れ替わったら、前の鍵の残りは送らない", async () => {
    // Arrange: 70 本の SSRC から受信し、1 つ目の datagram の送信中に鍵が入れ替わる。
    // 送信ループの待ちは最短にする
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const { receiver, dtls } = createVideoReceiver();
    dtls.srtp = {} as typeof dtls.srtp;
    const sent: number[] = [];
    vi.spyOn(dtls, "sendRtcp").mockImplementation(async (packets) => {
      sent.push(...packets.map((p) => (p as RtcpRrPacket).reports.length));
      if (sent.length === 1) dtls.srtp = {} as typeof dtls.srtp;
      return 0;
    });
    for (let ssrc = 1; ssrc <= 70; ssrc++) {
      receiver.handleRtpBySsrc(createMediaRtpPacket({ ssrc }), {});
    }

    // Act: 次の周期の報告まで待つ
    await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(4), 3000);
    receiver.stop();
    random.mockRestore();

    // Assert: 1 回目の残りの 39 本分は、前の SR の時刻を含みうるので送らない。
    //         次の周期に、新しい鍵ですべての SSRC を報告する
    expect(sent.slice(0, 4)).toEqual([31, 31, 31, 8]);
  });

  test("SRTP の鍵が入れ替わったら、番号が続いていても間の番号を NACK も損失計上もしない", () => {
    // Arrange: 95 から 100 を受信する
    const { receiver, dtls } = createVideoReceiver({ nack: true });
    dtls.srtp = {} as typeof dtls.srtp;
    const receive = (sequenceNumber: number) =>
      receiver.handleRtpBySsrc(createMediaRtpPacket({ sequenceNumber }), {});
    for (let seq = 95; seq <= 100; seq++) receive(seq);

    // Act: 相手が DTLS を張り直し、106 と 107 が届く
    dtls.srtp = {} as typeof dtls.srtp;
    receive(106);
    receive(107);
    const { lostSeqNumbers } = getReceiverNack(receiver);
    const [{ reports }] = (receiver as any).buildReceiverReports();
    receiver.stop();

    // Assert: 101 から 105 は、送られなかった番号と区別できない
    expect(lostSeqNumbers).toEqual([]);
    expect(reports[0]).toMatchObject({ packetsLost: 0, fractionLost: 0 });
  });

  test("SRTP の鍵が入れ替わったら、後ろの番号からの再開でも欠落を NACK する", () => {
    // Arrange: 20000 と 20002 を受信し、20001 が欠落している
    const { receiver, dtls } = createVideoReceiver({ nack: true });
    dtls.srtp = {} as typeof dtls.srtp;
    const receive = (sequenceNumber: number) =>
      receiver.handleRtpBySsrc(createMediaRtpPacket({ sequenceNumber }), {});
    receive(20000);
    receive(20002);
    expect(getReceiverNack(receiver).lostSeqNumbers).toEqual([20001]);

    // Act: 相手が DTLS を張り直し、5000 から続けて 5001 を失う
    dtls.srtp = {} as typeof dtls.srtp;
    receive(5000);
    receive(5002);
    const { lostSeqNumbers } = getReceiverNack(receiver);
    receiver.stop();

    // Assert: 前の鍵の欠落は求めず、再開後の欠落だけを求める
    expect(lostSeqNumbers).toEqual([5001]);
  });

  test("SRTP の鍵が入れ替わったら、RTP が届く前の周期送信でも前の鍵の状態を使わない", async () => {
    // Arrange: 101 の欠落を NACK 中で、SR も受けている
    vi.useFakeTimers();
    const { receiver, dtls } = createVideoReceiver({ nack: true });
    dtls.srtp = {} as typeof dtls.srtp;
    const sent = vi.fn(async (_packets: RtcpPacket[]) => 0);
    dtls.sendRtcp = sent;
    for (const sequenceNumber of [100, 102]) {
      receiver.handleRtpBySsrc(createMediaRtpPacket({ sequenceNumber }), {});
    }
    const senderReport = (seconds: number) =>
      new RtcpSrPacket({
        ssrc: 777,
        senderInfo: new RtcpSenderInfo({
          ntpTimestamp: BigInt(seconds) << 32n,
          rtpTimestamp: 0,
          packetCount: 0,
          octetCount: 0,
        }),
      });
    receiver.handleRtcpPacket(senderReport(1));

    try {
      // Act: NACK の周期より先に鍵が入れ替わり、その周期と RR の送信が来る
      dtls.srtp = {} as typeof dtls.srtp;
      await vi.advanceTimersByTimeAsync(20);
      const [{ reports: early }] = (receiver as any).buildReceiverReports();

      // Assert: 前の鍵の欠落は求めず、RR は前の SR の時刻を返さない
      expect(sent).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(early[0]).toMatchObject({ lsr: 0, dlsr: 0 });

      // Act: 新しい相手の SR が RTP より先に届く
      dtls.srtp = {} as typeof dtls.srtp;
      receiver.handleRtcpPacket(senderReport(2));
      receiver.handleRtpBySsrc(createMediaRtpPacket({ sequenceNumber: 5 }), {});
      const [{ reports }] = (receiver as any).buildReceiverReports();

      // Assert: その SR は消えない
      expect(reports[0].lsr).toBe(2 << 16);
    } finally {
      receiver.stop();
      vi.useRealTimers();
    }
  });

  test("SRTP の鍵が入れ替わったら、repaired RID の RTX が最初に届いても前の鍵の欠落を復元しない", () => {
    // Arrange: RID の媒体 SSRC で 11 が欠落している
    const { router, receiver, dtls } = createSimulcastRtxReceiver();
    dtls.srtp = {} as typeof dtls.srtp;
    const delivered = collectDeliveredRtp(receiver.trackByRID.high);
    for (const sequenceNumber of [10, 12]) {
      router.routeRtp(
        createSimulcastMediaPacket({ ssrc: 1000, sequenceNumber, rid: "high" }),
      );
    }

    // Act: 鍵が入れ替わり、11 を復元する RTX が最初に届く
    dtls.srtp = {} as typeof dtls.srtp;
    router.routeRtp(
      createSimulcastRtxFor(1000, 11, { rtxSsrc: 1001, rrid: "high" }),
    );
    const holes = getReceiverNack(receiver).holeCountOf(1000);
    receiver.stop();

    // Assert: 前の鍵の欠落の台帳とは照合しない
    expect(retransmissionsOf(delivered)).toEqual([]);
    expect(holes).toBe(0);
  });

  test("SRTP の鍵が入れ替わった直後に学習した SSRC の MID は、古い番号の packet では更新されない", () => {
    // Arrange: 前の鍵で受信している
    const { receiver, dtls } = createVideoReceiver();
    dtls.srtp = {} as typeof dtls.srtp;
    receiver.handleRtpBySsrc(createMediaRtpPacket({ sequenceNumber: 1 }), {});

    // Act: 鍵が入れ替わり、最初の packet で SSRC を学習してから受信する
    dtls.srtp = {} as typeof dtls.srtp;
    receiver.bindFallbackSsrc(5, 96, { sequenceNumber: 500, mid: true });
    receiver.handleRtpBySsrc(
      createMediaRtpPacket({ ssrc: 5, sequenceNumber: 500 }),
      {},
    );
    const older = receiver.observeFallbackPacket(5, 499)?.midMayUpdate;
    receiver.stop();

    // Assert: 学習したときの番号が残る
    expect(older).toBe(false);
  });

  // 52770 は 20000 から番号空間のほぼ半分の位置で、前の番号を基準にすると前後が逆になる
  test.each([5000, 52770])(
    "SRTP の鍵が入れ替わったら、後ろの番号 (%i) の MID でも学習した SSRC を付け替えられる",
    (start) => {
      // Arrange: 20000 の MID で SSRC を学習している
      const { receiver, dtls } = createVideoReceiver();
      dtls.srtp = {} as typeof dtls.srtp;
      receiver.bindFallbackSsrc(5, 96, { sequenceNumber: 20000, mid: true });

      // Act: 鍵が入れ替わる前と後に、start の packet を調べる
      const before = receiver.observeFallbackPacket(5, start)?.midMayUpdate;
      dtls.srtp = {} as typeof dtls.srtp;
      const after = receiver.observeFallbackPacket(5, start);
      receiver.acceptFallbackPacket(5, after!.ext, true);
      const older = receiver.observeFallbackPacket(5, start - 10)?.midMayUpdate;
      receiver.stop();

      // Assert: 同じ鍵の古い番号では付け替えず、新しい鍵では最初の番号から比べる
      expect(before).toBe(false);
      expect(after?.midMayUpdate).toBe(true);
      expect(older).toBe(false);
    },
  );

  test("別の transport へ移っても、同じ番号の続きとして数える", () => {
    // Arrange: 100 を受信する
    const { receiver, dtls } = createVideoReceiver();
    dtls.srtp = {} as typeof dtls.srtp;
    receiver.handleRtpBySsrc(createMediaRtpPacket({ sequenceNumber: 100 }), {});

    // Act: BUNDLE などで transport が変わり、101 を失って 102 を受信する
    const next = createDtlsTransport();
    next.srtp = {} as typeof dtls.srtp;
    receiver.setDtlsTransport(next);
    receiver.handleRtpBySsrc(createMediaRtpPacket({ sequenceNumber: 102 }), {});
    const [{ reports }] = (receiver as any).buildReceiverReports();
    receiver.stop();

    // Assert: 再開とは扱わず、失った 1 個を数える
    expect(reports[0].packetsLost).toBe(1);
  });

  test("TWCC extension が無い RTP は handleTWCC に undefined を渡さない", () => {
    // Arrange
    const dtls = createDtlsTransport();
    const receiver = new RTCRtpReceiver(defaultPeerConfig, "video", 1234);
    receiver.setDtlsTransport(dtls);
    receiver.prepareReceive({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "video/vp8",
          clockRate: 90000,
          payloadType: 96,
        }),
      ],
      encodings: [],
      headerExtensions: [],
    });
    const handleTWCC = vi.fn();
    (
      receiver as { receiverTWCC?: { handleTWCC: typeof handleTWCC } }
    ).receiverTWCC = { handleTWCC };

    // Act
    receiver.handleRtpBySsrc(
      new RtpPacket(
        new RtpHeader({
          sequenceNumber: 1,
          timestamp: 1,
          payloadType: 96,
          ssrc: 1,
        }),
        Buffer.alloc(10),
      ),
      {},
    );

    // Assert
    expect(handleTWCC).not.toHaveBeenCalled();
  });

  test("handleRTP with RTX packet", async () => {
    const dtls = createDtlsTransport();
    const receiver = new RTCRtpReceiver(defaultPeerConfig, "video", 1234);
    receiver.setDtlsTransport(dtls);

    const track = new MediaStreamTrack({ kind: "video" });
    track.ssrc = 777;

    receiver.addTrack(track);
    receiver.prepareReceive({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "video/vp8",
          clockRate: 90000,
          payloadType: 96,
        }),
        new RTCRtpCodecParameters({
          mimeType: "video/rtx",
          clockRate: 90000,
          payloadType: 97,
          parameters: codecParametersToString({ apt: 96 }),
        }),
      ],
      encodings: [
        new RTCRtpCodingParameters({
          ssrc: 777,
          payloadType: 96,
          rtx: { ssrc: 666 },
        }),
        new RTCRtpCodingParameters({
          ssrc: 666,
          payloadType: 97,
        }),
      ],
      headerExtensions: [],
    });

    setImmediate(() => {
      receiver.handleRtpBySsrc(
        wrapRtx(
          new RtpPacket(
            new RtpHeader({ ssrc: 777, payloadType: 96 }),
            Buffer.from([1, 2, 3, 4]),
          ),
          97,
          0,
          666,
        ),
        {},
      );
    });
    const [rtp, , info] = await track.onReceiveRtp.asPromise();
    expect(rtp.payload).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(info).toEqual({ type: RtpReceivePacketType.retransmission });
  });

  test("resyncCodecs replaces codec map, RTX mapping, and track codec", () => {
    const dtls = createDtlsTransport();
    const receiver = new RTCRtpReceiver(defaultPeerConfig, "video", 1234);
    receiver.setDtlsTransport(dtls);

    const track = new MediaStreamTrack({ kind: "video" });
    track.ssrc = 777;

    // Arrange: VP8 + RTX で受信準備する。
    receiver.addTrack(track);
    receiver.prepareReceive({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "video/vp8",
          clockRate: 90000,
          payloadType: 96,
        }),
        new RTCRtpCodecParameters({
          mimeType: "video/rtx",
          clockRate: 90000,
          payloadType: 97,
          parameters: codecParametersToString({ apt: 96 }),
        }),
      ],
      encodings: [
        new RTCRtpCodingParameters({
          ssrc: 777,
          payloadType: 96,
          rtx: { ssrc: 666 },
        }),
        new RTCRtpCodingParameters({
          ssrc: 666,
          payloadType: 97,
        }),
      ],
      headerExtensions: [],
    });

    // Act: H264 + 新しい RTX mapping に置換する。
    receiver.resyncCodecs({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "video/h264",
          clockRate: 90000,
          payloadType: 98,
        }),
        new RTCRtpCodecParameters({
          mimeType: "video/rtx",
          clockRate: 90000,
          payloadType: 99,
          parameters: codecParametersToString({ apt: 98 }),
        }),
      ],
      encodings: [
        new RTCRtpCodingParameters({
          ssrc: 777,
          payloadType: 98,
          rtx: { ssrc: 666 },
        }),
        new RTCRtpCodingParameters({
          ssrc: 666,
          payloadType: 99,
        }),
      ],
      headerExtensions: [],
    });

    // Assert: track の codec が更新される。
    expect(track.codec?.mimeType.toLowerCase()).toBe("video/h264");

    const received: unknown[] = [];
    track.onReceiveRtp.subscribe((rtp) => {
      received.push(rtp);
    });

    // Act: 除外された VP8 と古い RTX を受信させる。
    receiver.handleRtpBySsrc(
      new RtpPacket(
        new RtpHeader({ ssrc: 777, payloadType: 96 }),
        Buffer.from([1]),
      ),
      {},
    );
    receiver.handleRtpBySsrc(
      new RtpPacket(
        new RtpHeader({ ssrc: 666, payloadType: 97 }),
        Buffer.from([2]),
      ),
      {},
    );

    // Assert: 除外された codec は受信されない。
    expect(received).toHaveLength(0);

    // Act: 残った H264 を受信させる。
    receiver.handleRtpBySsrc(
      new RtpPacket(
        new RtpHeader({ ssrc: 777, payloadType: 98 }),
        Buffer.from([3]),
      ),
      {},
    );

    // Assert: 新しい codec は受信される。
    expect(received).toHaveLength(1);
    receiver.stop();
  });

  test("resyncCodecs reuses transport-scoped TWCC state after codec changes", () => {
    const dtls = createDtlsTransport();
    const receiver = new RTCRtpReceiver(defaultPeerConfig, "video", 1234);
    receiver.setDtlsTransport(dtls);

    const track = new MediaStreamTrack({ kind: "video" });
    track.ssrc = 111;

    // Arrange: transport-cc ありの codec で受信準備し TWCC を開始する。
    receiver.addTrack(track);
    receiver.prepareReceive({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "video/vp8",
          clockRate: 90000,
          payloadType: 96,
          rtcpFeedback: [useTWCC()],
        }),
      ],
      encodings: [new RTCRtpCodingParameters({ ssrc: 111, payloadType: 96 })],
      headerExtensions: [],
    });
    receiver.setupTWCC(111);
    receiver.receiverTWCC!.handleTWCC(1);
    // Arrange: 同じ DTLS transport（BUNDLE）の別 receiver も共有 TWCC を保持する。
    const bundled = new RTCRtpReceiver(defaultPeerConfig, "audio", 5678);
    bundled.setDtlsTransport(dtls);
    bundled.prepareReceive({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "audio/opus",
          clockRate: 48000,
          payloadType: 111,
          rtcpFeedback: [useTWCC()],
        }),
      ],
      encodings: [new RTCRtpCodingParameters({ ssrc: 555, payloadType: 111 })],
      headerExtensions: [],
    });
    bundled.setupTWCC(555);

    // Act: transport-cc なしの codec と新しい SSRC に再同期する。
    receiver.resyncCodecs(
      {
        codecs: [
          new RTCRtpCodecParameters({
            mimeType: "video/h264",
            clockRate: 90000,
            payloadType: 98,
          }),
        ],
        encodings: [new RTCRtpCodingParameters({ ssrc: 222, payloadType: 98 })],
        headerExtensions: [],
      },
      222,
    );

    // Assert: codec で transport-cc が無効なら、この receiver は TWCC を使わない。
    expect(receiver.receiverTWCC).toBeUndefined();

    // Act: transport-cc ありの codec とさらに新しい SSRC に再同期する。
    receiver.resyncCodecs(
      {
        codecs: [
          new RTCRtpCodecParameters({
            mimeType: "video/vp8",
            clockRate: 90000,
            payloadType: 96,
            rtcpFeedback: [useTWCC()],
          }),
        ],
        encodings: [new RTCRtpCodingParameters({ ssrc: 333, payloadType: 96 })],
        headerExtensions: [],
      },
      333,
    );

    // Assert: transport-wide 履歴は codec 再交渉をまたいで共有される。
    expect(receiver.receiverTWCC).toBeDefined();
    expect(receiver.receiverTWCC).toBe(bundled.receiverTWCC);
    expect(Object.keys(receiver.receiverTWCC!.extensionInfo)).toContain("1");
    receiver.stop();
    bundled.stop();
  });

  test("resyncCodecs を繰り返しても共有 TWCC の参照は増えず、stop で定期処理が止まる", () => {
    const dtls = createDtlsTransport();
    const receiver = new RTCRtpReceiver(defaultPeerConfig, "video", 1234);
    receiver.setDtlsTransport(dtls);
    const params = (ssrc: number) => ({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "video/vp8",
          clockRate: 90000,
          payloadType: 96,
          rtcpFeedback: [useTWCC()],
        }),
      ],
      encodings: [new RTCRtpCodingParameters({ ssrc, payloadType: 96 })],
      headerExtensions: [],
    });

    // Arrange: transport-cc ありで受信準備し、共有 TWCC を取得する。
    receiver.prepareReceive(params(111));
    receiver.setupTWCC(111);
    const twcc = receiver.receiverTWCC!;

    // Act: 再交渉相当の resyncCodecs を複数回実行してから stop する。
    receiver.resyncCodecs(params(222), 222);
    receiver.resyncCodecs(params(333), 333);
    receiver.resyncCodecs(params(444), 444);
    const shared = receiver.receiverTWCC;
    receiver.stop();

    // Assert: 同じ transport の共有インスタンスが使われ、最後の解放で 100ms 定期処理が止まる。
    expect(shared).toBe(twcc);
    expect(twcc.twccRunning).toBe(false);
    expect(receiver.receiverTWCC).toBeUndefined();
  });

  test("getStats returns report with seconds-based jitter and byte counters", async () => {
    const dtls = createDtlsTransport();
    const receiver = new RTCRtpReceiver(defaultPeerConfig, "video", 1234);
    receiver.setDtlsTransport(dtls);

    const track = new MediaStreamTrack({ kind: "video", id: "remote-track" });
    track.ssrc = 777;

    receiver.addTrack(track);
    receiver.prepareReceive({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "video/vp8",
          clockRate: 90000,
          payloadType: 96,
        }),
      ],
      encodings: [
        new RTCRtpCodingParameters({
          ssrc: 777,
          payloadType: 96,
        }),
      ],
      headerExtensions: [],
    });

    receiver.handleRtpBySsrc(
      new RtpPacket(
        new RtpHeader({
          ssrc: 777,
          payloadType: 96,
          sequenceNumber: 1,
          timestamp: 0,
        }),
        Buffer.from([1, 2, 3, 4]),
      ),
      {},
    );
    receiver.handleRtpBySsrc(
      new RtpPacket(
        new RtpHeader({
          ssrc: 777,
          payloadType: 96,
          sequenceNumber: 2,
          timestamp: 3000,
        }),
        Buffer.from([5, 6, 7, 8, 9]),
      ),
      {},
    );

    // Act: receiver 単位の stats を取得する。
    const report = await receiver.getStats();

    // Assert: RTCStatsReport と受信メトリクスが仕様寄りに返る。
    expect(report).toBeInstanceOf(RTCStatsReport);
    const inbound = Array.from(report.values()).find(
      (stat) => stat.type === "inbound-rtp",
    ) as any;
    expect(inbound).toBeDefined();
    expect(inbound.bytesReceived).toBe(9);
    expect(inbound.headerBytesReceived).toBeGreaterThan(0);
    expect(inbound.lastPacketReceivedTimestamp).toBeGreaterThan(
      performance.timeOrigin,
    );
    expect(inbound.jitter).toBeGreaterThanOrEqual(0);
    expect(inbound.jitter).toBeLessThan(1);

    if (inbound.transportId) {
      expect(report.has(inbound.transportId)).toBe(true);
    }
  });

  test("getStats exposes inbound root before packets arrive", async () => {
    const dtls = createDtlsTransport();
    const receiver = new RTCRtpReceiver(defaultPeerConfig, "audio", 1234);
    receiver.setDtlsTransport(dtls);

    const track = new MediaStreamTrack({
      kind: "audio",
      id: "pre-receive-track",
    });
    track.ssrc = 555;

    receiver.addTrack(track);
    receiver.prepareReceive({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "audio/opus",
          clockRate: 48000,
          payloadType: 111,
        }),
      ],
      encodings: [
        new RTCRtpCodingParameters({
          ssrc: 555,
          payloadType: 111,
        }),
      ],
      headerExtensions: [],
    });

    // Act: 受信前の receiver から stats を取得する。
    const report = await receiver.getStats();

    // Assert: inbound-rtp root が空報告にならず、未観測カウンタは 0 で返る。
    const inbound = Array.from(report.values()).find(
      (stat) => stat.type === "inbound-rtp",
    ) as any;
    expect(inbound).toBeDefined();
    expect(inbound.trackIdentifier).toBe("pre-receive-track");
    expect(inbound.packetsReceived).toBe(0);
    expect(inbound.bytesReceived).toBe(0);
    expect(inbound.headerBytesReceived).toBe(0);
    expect(inbound.packetsLost).toBe(0);
    expect(inbound.lastPacketReceivedTimestamp).toBeUndefined();
    expect(inbound.jitter).toBeUndefined();
  });

  test("remoteTimestamp is converted to Unix epoch milliseconds", async () => {
    const dtls = createDtlsTransport();
    const receiver = new RTCRtpReceiver(defaultPeerConfig, "audio", 1234);
    receiver.setDtlsTransport(dtls);

    const track = new MediaStreamTrack({
      kind: "audio",
      id: "remote-sr-track",
    });
    track.ssrc = 777;

    receiver.addTrack(track);
    receiver.prepareReceive({
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "audio/opus",
          clockRate: 48000,
          payloadType: 111,
        }),
      ],
      encodings: [
        new RTCRtpCodingParameters({
          ssrc: 777,
          payloadType: 111,
        }),
      ],
      headerExtensions: [],
    });

    receiver.handleRtcpPacket(
      new RtcpSrPacket({
        ssrc: 777,
        senderInfo: new RtcpSenderInfo({
          ntpTimestamp: 2208988800n << 32n,
          rtpTimestamp: 0,
          packetCount: 0,
          octetCount: 0,
        }),
        reports: [],
      }),
    );

    // Act: SR を受けた後の receiver stats を取得する。
    const report = await receiver.getStats();

    // Assert: remoteTimestamp は Unix epoch ms で返る。
    const remoteOutbound = Array.from(report.values()).find(
      (stat) => stat.type === "remote-outbound-rtp",
    ) as any;
    expect(remoteOutbound).toBeDefined();
    expect(remoteOutbound.remoteTimestamp).toBe(0);
    expect(remoteOutbound.reportsSent).toBe(1);
  });

  test.each([
    { config: "既定", peerConfig: undefined },
    { config: "filter false", peerConfig: deliverProbePaddingConfig },
  ])(
    "$config では padding-only も wire の seq のまま type padding で届く",
    ({ peerConfig }) => {
      // Arrange: filterProbePaddingOnReceiveRtp の既定は false
      const { receiver, track } = createVideoReceiver({ peerConfig });
      const received = collectReceivedRtp(track);

      // Act: media → padding → media
      receiveMediaOrPadding(receiver, ["m10", "p11", "m12"]);

      // Assert: seq は補正せず、padding は空 payload の type padding
      expect(received).toEqual([
        { seq: 10, type: "media", payloadLen: 4 },
        { seq: 11, type: "padding", payloadLen: 0 },
        { seq: 12, type: "media", payloadLen: 4 },
      ]);
    },
  );

  // filter 有効時の seq の詰め（遅延・重複・wrap を含む）は tests/pbt/receiver の性質テストで確かめる。

  test("padding-only は TWCC・packet 数には数え、media としては扱わない", async () => {
    // Arrange: NACK + RTX 付き video。TWCC の受信は mock で観察する
    const { receiver, track } = createVideoReceiver({ nack: true, rtx: true });
    const handleTWCC = vi.fn();
    (
      receiver as { receiverTWCC?: { handleTWCC: typeof handleTWCC } }
    ).receiverTWCC = { handleTWCC };
    const received = collectReceivedRtp(track);
    // Arrange: sender と同じ送信直前表現（payload に RFC 3550 padding を載せた wire）
    const header = new RtpHeader({
      sequenceNumber: 1,
      timestamp: 90,
      payloadType: 96,
      ssrc: defaultVideoSsrc,
      padding: true,
      paddingSize: kProbePaddingPacketBytes,
    });
    const wirePayload = appendRfc3550Padding(
      Buffer.alloc(0),
      kProbePaddingPacketBytes,
    );
    const wire = header.serialize(header.serializeSize + wirePayload.length);
    wirePayload.copy(wire, header.payloadOffset);

    // Act: probe（TWCC seq 42 付き padding-only）だけが先に届く
    const probe = RtpPacket.deSerialize(wire);
    receiver.handleRtpBySsrc(probe, {
      [RTP_EXTENSION_URI.transportWideCC]: 42,
    });

    // Assert: 受信側の正規形は空 payload。TWCC には報告するが、padding だけでは unmute しない
    expect(probe.payload.length).toBe(0);
    expect(probe.header.paddingSize).toBe(kProbePaddingPacketBytes);
    expect(handleTWCC).toHaveBeenCalledWith(42);
    expect(track.muted).toBe(true);

    // Act: media → padding → media → RTX
    receiveMediaOrPadding(receiver, ["m2", "p3", "m4"]);
    receiver.handleRtpBySsrc(
      createRtxRtpPacket(createMediaRtpPacket({ sequenceNumber: 2 }), 97, 0),
      {},
    );

    // Assert: media で unmute し、RTX は padding の後でも retransmission
    expect(track.muted).toBe(false);
    expect(received.map((r) => r.type)).toEqual([
      "padding",
      "media",
      "padding",
      "media",
      "retransmission",
    ]);
    // Assert: padding の seq は NACK の欠落に見えない
    expect(getReceiverNack(receiver).lostSeqNumbers).toEqual([]);
    // Assert: packets には padding も数え、bytes は剥がし後の media payload だけ
    const inbound = Array.from((await receiver.getStats()).values()).find(
      (stat) => stat.type === "inbound-rtp",
    ) as any;
    expect(inbound.packetsReceived).toBe(4);
    expect(inbound.bytesReceived).toBe(8);
  });

  test("padding-only under RED negotiation does not parse RED", () => {
    // Arrange: RED と Opus が両方ネゴシエーションされている
    const { receiver } = createVideoReceiver({
      kind: "audio",
      red: true,
    });
    const spy = vi.spyOn(Red, "deSerialize");

    // Act: RED PT の padding-only
    expect(() => {
      receiver.handleRtpBySsrc(
        createPaddingOnlyRtpPacket({
          sequenceNumber: 1,
          payloadType: 111,
        }),
        {},
      );
    }).not.toThrow();

    // Assert: Red.deSerialize に入らない
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test.each(invalidRedPayloadNames)(
    "audio RED: 不正な RED は例外にならずに破棄され、RedHandler の状態を進めず、後続の正規 RED の冗長 block から欠けた番号が復元される (%s)",
    async (name) => {
      // Arrange: RED (PT 111) と Opus (PT 96) を受ける audio receiver。
      const { receiver, track } = createVideoReceiver({
        kind: "audio",
        red: true,
      });
      const delivered: [number, string][] = [];
      track.onReceiveRtp.subscribe((rtp) => {
        delivered.push([rtp.header.sequenceNumber, rtp.payload.toString()]);
      });
      const redPacket = (sequenceNumber: number, payload: Buffer) =>
        createMediaRtpPacket({
          sequenceNumber,
          timestamp: sequenceNumber * 960,
          payloadType: 111,
          payload,
        });
      const primaryOnly = (block: string) =>
        Buffer.concat([Buffer.from([0x60]), Buffer.from(block)]);
      // F=1 PT 96, timestamp offset 960, block 長 6 ("opus-2") + primary (PT 96)
      const withRedundant = Buffer.concat([
        Buffer.from([0xe0, 0x0f, 0x00, 0x06, 0x60]),
        Buffer.from("opus-2"),
        Buffer.from("opus-3"),
      ]);

      // Act: 正規 RED (seq 1)、不正な RED (seq 2)、seq 2 を冗長に持つ正規 RED (seq 3) を受ける。
      receiver.handleRtpBySsrc(redPacket(1, primaryOnly("opus-1")), {});
      expect(() =>
        receiver.handleRtpBySsrc(redPacket(2, invalidRedPayloads[name]), {}),
      ).not.toThrow();
      receiver.handleRtpBySsrc(redPacket(3, withRedundant), {});

      // Assert: 不正な RED は配送されず、seq 2 は seq 3 の冗長 block から復元される。
      expect(delivered).toEqual([
        [1, "opus-1"],
        [2, "opus-2"],
        [3, "opus-3"],
      ]);
      // Assert: 不正な RED は受信統計に数えない。
      const inbound = Array.from((await receiver.getStats()).values()).find(
        (stat) => stat.type === "inbound-rtp",
      ) as unknown as { packetsReceived: number };
      expect(inbound.packetsReceived).toBe(2);
      receiver.stop();
    },
  );

  test("audio RED: 主 block が交渉済みなら受理し、未交渉の冗長 block だけを配送せず、その番号は後の正規の冗長 block から復元される", () => {
    // Arrange: RED (PT 111) と Opus (PT 96) を受ける audio receiver。PT 127 は未交渉。
    const { receiver, track } = createVideoReceiver({
      kind: "audio",
      red: true,
    });
    const delivered: [number, number, string][] = [];
    track.onReceiveRtp.subscribe((rtp) => {
      delivered.push([
        rtp.header.sequenceNumber,
        rtp.header.payloadType,
        rtp.payload.toString(),
      ]);
    });
    const redPacket = (sequenceNumber: number, payload: Buffer) =>
      createMediaRtpPacket({
        sequenceNumber,
        timestamp: sequenceNumber * 960,
        payloadType: 111,
        payload,
      });
    // F=1 の冗長 block (timestamp offset 960, block 長 6) + primary (PT 96)
    const withRedundant = (
      redundantPayloadType: number,
      redundant: string,
      primary: string,
    ) =>
      Buffer.concat([
        Buffer.from([0x80 | redundantPayloadType, 0x0f, 0x00, 0x06, 0x60]),
        Buffer.from(redundant),
        Buffer.from(primary),
      ]);

    // Act: seq 2 を未交渉 PT の冗長 block で持つ RED (seq 3) を受ける。
    receiver.handleRtpBySsrc(
      redPacket(3, withRedundant(127, "unknwn", "opus-3")),
      {},
    );

    // Assert: primary だけが配送される。
    expect(delivered).toEqual([[3, 96, "opus-3"]]);

    // Act: seq 2 を交渉済み PT の冗長 block で持つ RED (seq 3 の再送) を受ける。
    receiver.handleRtpBySsrc(
      redPacket(3, withRedundant(96, "opus-2", "opus-3")),
      {},
    );

    // Assert: 読み飛ばした block は seq 2 を消費していないので、seq 2 が復元される。
    expect(delivered).toEqual([
      [3, 96, "opus-3"],
      [2, 96, "opus-2"],
    ]);
    receiver.stop();
  });

  test("BUNDLE の複数 receiver は同一 DTLS の ReceiverTWCC を共有する", () => {
    // Arrange
    const dtls = createDtlsTransport();
    const codec = new RTCRtpCodecParameters({
      mimeType: "video/vp8",
      clockRate: 90000,
      payloadType: 96,
      rtcpFeedback: [{ type: "transport-cc" }],
    });
    const audio = new RTCRtpReceiver(defaultPeerConfig, "audio", 1);
    const video = new RTCRtpReceiver(defaultPeerConfig, "video", 2);
    audio.setDtlsTransport(dtls);
    video.setDtlsTransport(dtls);
    const params = {
      codecs: [codec],
      encodings: [],
      headerExtensions: [],
    };
    audio.prepareReceive(params);
    video.prepareReceive(params);

    // Act
    audio.setupTWCC(100);
    video.setupTWCC(200);

    // Assert
    expect(audio.receiverTWCC).toBeDefined();
    expect(audio.receiverTWCC).toBe(video.receiverTWCC);
    audio.receiverTWCC!.twccRunning = false;
  });
});
