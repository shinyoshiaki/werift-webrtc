import { describe, expect, type Mock, test, vi } from "vitest";
import { PacketStatus, TwccFeedbackAdapter } from "../../src";
import {
  acquireTransportReceiverTWCC,
  ReceiverTWCC,
} from "../../src/media/receiver/receiverTwcc";
import { decodeTwccFeedback, twccSentInfo } from "./twccTestUtils";

// 欠番の未受信報告・feedback 境界をまたぐ報告・16-bit wrap は tests/pbt/receiver の性質テストで確かめる。
describe("ReceiverTWCC", () => {
  /** 送った feedback をすべて wire 形式から読み戻す */
  const sentFeedbacks = (dtls: { sendRtcp: Mock }) =>
    dtls.sendRtcp.mock.calls.flatMap(([packets]) =>
      (packets as { serialize(): Buffer }[]).map(decodeTwccFeedback),
    );

  function makeReceiver() {
    const dtls = {
      sendRtcp: vi.fn(async (_packets: unknown[]) => {}),
    };
    const rx = new ReceiverTWCC(dtls as any, 1, 2);
    // Unit tests drive sendTWCC explicitly; stop periodic loop races.
    rx.twccRunning = false;
    return { rx, dtls };
  }

  test("constructor で twccRunning=true（100ms 周期が起動する）", () => {
    const dtls = { sendRtcp: vi.fn(async () => {}) };
    const rx = new ReceiverTWCC(dtls as any, 1, 2);
    expect(rx.twccRunning).toBe(true);
    rx.twccRunning = false;
  });

  test("重複を除く 11 個ごとに報告し、途中の送信で件数をリセットする", () => {
    // Arrange
    const { rx, dtls } = makeReceiver();

    // Act: 途中で周期送信し、折り返しをまたいで重複を含む 10 個を受信する
    rx.handleTWCC(65530);
    (rx as any).sendTWCC();
    for (const tsn of [65531, 65532, 65533, 65534, 0, 65535, 0, 1, 2, 3, 4]) {
      rx.handleTWCC(tsn);
    }

    // Assert: 重複では送信しない
    expect(dtls.sendRtcp).toHaveBeenCalledTimes(1);

    // Act: 11 個目と次の報告区間の先頭を受信する
    rx.handleTWCC(5);
    rx.handleTWCC(6);

    // Assert: 5 までを報告し、6 は次の区間に残る
    expect(dtls.sendRtcp).toHaveBeenCalledTimes(2);
    expect(rx.nextReportTsn).toBe(6);
  });

  test("未受信と報告した番号の遅着だけを訂正し、次の報告位置を維持する", () => {
    // Arrange
    const { rx, dtls } = makeReceiver();

    // Act 1: 100, 102（101 missing）
    rx.handleTWCC(100);
    rx.handleTWCC(102);
    (rx as any).sendTWCC();
    expect(dtls.sendRtcp).toHaveBeenCalledTimes(1);
    // Assert: 101 は最初の報告では未受信
    expect(reports(dtls)[0]).toEqual([
      [100, true],
      [101, false],
      [102, true],
    ]);
    expect(rx.nextReportTsn).toBe(103);

    // Act 2: 101 が遅れて到着（報告済み区間）、続いて 103 が到着
    rx.handleTWCC(101);
    (rx as any).sendTWCC();
    rx.handleTWCC(103);
    (rx as any).sendTWCC();

    // Assert: 101 の訂正後も次の通常の報告は 103 から始まる
    expect(dtls.sendRtcp).toHaveBeenCalledTimes(3);
    expect(reports(dtls).slice(1)).toEqual([[[101, true]], [[103, true]]]);
    expect(rx.nextReportTsn).toBe(104);
  });

  const reports = (dtls: { sendRtcp: Mock }) =>
    sentFeedbacks(dtls).map((f) =>
      f.packetResults.map((r) => [r.sequenceNumber, r.received]),
    );

  test("周回をまたぐ遅着を一度だけ訂正し、既受信の番号を欠番に戻さない", () => {
    // Arrange: 65534, 65535, 1 が未受信
    const { rx, dtls } = makeReceiver();
    for (const tsn of [65533, 0, 2]) rx.handleTWCC(tsn);
    (rx as any).sendTWCC();

    // Act: 遅着と重複を新しい到着と一緒に処理する
    for (const tsn of [1, 0, 65535, 65534, 4]) rx.handleTWCC(tsn);
    (rx as any).sendTWCC();
    for (const tsn of [65534, 1, 2]) rx.handleTWCC(tsn);
    (rx as any).sendTWCC();

    // Assert: 連続する訂正をまとめ、通常の報告では 3 の欠番を保持する
    expect(reports(dtls).slice(1)).toEqual([
      [
        [65534, true],
        [65535, true],
      ],
      [[1, true]],
      [
        [3, false],
        [4, true],
      ],
    ]);
    expect(rx.nextReportTsn).toBe(5);
  });

  test("訂正窓の外の遅着と報告開始前の番号は無視する", () => {
    // Arrange: 101 と 102 の欠番を報告し、357 まで進める
    const { rx, dtls } = makeReceiver();
    for (const tsn of [100, 103]) rx.handleTWCC(tsn);
    (rx as any).sendTWCC();
    rx.handleTWCC(357);
    (rx as any).sendTWCC();

    // Act: 直近 256 番号の境界をまたいで遅着させる
    for (const tsn of [99, 101, 102]) rx.handleTWCC(tsn);
    (rx as any).sendTWCC();

    // Assert: 窓に残る 102 のみを訂正する
    expect(reports(dtls).slice(2)).toEqual([[[102, true]]]);
    expect(rx.nextReportTsn).toBe(358);
  });

  test("鍵が入れ替わったら、前の鍵で未受信と報告した番号を訂正しない", () => {
    // Arrange: 101 を未受信と報告したあと、鍵が入れ替わる
    const { rx, dtls } = makeReceiver();
    const transport = dtls as { srtp?: object } & typeof dtls;
    transport.srtp = {};
    for (const tsn of [100, 102]) rx.handleTWCC(tsn);
    (rx as any).sendTWCC();
    transport.srtp = {};

    // Act: 新しい相手の 103 を報告し、続けて 101 が届く
    rx.handleTWCC(103);
    (rx as any).sendTWCC();
    rx.handleTWCC(101);
    (rx as any).sendTWCC();

    // Assert: 新しい鍵で報告するのは 103 だけになる
    expect(reports(dtls).slice(1)).toEqual([[[103, true]]]);
  });

  test("連続する遅着の間が 8.19 秒を超えたら、訂正も基準時刻ごとに分ける", () => {
    // Arrange: 101 と 102 を未受信と報告する
    const { rx, dtls } = makeReceiver();
    for (const tsn of [100, 103]) rx.handleTWCC(tsn);
    (rx as any).sendTWCC();

    // Act: 101 と 102 が 20 秒離れて届き、103 の次も届く
    for (const [tsn, ms] of [
      [101, 960],
      [102, 20_960],
      [104, 20_970],
    ]) {
      rx.extensionInfo[tsn] = { tsn, timestamp: BigInt(ms * 1000) };
    }
    (rx as any).sendTWCC();

    // Assert: 時刻を保った 2 つの訂正と、104 から始まる通常の報告になる
    expect(
      sentFeedbacks(dtls)
        .slice(1)
        .map((f) =>
          f.packetResults.map((r) => [r.sequenceNumber, r.receivedAtMs]),
        ),
    ).toEqual([[[101, 960]], [[102, 20_960]], [[104, 20_970]]]);
    expect(rx.nextReportTsn).toBe(105);
  });

  test("RunLength は 13bit 上限(8191)を超える run を分割する", () => {
    // Arrange: frontier=0, receive only TSN 9000 → ~9000 not-received
    const { rx, dtls } = makeReceiver();
    rx.nextReportTsn = 0;
    rx.handleTWCC(9000);
    // handleTWCC は auto-send しない（1 packet）
    (rx as any).sendTWCC();

    expect(dtls.sendRtcp).toHaveBeenCalled();
    // Round-trip must succeed (13-bit field not overflowed)
    const [twcc] = sentFeedbacks(dtls);
    expect(twcc.baseSequenceNumber).toBe(0);
    expect(twcc.packetStatusCount).toBe(9001);
    // multiple run-length chunks for the not-received prefix
    const notRecvChunks = twcc.packetChunks.filter(
      (c: any) =>
        c.packetStatus === PacketStatus.TypeTCCPacketNotReceived &&
        typeof c.runLength === "number",
    );
    expect(notRecvChunks.length).toBeGreaterThan(1);
    for (const c of notRecvChunks as any[]) {
      expect(c.runLength).toBeLessThanOrEqual(8191);
    }
    // sum of not-received runs + received tail ≈ status count
    const sumNot = notRecvChunks.reduce(
      (s: number, c: any) => s + c.runLength,
      0,
    );
    expect(sumNot).toBe(9000);
  });

  test("最大長（32767 件）の報告のあとも開始番号が進み、続く packet を報告する", () => {
    // Arrange: TSN 0 を報告済み（開始番号 1）
    const { rx, dtls } = makeReceiver();
    rx.handleTWCC(0);
    (rx as any).sendTWCC();
    const reportOf = (call: number) => sentFeedbacks(dtls)[call];

    // Act 1: 32767 を受信して最大長の報告を送る
    rx.handleTWCC(32767);
    (rx as any).sendTWCC();

    // Assert: 1..32767 の 32767 件を報告し、開始番号は 32768 に進む
    expect(reportOf(1).baseSequenceNumber).toBe(1);
    expect(reportOf(1).packetStatusCount).toBe(32767);
    expect(rx.nextReportTsn).toBe(32768);

    // Act 2: 続く 32768, 32769 を受信する
    rx.handleTWCC(32768);
    rx.handleTWCC(32769);
    (rx as any).sendTWCC();

    // Assert: 破棄されず、受信として報告される
    expect(dtls.sendRtcp).toHaveBeenCalledTimes(3);
    expect(
      reportOf(2).packetResults.map((r) => [r.sequenceNumber, r.received]),
    ).toEqual([
      [32768, true],
      [32769, true],
    ]);
  });

  test("報告窓に収まらない長い欠落のあとも、開始番号が受信 packet へ進み報告が再開する", () => {
    // Arrange: TSN 0 を報告済み（開始番号 1）
    const { rx, dtls } = makeReceiver();
    rx.handleTWCC(0);
    (rx as any).sendTWCC();

    // Act: 32767 件の欠落（1..32767）のあと 32768, 32769 を受信し、続けて 32770 も受信する
    rx.handleTWCC(32768);
    rx.handleTWCC(32769);
    (rx as any).sendTWCC();
    rx.handleTWCC(32770);
    (rx as any).sendTWCC();

    // Assert: 欠落は 1 つの報告窓（最大 32767 件）を埋めるので飛ばし、受信 packet から報告する
    const reports = sentFeedbacks(dtls).map((f) =>
      f.packetResults.map((r) => [r.sequenceNumber, r.received]),
    );
    expect(reports.slice(1)).toEqual([
      [
        [32768, true],
        [32769, true],
      ],
      [[32770, true]],
    ]);
    expect(rx.nextReportTsn).toBe(32771);
  });

  test("reference_time は 64ms 量子化値で、first delta はその再構成時刻から測る", () => {
    // Arrange: inject known timestamps via extensionInfo
    const { rx, dtls } = makeReceiver();
    // 1000ms → 15 * 64ms = 960ms truncated reference
    // Use microTime-like values: 1_000_000 us = 1000ms
    const t0 = 1_000_000n; // 1000 ms
    const t1 = 1_005_000n; // 1005 ms
    rx.extensionInfo[10] = { tsn: 10, timestamp: t0 };
    rx.extensionInfo[11] = { tsn: 11, timestamp: t1 };
    (rx as any).sendTWCC();

    const [twcc] = sentFeedbacks(dtls);

    // Assert: referenceTime units = floor(1000/64) = 15
    expect(twcc.referenceTime).toBe(15);
    // first delta ≈ (1000ms - 15*64ms) = 40ms = 40000us, quantized to 250us steps
    // parseDelta stores delta/250 for small delta
    expect(twcc.recvDeltas.length).toBe(2);
    // Restored receivedAtMs for first packet = 15*64 + firstDeltaMs
    const results = twcc.packetResults;
    expect(results[0].received).toBe(true);
    // 15*64 = 960ms base; first arrival ~1000ms → ~40ms delta
    expect(results[0].receivedAtMs).toBeGreaterThanOrEqual(960);
    expect(results[0].receivedAtMs).toBeLessThan(1010);
  });

  test("250µs 未満の間隔と逆順到着でも受信時刻の丸め誤差が累積しない", () => {
    // Arrange: 64ms 境界からの経過時間。末尾の 2 パケットは逆順で到着する。
    const { rx, dtls } = makeReceiver();
    const arrivals = [
      0, 249, 498, 747, 996, 1245, 1494, 1743, 1992, 2241, 2490, 2600, 2710,
      610, 125,
    ];
    for (const [tsn, us] of arrivals.entries()) {
      rx.extensionInfo[tsn] = { tsn, timestamp: 960_000n + BigInt(us) };
    }

    // Act: 送信した RTCP を復号し、受信側と同じ手順で時刻を復元する。
    (rx as any).sendTWCC();
    const [feedback] = sentFeedbacks(dtls);

    // Assert: 各パケットの誤差は量子化幅の半分以内に収まる。
    expect(feedback.recvDeltas).toHaveLength(arrivals.length);
    let reconstructed = feedback.referenceTime * 64_000;
    for (const [index, delta] of feedback.recvDeltas.entries()) {
      reconstructed += delta.delta;
      expect(
        Math.abs(reconstructed - (960_000 + arrivals[index])),
      ).toBeLessThanOrEqual(125);
    }
  });

  test("8.19 秒を超えて空いた packet は、新しい基準時刻の feedback に分けて報告する", () => {
    // Arrange: 1 回の送信の中で 20 秒止まり、その後 5 ms 間隔で届く
    const { rx, dtls } = makeReceiver();
    const arrivalsMs = [0, 20_000, 20_005, 20_010];
    for (const [tsn, ms] of arrivalsMs.entries()) {
      rx.extensionInfo[tsn] = { tsn, timestamp: BigInt((960 + ms) * 1000) };
    }

    // Act: feedback を送る
    (rx as any).sendTWCC();

    // Assert: 2 つの feedback になり、どの packet の時刻も実際の受信時刻と一致する
    const feedbacks = sentFeedbacks(dtls);
    expect(
      feedbacks.map((f) =>
        f.packetResults.map((r) => [r.sequenceNumber, r.receivedAtMs - 960]),
      ),
    ).toEqual([
      [[0, 0]],
      [
        [1, 20_000],
        [2, 20_005],
        [3, 20_010],
      ],
    ]);
    expect(feedbacks.map((f) => f.fbPktCount)).toEqual([0, 1]);
  });

  test("送信前に番号が一周しても、同じ 16 bit の番号の packet を両方報告する", () => {
    // Arrange
    const { rx, dtls } = makeReceiver();

    // Act: 半周ずつ 2 回進み、番号 100 が 2 回届く
    for (const tsn of [100, 100 + 0x8000, 100]) rx.handleTWCC(tsn);
    (rx as any).sendTWCC();

    // Assert: 3 個とも受信として報告する
    const received = sentFeedbacks(dtls).flatMap((f) =>
      f.packetResults.filter((r) => r.received).map((r) => r.sequenceNumber),
    );
    expect(received).toEqual([100, 100 + 0x8000, 100]);
  });

  // 30005 は、30002 から 30004 を飛ばして番号を続ける相手
  test.each([3, 60000, 30005])(
    "SRTP の鍵が入れ替わったら、どの番号 (%i) からの再開でも報告を続ける",
    (restart) => {
      // Arrange: 鍵を入れ替える前に 30000, 30001 を受信する
      const { rx, dtls } = makeReceiver();
      const transport = dtls as { srtp?: object } & typeof dtls;
      transport.srtp = {};
      rx.handleTWCC(30000);
      rx.handleTWCC(30001);

      // Act: 相手が DTLS を張り直し、別の番号から続ける
      transport.srtp = {};
      rx.handleTWCC(restart);
      rx.handleTWCC(restart + 1);
      (rx as any).sendTWCC();

      // Assert: 前の分は新しい鍵では報告せず、再開後は欠落なしで報告する
      expect(
        sentFeedbacks(dtls).map((f) =>
          f.packetResults.map((r) => [r.sequenceNumber, r.received]),
        ),
      ).toEqual([
        [
          [restart, true],
          [restart + 1, true],
        ],
      ]);
    },
  );

  test.each(["次の RTP が届いてから", "RTP より先に周期送信で"])(
    "SRTP の鍵が入れ替わったら、前の鍵で受けた番号を新しい相手の送信履歴に対応させない (%s)",
    (timing) => {
      // Arrange: 100 と 101 の報告を保留したまま鍵が入れ替わり、新しい相手も 100 と 101 を送った
      const { rx, dtls } = makeReceiver();
      const transport = dtls as { srtp?: object } & typeof dtls;
      transport.srtp = {};
      rx.handleTWCC(100);
      rx.handleTWCC(101);
      transport.srtp = {};
      const peer = new TwccFeedbackAdapter(60_000);
      peer.onSent(twccSentInfo(100, 1200, 0));
      peer.onSent(twccSentInfo(101, 1200, 10));

      // Act: 新しい相手の 101 だけが届く。周期送信が先に走ることもある
      if (timing.includes("周期")) (rx as any).sendTWCC();
      rx.handleTWCC(101);
      (rx as any).sendTWCC();
      const matched = sentFeedbacks(dtls).flatMap((f) =>
        peer.onFeedback(f, 20),
      );

      // Assert: 101 だけが受信済みになり、100 は履歴に残る
      expect(matched.map((m) => [m.extSeq, m.received])).toEqual([[101, true]]);
      expect(peer.size).toBe(1);
    },
  );

  test("同一 DTLS の interleaved TSN は PacketNotReceived にしない", async () => {
    // Arrange: BUNDLE audio/video が TSN を交互に使う
    const dtls = {
      sendRtcp: vi.fn(async (_packets: unknown[]) => {}),
    };
    const audio = acquireTransportReceiverTWCC(dtls as any, 1, 100);
    const video = acquireTransportReceiverTWCC(dtls as any, 2, 200);
    audio.twccRunning = false;

    // Act: audio=100,102 / video=101 — 受信側は transport 全体を見る
    audio.handleTWCC(100);
    video.handleTWCC(101);
    audio.handleTWCC(102);
    (audio as any).sendTWCC();

    // Assert: 共有インスタンス。101 は video のパケットであり loss ではない
    expect(audio).toBe(video);
    expect(dtls.sendRtcp).toHaveBeenCalledTimes(1);
    const [twcc] = sentFeedbacks(dtls);
    expect(
      twcc.packetResults.map((r) => [r.sequenceNumber, r.received]),
    ).toEqual([
      [100, true],
      [101, true],
      [102, true],
    ]);
  });
});
