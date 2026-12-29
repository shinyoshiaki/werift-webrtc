import { describe, expect, test, vi } from "vitest";
import { uint16Add } from "../../../common/src";
import { RtcpReceiverInfo, RtpHeader, RtpPacket } from "../../src";
import { StreamStatistics } from "../../src/media/receiver/statistics";

describe("packages/webrtc/src/media/statics.ts", () => {
  test("no loss", () => {
    const counter = new StreamStatistics(8000);
    const packets = createRtpPackets(20, 0);
    packets.slice(0, 10).forEach((p) => counter.add(p));

    expect(counter.max_seq).toBe(9);
    expect(counter.packets_received).toBe(10);
    expect(counter.packets_lost).toBe(0);
    expect(counter.fraction_lost).toBe(0);

    packets.slice(10, 20).forEach((p) => counter.add(p));

    expect(counter.max_seq).toBe(19);
    expect(counter.packets_received).toBe(20);
    expect(counter.packets_lost).toBe(0);
    expect(counter.fraction_lost).toBe(0);
  });

  test("test_no_loss_cycle", () => {
    const counter = new StreamStatistics(8000);
    const packets = createRtpPackets(10, 65530);
    packets.forEach((p) => counter.add(p));

    expect(counter.max_seq).toBe(3);
    expect(counter.packets_received).toBe(10);
    expect(counter.packets_lost).toBe(0);
    expect(counter.fraction_lost).toBe(0);
  });

  test("test_with_loss", () => {
    const counter = new StreamStatistics(8000);
    const packets = createRtpPackets(20, 0);
    packets.splice(1, 1);

    packets.slice(0, 9).forEach((p) => counter.add(p));

    expect(counter.max_seq).toBe(9);
    expect(counter.packets_received).toBe(9);
    expect(counter.packets_lost).toBe(1);
    expect(counter.fraction_lost).toBe(25);

    packets.slice(9).forEach((p) => counter.add(p));
    expect(counter.max_seq).toBe(19);
    expect(counter.packets_received).toBe(19);
    expect(counter.packets_lost).toBe(1);
    expect(counter.fraction_lost).toBe(0);
  });

  test("test_no_jitter", () => {
    const counter = new StreamStatistics(8000);
    const packets = createRtpPackets(3, 0);

    counter.add(packets[0], 1531562330.0);
    expect(counter.jitter_q4).toBe(0);
    expect(counter.jitter).toBe(0);

    counter.add(packets[1], 1531562330.02);
    expect(counter.jitter_q4).toBe(0);
    expect(counter.jitter).toBe(0);

    counter.add(packets[2], 1531562330.04);
    expect(counter.jitter_q4).toBe(0);
    expect(counter.jitter).toBe(0);
  });

  test.each([0.01, 0.03])(
    "jitter across RTP timestamp wrap at %s s",
    (interval) => {
      // Arrange: 8 kHz で 20 ms ごとに送信し、2 個目で時刻が一周する
      const counter = new StreamStatistics(8000);
      const packets = createRtpPackets(3);
      for (const packet of packets) {
        packet.header.timestamp = (packet.header.timestamp - 160) >>> 0;
      }

      // Act: 2 個目だけ 10 ms 早い、または遅い間隔で受信する
      counter.add(packets[0], 0);
      counter.add(packets[1], interval);

      // Assert: 折り返しをまたいでも到着間隔の差は 80 tick
      expect(counter.jitter).toBe(5);
      expect(counter.jitter_q4).toBe(80);

      // Act: 次は通常の間隔で受信する
      counter.add(packets[2], interval + 0.02);

      // Assert: 通常の減衰を続ける
      expect(counter.jitter_q4).toBe(75);
    },
  );

  // 90 kHz の 2^31 tick は約 6.6 時間、2^32 tick (timestamp の一周) は約 13.3 時間
  test.each([6, 6.7, 8, 12, 14, 21, 27])(
    "jitter stays valid after %s hours without packets",
    (hours) => {
      // Arrange: 90 kHz で 1 個送った後に長く止め、20 ms 間隔で再開する
      const clockRate = 90000;
      const idle = hours * 3600;
      const counter = new StreamStatistics(clockRate);
      const packets = createRtpPackets(91);
      packets.forEach((packet, i) => {
        packet.header.timestamp =
          i === 0
            ? 0
            : Math.round((idle + (i - 1) * 0.02) * clockRate) % 2 ** 32;
      });

      // Act: 再開後の 1 個目を RTP クロックより 10 ms 早く受信する
      counter.add(packets[0], 0);
      counter.add(packets[1], idle - 0.01);

      // Assert: 到着間隔の差は約 900 tick (900 / 16 = 56)
      expect(counter.jitter).toBe(56);

      // Act: 以後は揺らぎなしで受信する
      const jitters = packets.slice(2).map((packet, i) => {
        counter.add(packet, idle - 0.01 + (i + 1) * 0.02);
        return counter.jitter;
      });

      // Assert: jitter は負にならず、Receiver Report に直列化できる
      for (const jitter of jitters) {
        expect(jitter).toBeGreaterThanOrEqual(0);
        expect(jitter).toBeLessThanOrEqual(56);
        const report = new RtcpReceiverInfo({
          ssrc: 1234,
          fractionLost: 0,
          packetsLost: 0,
          highestSequence: 0,
          jitter,
          lsr: 0,
          dlsr: 0,
        });
        expect(report.serialize().readUInt32BE(12)).toBe(jitter);
      }
    },
  );

  test("jitter stays positive when the transit difference is 2^31 ticks", () => {
    // Arrange: 停止中に送信側の時計が 1 tick しか進まず、timestamp が一周する
    const clockRate = 90000;
    const counter = new StreamStatistics(clockRate);
    const packets = createRtpPackets(2);
    packets[0].header.timestamp = 0xffffffff;
    packets[1].header.timestamp = 0;

    // Act: 2^31 + 1 tick 後に次のパケットを受信する
    counter.add(packets[0], 0);
    counter.add(packets[1], (2 ** 31 + 1) / clockRate);

    // Assert: 符号が反転せず、Receiver Report に直列化できる
    expect(counter.jitter_q4).toBe(2 ** 31);
    expect(counter.jitter).toBe(2 ** 27);
    const report = new RtcpReceiverInfo({
      ssrc: 1234,
      fractionLost: 0,
      packetsLost: 0,
      highestSequence: 0,
      jitter: counter.jitter,
      lsr: 0,
      dlsr: 0,
    });
    expect(report.serialize().readUInt32BE(12)).toBe(2 ** 27);
  });

  test("the reception report carries the sequence number cycles", () => {
    // Arrange: 65535 をまたぐ 10 個
    const counter = new StreamStatistics(8000);

    // Act: 番号順に受信する
    createRtpPackets(10, 65530).forEach((p) => counter.add(p));

    // Assert: 上位 16 bit に一周した回数が入る
    expect(counter.takeReceptionReport().highestSequence).toBe(0x10003);

    // Act: 一周の回数が 16 bit を超える
    counter.cycles = 2 ** 32;

    // Assert: uint32 に収まる
    expect(counter.takeReceptionReport().highestSequence).toBe(3);
  });

  test("a restart far behind is a new position, not loss or jitter", () => {
    // Arrange: 20000 から 100 個を失わずに受信する (8 kHz、20 ms 間隔)
    const counter = new StreamStatistics(8000);
    createRtpPackets(100, 20000).forEach((p, i) => counter.add(p, i * 0.02));
    counter.takeReceptionReport();
    const restarted = createRtpPackets(100, 5000);
    for (const { header } of restarted) header.timestamp += 1_000_000;

    // Act: 相手が 5000 と別の timestamp から再開した 1 個目を受信する
    counter.add(restarted[0], 2);

    // Assert: 遅れて届いた 1 個と区別できないので、まだ動かない
    expect(counter.max_seq).toBe(20099);

    // Act: 続きを受信する
    restarted.slice(1).forEach((p, i) => counter.add(p, 2.02 + i * 0.02));

    // Assert: 損失も jitter も増えず、最大番号は一周分進んで後退しない
    expect(counter.takeReceptionReport()).toEqual({
      fractionLost: 0,
      packetsLost: 0,
      highestSequence: 65536 + 5099,
      jitter: 0,
    });

    // Act: 再開後の 5100 から 5109 を失う
    createRtpPackets(1, 5110).forEach((p) => counter.add(p, 4));

    // Assert: 再開後の本当の損失は数える
    expect(counter.packets_lost).toBe(10);
  });

  /** Arrange: 1000 から 1009 を受信し、最初の報告を済ませた統計 */
  const reportedAt1009 = () => {
    const counter = new StreamStatistics(8000);
    createRtpPackets(10, 1000).forEach((p) => counter.add(p));
    counter.takeReceptionReport();
    return counter;
  };
  /** Act: 番号ごとに受信し、報告を読む */
  const lossOfEachReport = (counter: StreamStatistics, seqs: number[]) =>
    seqs.map((seq) => {
      createRtpPackets(1, seq).forEach((p) => counter.add(p));
      const { fractionLost, packetsLost } = counter.takeReceptionReport();
      return [fractionLost, packetsLost];
    });

  test.each([
    {
      name: "without loss there is none in any report",
      seqs: [40000, 40001, 40002],
      losses: [
        [0, 0],
        [0, 0],
        [0, 0],
      ],
    },
    {
      name: "reordered packets are no loss",
      seqs: [40001, 40000, 40002, 40003],
      losses: [
        [0, 0],
        [0, 0],
        [0, 0],
        [0, 0],
      ],
    },
    {
      // 40002 を失い、40004 で確定する: 期待 5 個のうち 1 個
      name: "a loss among reordered packets counts once confirmed",
      seqs: [40001, 40000, 40003, 40004],
      losses: [
        [0, 0],
        [0, 0],
        [0, 0],
        [51, 1],
      ],
    },
    {
      // 40001 を失い、40003 で確定する: 期待 4 個のうち 1 個
      name: "a loss right after the first packet counts once confirmed",
      seqs: [40000, 40002, 40003, 40004],
      losses: [
        [0, 0],
        [0, 0],
        [64, 1],
        [0, 1],
      ],
    },
  ])("a report before a restart is confirmed: $name", ({ seqs, losses }) => {
    // Arrange: 再開の前に報告を済ませる
    const counter = reportedAt1009();

    // Act: 再開後の 1 個ごとに報告を読む
    const reported = lossOfEachReport(counter, seqs);

    // Assert: 期待数と受信数が同じ区間に入る
    expect(reported).toEqual(losses);
  });

  test("an unconfirmed restart does not hide a loss before it", () => {
    // Arrange: 最初の報告を済ませる
    const counter = reportedAt1009();

    // Act: 1010 を失い、1011 と再開の 1 個目を受信する
    createRtpPackets(1, 1011).forEach((p) => counter.add(p));
    const reported = lossOfEachReport(counter, [40000, 40001]);

    // Assert: 失った 1 個を、起きた区間で 1 回だけ数える
    expect(reported).toEqual([
      [128, 1],
      [0, 1],
    ]);
    // Assert: 受信数の統計には、確定前の packet もすぐに入る
    expect(counter.packets_received).toBe(13);
  });

  test("a far late packet that starts no restart counts as received", () => {
    // Arrange: 1010 から 9999 を失った後に、最初の報告を済ませる
    const counter = reportedAt1009();
    createRtpPackets(1, 10000).forEach((p) => counter.add(p));
    counter.takeReceptionReport();

    // Act: 3000 より古い 1 個が遅れて届き、元の番号が続く
    const reported = lossOfEachReport(counter, [2000, 10001]);

    // Assert: 続きが届いた時点で、損失が 1 個減る
    expect(reported).toEqual([
      [0, 8990],
      [0, 8989],
    ]);
  });

  test("new keys before a restart is confirmed keep both positions", () => {
    // Arrange: 最初の報告を済ませる
    const counter = reportedAt1009();

    // Act: 再開の 1 個目の後に鍵が入れ替わり、別の番号から続く
    const before = lossOfEachReport(counter, [40000]);
    counter.restart();
    const after = lossOfEachReport(counter, [5, 7]);

    // Assert: 鍵の前後の packet は損失にならず、6 の損失は隠れない
    expect(before).toEqual([[0, 0]]);
    expect(after).toEqual([
      [0, 0],
      [128, 1],
    ]);
  });

  test.each([5000, 20050, 30000])(
    "after restart() any sequence number (%i) is a new position",
    (seq) => {
      // Arrange: 10 個のうち 1 個を失う
      const counter = new StreamStatistics(8000);
      const before = createRtpPackets(10, 20000);
      before.splice(3, 1);
      before.forEach((p) => counter.add(p));

      // Act: SRTP の鍵が入れ替わり、任意の番号から 1 個目を受信する
      counter.restart();
      createRtpPackets(1, seq).forEach((p) => counter.add(p));

      // Assert: 前の損失 1 個だけが残る
      expect(counter.max_seq).toBe(seq);
      expect(counter.packets_lost).toBe(1);
    },
  );

  test("late consecutive retransmissions do not restart the sequence", () => {
    // Arrange: 最大番号は 5000
    const counter = new StreamStatistics(8000);
    createRtpPackets(1, 5000).forEach((p) => counter.add(p));

    // Act: 3000 個前から連続する 10 個が遅れて届く
    createRtpPackets(10, 2000).forEach((p) => counter.add(p));

    // Assert: 最大番号は戻らず、一周にも数えない
    expect(counter.takeReceptionReport().highestSequence).toBe(5000);
  });

  test("a system clock correction does not count as jitter", () => {
    // Arrange: 同じ瞬間に届いた 2 個の間に、システム時刻が 1 時間進む
    const counter = new StreamStatistics(8000);
    const packets = createRtpPackets(2);
    const date = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(5_000);

    // Act: 2 個を受信し、その間にシステム時刻だけを大きく進める
    counter.add(packets[0]);
    date.mockReturnValue(1_000_000 + 3_600_000);
    monotonic.mockReturnValue(5_020);
    counter.add(packets[1]);
    date.mockRestore();
    monotonic.mockRestore();

    // Assert: timestamp と同じ 20 ms の間隔なので jitter は 0 (丸めの 1 tick まで)
    expect(counter.jitter_q4).toBeLessThanOrEqual(1);
  });

  test("test_with_jitter", () => {
    const counter = new StreamStatistics(8000);
    const packets = createRtpPackets(3, 0);

    counter.add(packets[0], 1531562330.0);
    expect(counter.jitter_q4).toBe(0);
    expect(counter.jitter).toBe(0);

    counter.add(packets[1], 1531562330.03);
    expect(counter.jitter_q4).toBe(80);
    expect(counter.jitter).toBe(5);

    counter.add(packets[2], 1531562330.05);
    expect(counter.jitter_q4).toBe(75);
    expect(counter.jitter).toBe(4);
  });
});

function createRtpPackets(count: number, seq = 0) {
  return [...Array(count)].map(
    (_, i) =>
      new RtpPacket(
        new RtpHeader({
          payloadType: 0,
          sequenceNumber: uint16Add(seq, i),
          ssrc: 1234,
          timestamp: i * 160,
        }),
        Buffer.alloc(0),
      ),
  );
}
