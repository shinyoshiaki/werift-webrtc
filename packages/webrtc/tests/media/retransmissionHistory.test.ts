import { setTimeout } from "timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  GccBandwidthEstimator,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
  type RTCRtpSender,
  RTP_EXTENSION_URI,
  RtpPacket,
  type SentInfo,
  unwrapRtx,
} from "../../src";
import {
  MAX_RETRANSMISSION_HISTORY_PACKETS,
  RetransmissionHistory,
  resolveRetransmissionHistoryOptions,
} from "../../src/media/sender/retransmissionHistory";
import { mockMonotonicClock } from "../fixture";
import {
  arrangeHistorySender,
  decodeRetransmission,
  historyPacket,
  nack,
  renegotiationCases,
  retransmittedSeqs,
  sendMediaRange,
} from "./retransmissionHistoryTestUtils";
import { prepareConnectedSender, settleGccProbe } from "./twccTestUtils";

describe("RetransmissionHistory options", () => {
  test("未指定は 128 パケット・時間無制限、durationMs 指定時は既定の上限が付く", () => {
    // Act: 未指定 / durationMs のみ / 不正値 / 上限超過を解釈する
    const defaults = resolveRetransmissionHistoryOptions(undefined);
    const timed = resolveRetransmissionHistoryOptions({ durationMs: 2000 });
    const invalid = resolveRetransmissionHistoryOptions({
      durationMs: Number.NaN,
      maxPackets: -1,
      maxBytes: 0,
      minRetransmitIntervalMs: Number.POSITIVE_INFINITY,
    });
    const clamped = resolveRetransmissionHistoryOptions({
      maxPackets: 1_000_000.7,
    });

    // Assert: 既定は現状の 128 パケット、byte と時間は無制限
    expect(defaults).toEqual({
      durationMs: Infinity,
      maxPackets: 128,
      maxBytes: Infinity,
      minRetransmitIntervalMs: 0,
    });
    // Assert: durationMs だけでもパケット数と byte の上限が必ず付く
    expect(timed).toEqual({
      durationMs: 2000,
      maxPackets: 4096,
      maxBytes: 8 * 1024 * 1024,
      minRetransmitIntervalMs: 0,
    });
    // Assert: 不正値は既定値に戻る
    expect(invalid).toEqual(defaults);
    // Assert: maxPackets は seq 空間の半分で頭打ち
    expect(clamped.maxPackets).toBe(MAX_RETRANSMISSION_HISTORY_PACKETS);
  });
});

