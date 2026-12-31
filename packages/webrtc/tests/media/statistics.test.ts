import { describe, expect, test, vi } from "vitest";
import { uint16Add } from "../../../common/src";
import { RtcpReceiverInfo, RtpHeader, RtpPacket } from "../../src";
import {
  ProtectionProfileAes128CmHmacSha1_80,
  SRTP_REPLAY_WINDOW_SIZE,
  SrtpReplayError,
  SrtpSession,
} from "../../src/imports/rtp";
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

  /**
   * Arrange: 1 つの鍵の SRTP を通して受信し、受信側が捨てた番号を返す。
   * `lost` は送信側が先に送り、届かない番号
   */
  const srtpReceiver = (counter: StreamStatistics) => {
    const key = Buffer.alloc(16, 1);
    const salt = Buffer.alloc(14, 2);
    const options = {
      profile: ProtectionProfileAes128CmHmacSha1_80,
      keys: {
        localMasterKey: key,
        localMasterSalt: salt,
        remoteMasterKey: key,
        remoteMasterSalt: salt,
      },
    } as const;
    const sender = new SrtpSession(options);
    const receiver = new SrtpSession(options);
    return (packets: RtpPacket[], firstAt = 0, lost: number[] = []) => {
      for (const seq of lost) {
        const [{ payload, header }] = createRtpPackets(1, seq);
        sender.encrypt(payload, header);
      }
      return packets.flatMap(({ payload, header }, i) => {
        const wire = sender.encrypt(payload, header);
        try {
          counter.add(receiver.decryptPacket(wire), firstAt + i * 0.02);
          return [];
        } catch (error) {
          if (!(error instanceof SrtpReplayError)) throw error;
          return [header.sequenceNumber];
        }
      });
    };
  };

  test("a jump of more than half the numbers with the same keys is a new position, not loss or jitter", () => {
    // Arrange: 1000 から 100 個を失わずに受信する (8 kHz、20 ms 間隔)
    const counter = new StreamStatistics(8000);
    const receive = srtpReceiver(counter);
    receive(createRtpPackets(100, 1000));
    counter.takeReceptionReport();
    const jumped = createRtpPackets(100, 40000);
    for (const { header } of jumped) header.timestamp += 1_000_000;

    // Act: 相手が 40000 と別の timestamp から続けた 1 個目を受信する
    const rejected = receive(jumped.slice(0, 1), 2);

    // Assert: SRTP を通り、1 個目で新しい位置へ動く。損失も jitter も増えない
    expect(rejected).toEqual([]);
    const report = { fractionLost: 0, packetsLost: 0, jitter: 0 };
    expect(counter.takeReceptionReport()).toEqual({
      ...report,
      highestSequence: 40000,
    });

    // Act: 続きを受信する
    receive(jumped.slice(1), 2.02);

    // Assert: 続きも同じ
    expect(counter.takeReceptionReport()).toEqual({
      ...report,
      highestSequence: 40099,
    });

    // Act: 40100 から 40109 を失う
    receive(createRtpPackets(1, 40110), 4);

    // Assert: 本当の損失は数える
    expect(counter.packets_lost).toBe(10);
  });

  test.each([
    // 32,767 個先までは、間の 32,766 個を失った前進
    { ahead: 32767, rejected: [], packetsLost: 32766, highest: 32867 },
    // ちょうど半分からは、新しい位置
    { ahead: 32768, rejected: [], packetsLost: 0, highest: 32868 },
    { ahead: 32769, rejected: [], packetsLost: 0, highest: 32869 },
  ])(
    "in the first cycle, $ahead numbers ahead of 100 with the same keys give the loss $packetsLost",
    ({ ahead, rejected, packetsLost, highest }) => {
      // Arrange: 100 を受信する
      const counter = new StreamStatistics(8000);
      const receive = srtpReceiver(counter);
      receive(createRtpPackets(1, 100));

      // Act: 同じ鍵のまま、ahead 個先の番号が届く
      const dropped = receive(createRtpPackets(1, 100 + ahead), 1);

      // Assert: SRTP を通り、半分以上の前進だけを新しい位置とする
      expect(dropped).toEqual(rejected);
      expect(counter.takeReceptionReport()).toMatchObject({
        packetsLost,
        highestSequence: highest,
      });
    },
  );

  test.each([
    {
      ahead: 32767,
      rejected: [],
      packetsLost: 32766,
      highest: 0x10000 + 32867,
    },
    // SRTP の番号推定は、ちょうど半分の前進を周の前半でだけ通す
    { ahead: 32768, rejected: [], packetsLost: 0, highest: 0x10000 + 32868 },
    { ahead: 32769, rejected: [32869], packetsLost: 0, highest: 0x10000 + 100 },
  ])(
    "in the second cycle, $ahead numbers ahead of 100 with the same keys give the loss $packetsLost",
    ({ ahead, rejected, packetsLost, highest }) => {
      // Arrange: 1 周して 2 周目の 100 まで失わずに受信する
      const counter = new StreamStatistics(8000);
      const receive = srtpReceiver(counter);
      receive(createRtpPackets(201, 0x10000 - 100));

      // Act: 間の番号を失い、ahead 個先の番号が届く
      const dropped = receive(createRtpPackets(1, 100 + ahead), 5, [20000]);

      // Assert: 半分を超える前進は SRTP が捨て、報告は変わらない
      expect(dropped).toEqual(rejected);
      expect(counter.takeReceptionReport()).toMatchObject({
        packetsLost,
        highestSequence: highest,
      });
    },
  );

  test("reception continues over the next wrap after a long jump in the first cycle", () => {
    // Arrange: 0 から 100 を受信し、101 から 39,999 を失って 40000 が届く
    const counter = new StreamStatistics(8000);
    const receive = srtpReceiver(counter);
    receive(createRtpPackets(101, 0));
    receive(createRtpPackets(1, 40000), 3, [20000]);

    // Act: 一周して 2 周目の 9 まで失わずに受信する
    const rejected = receive(createRtpPackets(25_545, 40001), 3.02);

    // Assert: 折り返した後も SRTP が 1 つも捨てず、損失も増えない
    expect(rejected).toEqual([]);
    expect(counter.takeReceptionReport()).toMatchObject({
      packetsLost: 0,
      highestSequence: 0x10000 + 9,
    });
  });

  test.each([
    [20000, 15000],
    [30000, 10000],
    [5000, 1900],
  ])(
    "SRTP drops a stream that goes back from %i to %i with the same keys",
    (from, to) => {
      // Arrange: 10 個を受信する
      const counter = new StreamStatistics(8000);
      const receive = srtpReceiver(counter);
      receive(createRtpPackets(10, from));
      const before = counter.takeReceptionReport();

      // Act: 同じ鍵のまま、後ろの番号から 50 個を送る
      const rejected = receive(createRtpPackets(50, to), 1);

      // Assert: replay 保護がすべて捨て、報告は変わらない
      expect(rejected).toHaveLength(50);
      expect(counter.takeReceptionReport()).toEqual(before);
    },
  );

  test("a stream that goes back by more than half the numbers with the same keys is ahead in the next cycle", () => {
    // Arrange: 失わずに 40009 まで受信する
    const counter = new StreamStatistics(8000);
    const receive = srtpReceiver(counter);
    receive(createRtpPackets(10, 20000));
    receive(createRtpPackets(10, 40000), 1);
    const { packetsLost } = counter.takeReceptionReport();

    // Act: 39,009 個後ろの 1000 から続ける (16 bit では 26,527 個先と同じ)
    const rejected = receive(createRtpPackets(2, 1000), 2);

    // Assert: SRTP は次の周として通し、間の番号は損失になる
    expect(rejected).toEqual([]);
    expect(counter.takeReceptionReport()).toMatchObject({
      packetsLost: packetsLost + 26526,
      highestSequence: 0x10000 + 1001,
    });
  });

  test.each([
    { name: "at the start of the stream", before: [], from: 100 },
    { name: "after new keys", before: [95, 96], from: 100, newKeys: true },
    { name: "after a jump", before: [1000], from: 40000 },
  ])(
    "a packet that overtakes the first one hides no loss $name",
    ({ before, from, newKeys }) => {
      // Arrange: 再開の前に報告を済ませる
      const counter = new StreamStatistics(8000);
      for (const seq of before) {
        createRtpPackets(1, seq).forEach((p) => counter.add(p));
      }
      if (before.length) counter.takeReceptionReport();
      if (newKeys) counter.restart();

      // Act: 1 個目が 2 個目に追い越されて届き、3 個目を失う
      for (const i of [1, 0, 3, 4]) {
        createRtpPackets(1, from + i).forEach((p) => counter.add(p));
      }

      // Assert: 5 個のうち 1 個の損失
      expect(counter.takeReceptionReport()).toMatchObject({
        fractionLost: 51,
        packetsLost: 1,
      });
    },
  );

  test("after restart() the loss interval starts again and the cumulative loss continues", () => {
    // Arrange: 報告の後に 102 を失っている
    const counter = new StreamStatistics(8000);
    createRtpPackets(2, 100).forEach((p) => counter.add(p));
    counter.takeReceptionReport();
    createRtpPackets(1, 103).forEach((p) => counter.add(p));

    // Act: 鍵が入れ替わり、最初の packet の前と後に報告を読む
    counter.restart();
    const before = counter.takeReceptionReport();
    createRtpPackets(1, 5).forEach((p) => counter.add(p));
    const after = counter.takeReceptionReport();

    // Assert: 新しい送信元に、前の区間の損失率を伝えない
    expect(before).toMatchObject({ fractionLost: 0, packetsLost: 1 });
    expect(after).toMatchObject({ fractionLost: 0, packetsLost: 1 });
  });

  test("new keys with continuing numbers do not count the numbers between as loss", () => {
    // Arrange: 95 から 100 を受信する
    const counter = new StreamStatistics(8000);
    createRtpPackets(6, 95).forEach((p) => counter.add(p));

    // Act: 鍵が入れ替わり、106 と 107 が届く
    counter.restart();
    createRtpPackets(2, 106).forEach((p) => counter.add(p));

    // Assert: 101 から 105 は、送られなかった番号と区別できないので数えない
    expect(counter.takeReceptionReport()).toMatchObject({
      fractionLost: 0,
      packetsLost: 0,
      highestSequence: 107,
    });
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

    // Act: SRTP の replay window の端から連続する 10 個が遅れて届く
    createRtpPackets(10, 5000 - (SRTP_REPLAY_WINDOW_SIZE - 1)).forEach((p) =>
      counter.add(p),
    );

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