describe("RetransmissionHistory bounds", () => {
  test("maxPackets: 直近 maxPackets 個は引け、それより古いものは引けない", () => {
    // Arrange: 2 のべき乗でない上限 (スロットは 1024) に 1001 個入れる
    const history = new RetransmissionHistory({ maxPackets: 1000 });
    for (let seq = 0; seq <= 1000; seq++) history.put(historyPacket(seq), 0);

    // Act / Assert: 最古の 1 個だけが数で捨てられる
    expect(history.getForRetransmission(0, 0)).toBeUndefined();
    expect(history.getForRetransmission(1, 0)?.header.sequenceNumber).toBe(1);
    expect(history.size).toBe(1000);
    expect(history.getStats().evictedByCount).toBe(1);
  });

  test("durationMs: 境界ちょうどは引け、1 ms 過ぎると引けない", () => {
    // Arrange: t=0 と t=10 に 1 個ずつ送る
    const history = new RetransmissionHistory({ durationMs: 100 });
    history.put(historyPacket(1), 0);
    history.put(historyPacket(2), 10);

    // Act / Assert: t=100 では seq 1 は保持範囲内
    expect(history.getForRetransmission(1, 100)).toBeDefined();
    // Act / Assert: t=101 で seq 1 は期限切れ、seq 2 は残る
    expect(history.getForRetransmission(1, 101)).toBeUndefined();
    expect(history.getForRetransmission(2, 101)).toBeDefined();
    expect(history.getStats()).toMatchObject({
      evictedByAge: 1,
      packets: 1,
      hits: 2,
      misses: 1,
    });
  });

  test("maxBytes: 合計 byte が上限以下なら保持し、超えたら古い順に捨てる", () => {
    // Arrange: 1000 byte のパケットを上限 3000 byte の履歴に入れる
    const history = new RetransmissionHistory({
      maxPackets: 100,
      maxBytes: 3000,
    });
    for (let seq = 1; seq <= 3; seq++) history.put(historyPacket(seq, 1000), 0);

    // Assert: ちょうど上限では 3 個とも残る
    expect(history.bytes).toBe(3000);
    expect(history.size).toBe(3);

    // Act: 4 個目を入れる
    history.put(historyPacket(4, 1000), 0);

    // Assert: 最古の seq 1 が byte 上限で捨てられる
    expect(history.peek(1)).toBeUndefined();
    expect(history.peek(2)).toBeDefined();
    expect(history.bytes).toBe(3000);
    expect(history.getStats().evictedByBytes).toBe(1);
  });

  test("1080p60 相当 (8 Mbps, 1200 B) を流し続けても、N sender の各履歴が上限を超えない", () => {
    // Arrange: 2 s / 2048 パケット / 2 MiB の上限を持つ 4 視聴者分の履歴
    const options = {
      durationMs: 2000,
      maxPackets: 2048,
      maxBytes: 2 * 1024 * 1024,
    };
    const histories = Array.from(
      { length: 4 },
      () => new RetransmissionHistory(options),
    );
    const packetsPerSecond = 8_000_000 / 8 / 1200;
    let maxSize = 0;
    let maxBytes = 0;

    // Act: 10 秒分 (seq は 2 周近く折り返す) を各履歴へ入れる
    for (let i = 0; i < packetsPerSecond * 10; i++) {
      const nowMs = (i * 1000) / packetsPerSecond;
      const packet = historyPacket(i & 0xffff, 1200);
      for (const history of histories) {
        history.put(packet, nowMs);
        maxSize = Math.max(maxSize, history.size);
        maxBytes = Math.max(maxBytes, history.bytes);
      }
    }

    // Assert: どの時点でも各履歴はパケット数・byte の上限内
    expect(maxSize).toBeLessThanOrEqual(options.maxPackets);
    expect(maxBytes).toBeLessThanOrEqual(options.maxBytes);
    // Assert: 2 s (約 1667 個) 分が保持されている
    expect(histories[0].size).toBeGreaterThan(1600);
  });

  test("seq 65535→0 の折り返しをまたいでも別の周回のパケットを返さない", () => {
    // Arrange: 65000..65535, 0..499 と入れる (1036 個 / 上限 2000)
    const history = new RetransmissionHistory({ maxPackets: 2000 });
    for (let i = 0; i < 1036; i++) {
      history.put(historyPacket((65000 + i) & 0xffff, 100, i & 0xff), 0);
    }

    // Act / Assert: 折り返し前後どちらも元の seq とペイロードで引ける
    expect(history.peek(65535)?.payload[0]).toBe(535 & 0xff);
    expect(history.peek(0)?.payload[0]).toBe(536 & 0xff);
    // Act / Assert: 送っていない seq は空振りする
    expect(history.getForRetransmission(64999, 0)).toBeUndefined();
    expect(history.getForRetransmission(500, 0)).toBeUndefined();
  });

  test("minRetransmitIntervalMs: 間隔内の同じ seq の再要求は抑制し、過ぎれば再送する", () => {
    // Arrange: 抑制間隔 50 ms の履歴に 1 個入れる
    const history = new RetransmissionHistory({ minRetransmitIntervalMs: 50 });
    history.put(historyPacket(7), 0);

    // Act / Assert: 1 回目は引け、49 ms 後は抑制、50 ms 後は再び引ける
    const first = history.getForRetransmission(7, 0)!;
    history.retransmissionWritten(first, 0);
    expect(history.getForRetransmission(7, 49)).toBeUndefined();
    expect(history.getForRetransmission(7, 50)).toBeDefined();
    expect(history.getStats()).toMatchObject({ hits: 2, suppressed: 1 });
  });

  test("seq が飛んでも件数は実際の保持数で数え、衝突する seq を早期に失わない", () => {
    // Arrange: 4 個まで保持する履歴に、スロット数で衝突しうる seq (1 と 5) を入れる
    const history = new RetransmissionHistory({ maxPackets: 4 });

    // Act: 飛び番号 (中継元で欠落) を含む seq を送る
    for (const seq of [1, 5, 9, 13]) history.put(historyPacket(seq), 0);

    // Assert: 4 個すべてが引け、追い出しは起きていない
    expect([1, 5, 9, 13].map((seq) => history.peek(seq) !== undefined)).toEqual(
      [true, true, true, true],
    );
    expect(history.size).toBe(4);
    expect(history.getStats().evictedByCount).toBe(0);

    // Act: 5 個目を入れる
    history.put(historyPacket(17), 0);

    // Assert: 最も古い seq 1 だけが件数超過で追い出される
    expect(history.peek(1)).toBeUndefined();
    expect([5, 9, 13, 17].every((seq) => history.peek(seq))).toBe(true);
    expect(history.getStats().evictedByCount).toBe(1);
  });

  test("同じ seq の再登録は置き換えで、追い出しとして数えず byte も二重に数えない", () => {
    // Arrange
    const history = new RetransmissionHistory({ maxPackets: 4 });
    history.put(historyPacket(7, 1000, 1), 0);
    history.put(historyPacket(8, 500), 0);
    const bytesBefore = history.bytes;

    // Act: seq 7 を別内容 (同じサイズ) で再登録する
    history.put(historyPacket(7, 1000, 2), 1);

    // Assert: 件数・byte・統計は変わらず、新しい内容が引ける
    expect(history.size).toBe(2);
    expect(history.bytes).toBe(bytesBefore);
    expect(history.getStats()).toMatchObject({
      evictedByCount: 0,
      evictedByBytes: 0,
      evictedByAge: 0,
    });
    expect(history.getForRetransmission(7, 1)!.payload[0]).toBe(2);
  });

  test("再登録した seq は送信順で最新になり、古い順の追い出しに使われない", () => {
    // Arrange: 3 個保持する履歴に 1,2,3 を入れ、1 を再登録する
    const history = new RetransmissionHistory({ maxPackets: 3 });
    for (const seq of [1, 2, 3]) history.put(historyPacket(seq), 0);
    history.put(historyPacket(1), 1);

    // Act
    history.put(historyPacket(4), 2);

    // Assert: 最も古い 2 が追い出され、再登録した 1 は残る
    expect(history.peek(2)).toBeUndefined();
    expect([1, 3, 4].every((seq) => history.peek(seq))).toBe(true);
    expect(history.getStats().evictedByCount).toBe(1);
  });

  test("minRetransmitIntervalMs: 間隔は実際の書き込み時刻から数え、保留中の再送がある間は重ねて取り出さない", () => {
    // Arrange: 間隔 1000 ms。0 ms の NACK の再送が 900 ms に書き込まれる
    const history = new RetransmissionHistory({
      minRetransmitIntervalMs: 1000,
    });
    history.put(historyPacket(7), 0);
    const first = history.getForRetransmission(7, 0)!;

    // Act / Assert: 書き込み前の NACK は保留中として抑制される
    expect(history.getForRetransmission(7, 500)).toBeUndefined();
    history.retransmissionWritten(first, 900);

    // Assert: 取得から 1000 ms 経っていても、書き込み (900 ms) から 1000 ms 未満は抑制する
    expect(history.getForRetransmission(7, 1001)).toBeUndefined();
    expect(history.getForRetransmission(7, 1900)).toBeDefined();
  });

  test("cancelRetransmission: 送れなかった再送は保留を解いて再試行でき、書き込み済みの時刻は巻き戻さない", () => {
    // Arrange: 間隔 50 ms。0 ms の再送は書き込み済み、60 ms の再送は送れなかった
    const history = new RetransmissionHistory({ minRetransmitIntervalMs: 50 });
    history.put(historyPacket(7), 0);
    history.retransmissionWritten(history.getForRetransmission(7, 0)!, 0);
    const failed = history.getForRetransmission(7, 60)!;

    // Act
    history.cancelRetransmission(failed);

    // Assert: 保留が解け、0 ms の書き込みから 50 ms 以上なので再送できる
    const retry = history.getForRetransmission(7, 61)!;
    expect(retry).toBeDefined();
    // Assert: 古い試行の取り消しは新しい試行の保留を解かない (別 packet には効かない)
    history.put(historyPacket(7), 62);
    const newer = history.getForRetransmission(7, 62)!;
    history.cancelRetransmission(failed);
    expect(history.getForRetransmission(7, 200)).toBeUndefined();
    history.cancelRetransmission(newer);
    expect(history.getForRetransmission(7, 201)).toBeDefined();
  });

  test("clear 後は何も引けず、byte もパケット数も 0 に戻る", () => {
    // Arrange
    const history = new RetransmissionHistory({ maxPackets: 16 });
    for (let seq = 0; seq < 40; seq++) history.put(historyPacket(seq), 0);

    // Act
    history.clear();
    history.put(historyPacket(100), 0);

    // Assert: clear 前の seq は引けず、後に入れたものだけが残る
    expect(history.peek(39)).toBeUndefined();
    expect(history.peek(100)).toBeDefined();
    expect(history.size).toBe(1);
    expect(history.bytes).toBe(historyPacket(100).serializeSize);
  });
});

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

  test("既定設定では 128 パケットより前の seq は再送しない (現状維持)", async () => {
    // Arrange: 既定の sender で 200 個送る
    const { sender, sendRtp } = arrange({ rtx: true });
    await sendMediaRange(sender, 0, 200);
    sendRtp.mockClear();

    // Act: 128 個より前 (seq 0..71) と範囲内 (seq 72) を NACK する
    nack(sender, [0, 71, 72]);
    await setTimeout(0);

    // Assert: 範囲内の 72 だけが RTX で再送される
    expect(retransmittedSeqs(sender, sendRtp.mock.calls)).toEqual([72]);
    expect(sender.getRetransmissionHistoryStats()).toMatchObject({
      packets: 128,
      hits: 1,
      misses: 2,
    });
  });

  test.each([{ rtx: true }, { rtx: false }])(
    "履歴を伸ばすと 128 パケットより前の seq も再送する (rtx=$rtx)",
    async ({ rtx }) => {
      // Arrange: 1024 パケット保持の sender で 600 個送る
      const { sender, sendRtp } = arrange({
        rtx,
        retransmissionHistory: { maxPackets: 1024 },
      });
      await sendMediaRange(sender, 0, 600);
      sendRtp.mockClear();

      // Act: 500 個前の seq を NACK する
      nack(sender, [100]);
      await setTimeout(0);

      // Assert: RTX なら RTX SSRC、なしなら元 SSRC で seq 100 が再送される
      expect(sendRtp).toHaveBeenCalledTimes(1);
      const header = sendRtp.mock.calls[0][1];
      expect(header.ssrc).toBe(rtx ? sender.rtxSsrc : sender.ssrc);
      expect(retransmittedSeqs(sender, sendRtp.mock.calls)).toEqual([100]);
      // Assert: ペイロードは seq 100 の送信時のもの
      const payload = rtx
        ? unwrapRtx(new RtpPacket(header, sendRtp.mock.calls[0][0]), 96, 0)
            .payload
        : sendRtp.mock.calls[0][0];
      expect(payload[0]).toBe(100);
    },
  );

  test("durationMs: 保持時間内の NACK は再送し、過ぎたものは再送しない", async () => {
    // Arrange: 2 s 保持の sender で t=0 に seq 0..299 を送る
    const clock = mockMonotonicClock(1000);
    const { sender, sendRtp } = arrange({
      retransmissionHistory: { durationMs: 2000 },
    });
    await sendMediaRange(sender, 0, 300);

    // Act: 2000 ms 後に seq 0 を NACK する
    clock.advance(2000);
    sendRtp.mockClear();
    nack(sender, [0]);
    await setTimeout(0);

    // Assert: 境界ちょうどは再送される
    expect(retransmittedSeqs(sender, sendRtp.mock.calls)).toEqual([0]);

    // Act: さらに 1 ms 後に seq 1 を NACK する
    clock.advance(1);
    sendRtp.mockClear();
    nack(sender, [1]);
    await setTimeout(0);

    // Assert: 期限切れで再送されない
    expect(sendRtp).not.toHaveBeenCalled();
    expect(sender.getRetransmissionHistoryStats().evictedByAge).toBe(300);
  });

  test("RTT 遅延: バースト損失の NACK が 128 パケット分より後に届いても復旧できる", async () => {
    // Arrange: 2 s 保持と既定の sender、どちらも SRTP ループバックで送る
    const long = arrange({
      rtx: true,
      srtpLoopback: true,
      retransmissionHistory: { durationMs: 2000 },
    });
    const short = arrange({ rtx: true, srtpLoopback: true });
    for (const { sender, srtp } of [long, short]) {
      // seq 100..109 のバーストが経路上で失われ、その後 400 個送られる
      for (let seq = 100; seq < 110; seq++) srtp!.loseNext(seq);
      await sendMediaRange(sender, 0, 510);
      srtp!.received.length = 0;
    }
    const burst = Array.from({ length: 10 }, (_, i) => 100 + i);

    // Act: 400 パケット後に届いた NACK を両方の sender へ渡す
    nack(long.sender, burst);
    nack(short.sender, burst);
    await setTimeout(0);

    // Assert: 長い履歴ではバーストすべてが RTX で復号でき、既定の履歴では復旧しない
    expect(long.srtp!.failures).toEqual([]);
    expect(
      long.srtp!.received.map(
        (p) => unwrapRtx(p, 96, long.sender.ssrc).header.sequenceNumber,
      ),
    ).toEqual(burst);
    expect(short.srtp!.received).toEqual([]);
  });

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

  test("同じ seq の繰り返し NACK・1 つの NACK 内の重複は既定では毎回再送する", async () => {
    // Arrange
    const { sender, sendRtp } = arrange({
      rtx: true,
      retransmissionHistory: { maxPackets: 512 },
    });
    await sendMediaRange(sender, 0, 10);
    sendRtp.mockClear();

    // Act: 重複を含む NACK を 2 回送る
    nack(sender, [3, 3]);
    nack(sender, [3]);
    await setTimeout(0);

    // Assert: 3 回とも RTX で再送され、RTX seq は連番
    expect(retransmittedSeqs(sender, sendRtp.mock.calls)).toEqual([3, 3, 3]);
    const rtxSeqs = sendRtp.mock.calls.map(([, h]) => h.sequenceNumber);
    expect(rtxSeqs[1]).toBe((rtxSeqs[0] + 1) & 0xffff);
    expect(rtxSeqs[2]).toBe((rtxSeqs[1] + 1) & 0xffff);
  });

  test("minRetransmitIntervalMs 指定時は間隔内の再要求を送らない", async () => {
    // Arrange
    const clock = mockMonotonicClock(1000);
    const { sender, sendRtp } = arrange({
      rtx: true,
      retransmissionHistory: { maxPackets: 512, minRetransmitIntervalMs: 100 },
    });
    await sendMediaRange(sender, 0, 10);
    sendRtp.mockClear();

    // Act: 同じ seq を即座に 2 回、100 ms 後に 1 回 NACK する
    nack(sender, [3, 3]);
    await setTimeout(0);
    clock.advance(100);
    nack(sender, [3]);
    await setTimeout(0);

    // Assert: 間隔内の重複 (書き込み前の保留中を含む) だけが抑制される
    expect(retransmittedSeqs(sender, sendRtp.mock.calls)).toEqual([3, 3]);
    expect(sender.getRetransmissionHistoryStats().suppressed).toBe(1);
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

  test("ソース切替・stop で履歴を捨て、切替前の seq を再送しない", async () => {
    // Arrange: 長い履歴の sender で 50 個送ってからソースを切り替える
    const { sender, sendRtp } = arrange({
      retransmissionHistory: { durationMs: 2000 },
    });
    await sendMediaRange(sender, 0, 50);
    sender.replaceRTP({ sequenceNumber: 1000, timestamp: 0 });
    await sendMediaRange(sender, 1000, 1);
    sendRtp.mockClear();

    // Act: 切替前の seq 10 と切替後の seq 50 (wire) を NACK する
    nack(sender, [10, 50]);
    await setTimeout(0);

    // Assert: 切替後の 1 個だけが再送される
    expect(retransmittedSeqs(sender, sendRtp.mock.calls)).toEqual([50]);

    // Act: stop する
    sender.stop();

    // Assert: 履歴は空になる
    expect(sender.getRetransmissionHistoryStats()).toMatchObject({
      packets: 0,
      bytes: 0,
    });
  });

  test("RED: 再送は実際に送った RED payload / PT で、RTX あり・なしの両方で復元できる", async () => {
    // Arrange: RED (PT 98, 主 codec VP8 PT 96) を送信 codec にした sender
    const codecs = [
      new RTCRtpCodecParameters({
        mimeType: "video/red",
        clockRate: 90000,
        payloadType: 98,
        parameters: "96/96",
      }),
      new RTCRtpCodecParameters({
        mimeType: "video/VP8",
        clockRate: 90000,
        payloadType: 96,
      }),
      new RTCRtpCodecParameters({
        mimeType: "video/rtx",
        clockRate: 90000,
        payloadType: 97,
        parameters: "apt=96",
      }),
    ];
    for (const rtx of [false, true]) {
      const { sender, sentPackets } = await prepareConnectedSender(undefined, {
        codecs: rtx ? codecs : codecs.slice(0, 2),
        retransmissionHistory: { maxPackets: 64 },
      });
      started.push(sender);
      await sendMediaRange(sender, 0, 3, 50);
      const original = sentPackets[1];
      sentPackets.length = 0;

      // Act: 2 番目のパケットを NACK する
      nack(sender, [original.header.sequenceNumber]);
      await vi.waitFor(() => expect(sentPackets).toHaveLength(1));

      // Assert: 再送の payload は元の wire payload (RED 化後) と同じで、
      // 履歴が RED 化前の payload を持つことはない
      const resent = sentPackets[0];
      // RTX は主 codec (apt=96) に結び付くので RED 化前の payload、非 RTX は RED payload のまま
      const restored = rtx
        ? unwrapRtx(
            new RtpPacket(resent.header, resent.payload),
            96,
            sender.ssrc,
          )
        : new RtpPacket(resent.header, resent.payload);
      const expectedPayload = rtx
        ? Buffer.alloc(50, original.header.sequenceNumber & 0xff)
        : original.payload;
      expect(restored.payload.equals(expectedPayload)).toBe(true);
      if (!rtx) {
        expect(restored.header.payloadType).toBe(original.header.payloadType);
      }
      expect(restored.header.sequenceNumber).toBe(
        original.header.sequenceNumber,
      );
      if (!rtx) expect(restored.payload.length).toBeGreaterThan(50);
      // Assert: RTX の場合は RTX SSRC / PT で送られている
      if (rtx) expect(resent.header.payloadType).toBe(97);
    }
  });

  const sameCodec = (a: RTCRtpCodecParameters, b: RTCRtpCodecParameters) =>
    a.mimeType.toLowerCase() === b.mimeType.toLowerCase() &&
    a.clockRate === b.clockRate &&
    (a.channels ?? 0) === (b.channels ?? 0) &&
    (a.parameters ?? "") === (b.parameters ?? "");
  const renegotiationMatrix = [false, true].flatMap((rtx) =>
    renegotiationCases(rtx).cases.map((c) => ({ rtx, ...c })),
  );

  test.each(renegotiationMatrix)(
    "codec 再交渉 (RTX=$rtx, $name): 再送は今の交渉で元と同じ codec・payload に復元でき、意味が変わる交渉では旧 seq を送らない",
    async ({ rtx, codecs, keeps }) => {
      // Arrange: VP8 PT 96 (RTX ありなら RTX 97 apt=96) で 3 個送り、再交渉する
      const { base } = renegotiationCases(rtx);
      const { sender, sentPackets } = await prepareConnectedSender(undefined, {
        codecs: base,
        twcc: false,
        retransmissionHistory: { maxPackets: 64 },
      });
      started.push(sender);
      await sendMediaRange(sender, 0, 3, 50);
      const original = sentPackets[1];
      sender.prepareSend({
        codecs,
        headerExtensions: [],
        muxId: "0",
        rtcp: { cname: "test", mux: true },
      });
      sentPackets.length = 0;

      // Act: 再交渉前に送った seq を NACK する
      nack(sender, [original.header.sequenceNumber]);
      await setTimeout(20);

      // Assert: 送られた再送はどれも、今の交渉の PT / apt で元の VP8 と同じ codec・seq・payload に復元できる
      for (const resent of sentPackets) {
        const decoded = decodeRetransmission(sender, codecs, resent);
        expect(decoded).toBeDefined();
        expect(sameCodec(decoded!.codec, base[0])).toBe(true);
        expect(decoded!.seq).toBe(original.header.sequenceNumber);
        expect(decoded!.payload.equals(original.payload)).toBe(true);
      }
      // Assert: PT の意味が同じ交渉なら再送し、変わる交渉なら履歴ごと捨てて送らない
      expect(sentPackets).toHaveLength(keeps ? 1 : 0);
      if (!keeps) {
        expect(sender.getRetransmissionHistoryStats().packets).toBe(0);
      }
    },
  );

  test.each([
    { name: "同じ ID", twccId: 3, keeps: true },
    { name: "ID を付け替え", twccId: 5, keeps: false },
  ])(
    "ヘッダー拡張の再交渉 ($name): 拡張 ID の意味が変わる交渉では旧 seq を送らない",
    async ({ twccId, keeps }) => {
      // Arrange: VP8 + RTX + TWCC (id 3) で 3 個送り、TWCC の ID だけ変えうる再交渉をする
      const { sender, sentPackets } = await prepareConnectedSender(undefined, {
        retransmissionHistory: { maxPackets: 64 },
      });
      started.push(sender);
      await sendMediaRange(sender, 0, 3, 50);
      const original = sentPackets[1];
      sender.prepareSend({
        codecs: renegotiationCases(true).base,
        headerExtensions: [
          new RTCRtpHeaderExtensionParameters({
            id: twccId,
            uri: RTP_EXTENSION_URI.transportWideCC,
          }),
        ],
        muxId: "0",
        rtcp: { cname: "test", mux: true },
      });
      sentPackets.length = 0;

      // Act: 再交渉前に送った seq を NACK する
      nack(sender, [original.header.sequenceNumber]);
      await setTimeout(20);

      // Assert: 拡張 ID が同じなら再送し、付け替えたら履歴ごと捨てて送らない
      expect(sentPackets).toHaveLength(keeps ? 1 : 0);
    },
  );

  test("codec 再交渉: pacing で待つ再送は捨てられ、待っていたメディアは新しい履歴に入らない", async () => {
    // Arrange: 速い pacing で 10 個送り、その後 pacing を絞る
    const gcc = new GccBandwidthEstimator(100_000);
    const { sender, sentPackets } = await prepareConnectedSender(gcc, {
      rtx: true,
      retransmissionHistory: { maxPackets: 64 },
    });
    started.push(sender);
    settleGccProbe(gcc, { pacingBps: 50_000_000 });
    await sendMediaRange(sender, 0, 10, 1000);
    settleGccProbe(gcc, { pacingBps: 8_000 });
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

  test("RED: byte 計上は RED payload と RED 化前の payload の両方を含む", async () => {
    // Arrange: RED (PT 98, 主 codec VP8 PT 96) の sender
    const { sender, sentPackets } = await prepareConnectedSender(undefined, {
      codecs: [
        new RTCRtpCodecParameters({
          mimeType: "video/red",
          clockRate: 90000,
          payloadType: 98,
          parameters: "96/96",
        }),
        new RTCRtpCodecParameters({
          mimeType: "video/VP8",
          clockRate: 90000,
          payloadType: 96,
        }),
      ],
      retransmissionHistory: { maxPackets: 64 },
    });
    started.push(sender);

    // Act: 50 byte の payload を 1 個送る
    await sendMediaRange(sender, 0, 1, 50);

    // Assert: 履歴の byte は wire の RED パケット + 保持している主 payload 50 byte
    expect(sentPackets).toHaveLength(1);
    expect(sender.getRetransmissionHistoryStats().bytes).toBe(
      sentPackets[0].size + 50,
    );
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

  test("replaceTrack(null) で履歴を捨て、切り離し後の NACK で旧ソースの seq を再送しない", async () => {
    // Arrange: 長い履歴の sender で 20 個送る
    const { sender, sendRtp } = arrange({
      retransmissionHistory: { durationMs: 2000 },
    });
    await sendMediaRange(sender, 0, 20);
    sendRtp.mockClear();

    // Act: トラックを切り離してから旧 seq を NACK する
    await sender.replaceTrack(null);
    nack(sender, [3, 10]);
    await setTimeout(10);

    // Assert: 何も再送されず、履歴は空
    expect(sendRtp).not.toHaveBeenCalled();
    expect(sender.getRetransmissionHistoryStats().packets).toBe(0);
  });

  test("padding-only の seq は履歴に入らず、NACK されても再送しない", async () => {
    // Arrange: media / padding-only / media を送る
    const { sender, sendRtp } = arrange({
      retransmissionHistory: { maxPackets: 512 },
    });
    await sendMediaRange(sender, 0, 1);
    const padding = historyPacket(1, 12);
    padding.payload = Buffer.alloc(0);
    padding.header.padding = true;
    padding.header.paddingSize = 200;
    await sender.sendRtp(padding);
    await sendMediaRange(sender, 2, 1);
    sendRtp.mockClear();

    // Act
    nack(sender, [0, 1, 2]);
    await setTimeout(0);

    // Assert: media の 0 と 2 だけが再送される
    expect(retransmittedSeqs(sender, sendRtp.mock.calls)).toEqual([0, 2]);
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

    // Act: seq 10 を 2 回 NACK する
    nack(sender, [10]);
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
